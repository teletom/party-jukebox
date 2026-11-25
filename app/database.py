from __future__ import annotations

import json
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator, Optional

from app.config import AppConfig


class QueueError(Exception):
    """Domain error raised for rejected queue/voting operations."""

    def __init__(self, code: str, message: str, extra: Optional[dict[str, Any]] = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.extra = extra or {}


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_path TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL,
    is_basis INTEGER NOT NULL DEFAULT 0,
    duration_sec REAL NOT NULL DEFAULT 0,
    file_format TEXT NOT NULL,
    needs_transcode INTEGER NOT NULL DEFAULT 0,
    cover_file TEXT NOT NULL DEFAULT '',
    replaygain_db REAL,
    file_mtime REAL NOT NULL,
    file_size INTEGER NOT NULL,
    is_available INTEGER NOT NULL DEFAULT 1,
    last_played_at REAL,
    play_count INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tracks_avail_cat ON tracks(is_available, category);
CREATE INDEX IF NOT EXISTS idx_tracks_avail_basis ON tracks(is_available, is_basis);
CREATE INDEX IF NOT EXISTS idx_tracks_search ON tracks(is_available, artist, title);

CREATE TABLE IF NOT EXISTS queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    track_id INTEGER NOT NULL REFERENCES tracks(id),
    status TEXT NOT NULL CHECK(status IN ('playing', 'up_next', 'queued', 'played', 'skipped', 'removed')),
    upvotes INTEGER NOT NULL DEFAULT 0,
    is_fallback INTEGER NOT NULL DEFAULT 0,
    requested_by_session TEXT,
    source TEXT NOT NULL DEFAULT 'guest',
    created_at REAL NOT NULL,
    started_at REAL,
    finished_at REAL
);

CREATE INDEX IF NOT EXISTS idx_queue_status_order ON queue(status, upvotes DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_queue_session ON queue(requested_by_session, status);

CREATE TABLE IF NOT EXISTS queue_votes (
    queue_id INTEGER NOT NULL REFERENCES queue(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    created_at REAL NOT NULL,
    PRIMARY KEY (queue_id, session_id)
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS system_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at REAL NOT NULL
);
"""


class Database:
    """Thread-safe SQLite manager using short-lived connections in WAL mode."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self._kiosk_vote_timestamps: dict[int, float] = {}

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA busy_timeout=5000;")
        conn.execute("PRAGMA foreign_keys=ON;")
        return conn

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        conn = self._connect()
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def init_db(self, config: AppConfig) -> None:
        now = time.time()
        defaults: dict[str, Any] = {
            "active_theme": config.active_theme,
            "cooldown_minutes": config.cooldown_minutes,
            "crossfade_seconds": config.crossfade_seconds,
            "max_requests_per_session": config.max_requests_per_session,
            "kiosk_rate_limit": config.kiosk_rate_limit,
            "requests_paused": config.requests_paused,
            "playback_paused": False,
            "master_volume": 1.0,
            "visualizer_active": False,
            "visualizer_mode": "spectrum-tunnel",
            "visualizer_orientation": "landscape",
            "visualizer_logo_motion": "bounce",
            "visualizer_show_hud": True,
        }
        with self.transaction() as conn:
            conn.executescript(SCHEMA_SQL)
            for key, value in defaults.items():
                conn.execute(
                    "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
                    (key, json.dumps(value), now),
                )

    # ------------------------------------------------------------------
    # Settings
    # ------------------------------------------------------------------
    def get_settings(self) -> dict[str, Any]:
        with self.transaction() as conn:
            rows = conn.execute("SELECT key, value FROM settings").fetchall()
        result: dict[str, Any] = {}
        for row in rows:
            try:
                result[row["key"]] = json.loads(row["value"])
            except json.JSONDecodeError:
                result[row["key"]] = row["value"]
        return result

    def get_setting(self, key: str, default: Any = None) -> Any:
        with self.transaction() as conn:
            row = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
        if row is None:
            return default
        try:
            return json.loads(row["value"])
        except json.JSONDecodeError:
            return row["value"]

    def update_settings(self, updates: dict[str, Any]) -> dict[str, Any]:
        now = time.time()
        with self.transaction() as conn:
            for key, value in updates.items():
                conn.execute(
                    """
                    INSERT INTO settings (key, value, updated_at)
                    VALUES (?, ?, ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
                    """,
                    (key, json.dumps(value), now),
                )
        return self.get_settings()

    # ------------------------------------------------------------------
    # Private System Config Overrides (Admin-only, never exposed via /api/state)
    # ------------------------------------------------------------------
    def get_system_config(self) -> dict[str, Any]:
        with self.transaction() as conn:
            rows = conn.execute("SELECT key, value FROM system_config").fetchall()
        result: dict[str, Any] = {}
        for row in rows:
            try:
                result[row["key"]] = json.loads(row["value"])
            except json.JSONDecodeError:
                result[row["key"]] = row["value"]
        return result

    def update_system_config(self, updates: dict[str, Any]) -> dict[str, Any]:
        now = time.time()
        with self.transaction() as conn:
            for key, value in updates.items():
                conn.execute(
                    """
                    INSERT INTO system_config (key, value, updated_at)
                    VALUES (?, ?, ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
                    """,
                    (key, json.dumps(value), now),
                )
        return self.get_system_config()

    # ------------------------------------------------------------------
    # Scanner / Track Persistence
    # ------------------------------------------------------------------
    def get_existing_track_index(self) -> dict[str, dict[str, Any]]:
        """Map relative file_path -> {id, file_mtime, file_size, is_available, cover_file}."""
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT id, file_path, file_mtime, file_size, is_available, cover_file FROM tracks"
            ).fetchall()
        return {row["file_path"]: dict(row) for row in rows}

    def upsert_tracks_batch(self, tracks: list[dict[str, Any]]) -> tuple[int, int]:
        """Insert or update scanned tracks in one transaction. Returns (added, updated)."""
        now = time.time()
        added = 0
        updated = 0
        with self.transaction() as conn:
            for t in tracks:
                existing = conn.execute(
                    "SELECT id FROM tracks WHERE file_path = ?", (t["file_path"],)
                ).fetchone()
                if existing is None:
                    conn.execute(
                        """
                        INSERT INTO tracks (
                            file_path, title, artist, album, category, is_basis,
                            duration_sec, file_format, needs_transcode, cover_file,
                            replaygain_db, file_mtime, file_size, is_available,
                            created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
                        """,
                        (
                            t["file_path"],
                            t["title"],
                            t["artist"],
                            t["album"],
                            t["category"],
                            1 if t["is_basis"] else 0,
                            t["duration_sec"],
                            t["file_format"],
                            1 if t["needs_transcode"] else 0,
                            t["cover_file"],
                            t.get("replaygain_db"),
                            t["file_mtime"],
                            t["file_size"],
                            now,
                            now,
                        ),
                    )
                    added += 1
                else:
                    conn.execute(
                        """
                        UPDATE tracks SET
                            title = ?, artist = ?, album = ?, category = ?, is_basis = ?,
                            duration_sec = ?, file_format = ?, needs_transcode = ?,
                            cover_file = ?, replaygain_db = ?, file_mtime = ?, file_size = ?,
                            is_available = 1, updated_at = ?
                        WHERE id = ?
                        """,
                        (
                            t["title"],
                            t["artist"],
                            t["album"],
                            t["category"],
                            1 if t["is_basis"] else 0,
                            t["duration_sec"],
                            t["file_format"],
                            1 if t["needs_transcode"] else 0,
                            t["cover_file"],
                            t.get("replaygain_db"),
                            t["file_mtime"],
                            t["file_size"],
                            now,
                            existing["id"],
                        ),
                    )
                    updated += 1
        return added, updated

    def mark_missing_tracks_unavailable(self, present_paths: set[str]) -> int:
        """Soft-delete tracks removed from disk and clean queued entries referencing them."""
        now = time.time()
        removed_count = 0
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT id, file_path FROM tracks WHERE is_available = 1"
            ).fetchall()
            missing_ids = [r["id"] for r in rows if r["file_path"] not in present_paths]
            if not missing_ids:
                return 0
            placeholders = ",".join("?" for _ in missing_ids)
            conn.execute(
                f"UPDATE tracks SET is_available = 0, updated_at = ? WHERE id IN ({placeholders})",
                [now, *missing_ids],
            )
            conn.execute(
                f"""
                UPDATE queue SET status = 'removed', finished_at = ?
                WHERE track_id IN ({placeholders}) AND status IN ('queued', 'up_next')
                """,
                [now, *missing_ids],
            )
            removed_count = len(missing_ids)
        return removed_count

    def get_track(self, track_id: int) -> Optional[dict[str, Any]]:
        with self.transaction() as conn:
            row = conn.execute("SELECT * FROM tracks WHERE id = ?", (track_id,)).fetchone()
        return dict(row) if row else None

    def get_library_stats(self) -> dict[str, Any]:
        with self.transaction() as conn:
            total = conn.execute(
                "SELECT COUNT(*) AS c FROM tracks WHERE is_available = 1"
            ).fetchone()["c"]
            basis = conn.execute(
                "SELECT COUNT(*) AS c FROM tracks WHERE is_available = 1 AND is_basis = 1"
            ).fetchone()["c"]
            cats = conn.execute(
                """
                SELECT category, COUNT(*) AS count
                FROM tracks
                WHERE is_available = 1 AND is_basis = 0
                GROUP BY category
                ORDER BY LOWER(category) ASC
                """
            ).fetchall()
        return {
            "total_tracks": total,
            "basis_tracks": basis,
            "categories": [{"name": r["category"], "count": r["count"]} for r in cats],
        }

    def get_categories(self) -> list[dict[str, Any]]:
        with self.transaction() as conn:
            rows = conn.execute(
                """
                SELECT category AS name, COUNT(*) AS count
                FROM tracks
                WHERE is_available = 1 AND is_basis = 0
                GROUP BY category
                ORDER BY LOWER(category) ASC
                """
            ).fetchall()
        return [dict(r) for r in rows]

    def search_tracks(
        self,
        query: str = "",
        category: Optional[str] = None,
        limit: int = 80,
        offset: int = 0,
        session_id: Optional[str] = None,
        include_basis: bool = True,
    ) -> dict[str, Any]:
        now = time.time()
        settings = self.get_settings()
        cooldown_sec = float(settings.get("cooldown_minutes", 90)) * 60.0

        where_clauses = ["t.is_available = 1"]
        params: list[Any] = []

        if not include_basis:
            where_clauses.append("t.is_basis = 0")

        if category:
            if category == "_basis":
                where_clauses.append("t.is_basis = 1")
            else:
                where_clauses.append("t.category = ?")
                params.append(category)

        q = query.strip()
        if q:
            tokens = [tok for tok in q.split() if tok]
            for tok in tokens:
                like = f"%{tok}%"
                where_clauses.append(
                    "(t.title LIKE ? COLLATE NOCASE OR t.artist LIKE ? COLLATE NOCASE OR t.album LIKE ? COLLATE NOCASE)"
                )
                params.extend([like, like, like])

        where_sql = " AND ".join(where_clauses)

        with self.transaction() as conn:
            total = conn.execute(
                f"SELECT COUNT(*) AS c FROM tracks t WHERE {where_sql}", params
            ).fetchone()["c"]

            rows = conn.execute(
                f"""
                SELECT
                    t.id, t.title, t.artist, t.album, t.category, t.is_basis,
                    t.duration_sec, t.cover_file, t.last_played_at, t.play_count,
                    q.id AS active_queue_id,
                    q.status AS queue_status,
                    q.upvotes AS queue_upvotes,
                    q.is_fallback AS queue_is_fallback
                FROM tracks t
                LEFT JOIN queue q
                    ON q.track_id = t.id AND q.status IN ('playing', 'up_next', 'queued')
                WHERE {where_sql}
                ORDER BY LOWER(t.artist) ASC, LOWER(t.title) ASC
                LIMIT ? OFFSET ?
                """,
                [*params, limit, offset],
            ).fetchall()

            voted_queue_ids: set[int] = set()
            if session_id:
                vrows = conn.execute(
                    """
                    SELECT qv.queue_id
                    FROM queue_votes qv
                    JOIN queue q ON q.id = qv.queue_id
                    WHERE qv.session_id = ? AND q.status = 'queued'
                    """,
                    (session_id,),
                ).fetchall()
                voted_queue_ids = {r["queue_id"] for r in vrows}

        items: list[dict[str, Any]] = []
        for r in rows:
            q_status = r["queue_status"]
            cooldown_remaining = 0
            if r["last_played_at"] is not None and cooldown_sec > 0:
                elapsed = now - float(r["last_played_at"])
                if elapsed < cooldown_sec:
                    cooldown_remaining = int(cooldown_sec - elapsed)

            if q_status == "playing":
                ui_state = "playing"
            elif q_status == "up_next":
                ui_state = "up_next"
            elif q_status == "queued":
                ui_state = "queued"
            elif cooldown_remaining > 0:
                ui_state = "cooldown"
            else:
                ui_state = "available"

            items.append(
                {
                    "id": r["id"],
                    "title": r["title"],
                    "artist": r["artist"],
                    "album": r["album"],
                    "category": r["category"],
                    "is_basis": bool(r["is_basis"]),
                    "duration_sec": r["duration_sec"],
                    "cover_url": f"/covers/{r['cover_file']}" if r["cover_file"] else "",
                    "play_count": r["play_count"],
                    "ui_state": ui_state,
                    "cooldown_remaining_sec": cooldown_remaining,
                    "queue_id": r["active_queue_id"],
                    "upvotes": r["queue_upvotes"] or 0,
                    "has_voted": (r["active_queue_id"] in voted_queue_ids) if r["active_queue_id"] else False,
                }
            )

        return {"total": total, "limit": limit, "offset": offset, "items": items}

    # ------------------------------------------------------------------
    # Queue & Playback State Machine
    # ------------------------------------------------------------------
    def _serialize_queue_row(self, row: sqlite3.Row, position: int) -> dict[str, Any]:
        return {
            "queue_id": row["queue_id"],
            "position": position,
            "status": row["status"],
            "upvotes": row["upvotes"],
            "is_fallback": bool(row["is_fallback"]),
            "source": row["source"],
            "created_at": row["created_at"],
            "started_at": row["started_at"],
            "track": {
                "id": row["track_id"],
                "title": row["title"],
                "artist": row["artist"],
                "album": row["album"],
                "category": row["category"],
                "is_basis": bool(row["is_basis"]),
                "duration_sec": row["duration_sec"],
                "file_format": row["file_format"],
                "needs_transcode": bool(row["needs_transcode"]),
                "replaygain_db": row["replaygain_db"],
                "cover_url": f"/covers/{row['cover_file']}" if row["cover_file"] else "",
                "audio_url": f"/api/audio/{row['track_id']}",
            },
        }

    def _fetch_active_rows(self, conn: sqlite3.Connection) -> tuple[Optional[sqlite3.Row], Optional[sqlite3.Row], list[sqlite3.Row]]:
        base_select = """
            SELECT
                q.id AS queue_id, q.track_id, q.status, q.upvotes, q.is_fallback,
                q.requested_by_session, q.source, q.created_at, q.started_at,
                t.title, t.artist, t.album, t.category, t.is_basis,
                t.duration_sec, t.file_format, t.needs_transcode, t.replaygain_db, t.cover_file
            FROM queue q
            JOIN tracks t ON t.id = q.track_id
        """
        playing = conn.execute(
            f"{base_select} WHERE q.status = 'playing' ORDER BY q.started_at ASC LIMIT 1"
        ).fetchone()
        up_next = conn.execute(
            f"{base_select} WHERE q.status = 'up_next' ORDER BY q.created_at ASC LIMIT 1"
        ).fetchone()
        queued = conn.execute(
            f"{base_select} WHERE q.status = 'queued' ORDER BY q.upvotes DESC, q.created_at ASC, q.id ASC"
        ).fetchall()
        return playing, up_next, queued

    def get_queue_snapshot(self) -> dict[str, Any]:
        with self.transaction() as conn:
            playing, up_next, queued = self._fetch_active_rows(conn)

        playing_obj = self._serialize_queue_row(playing, 1) if playing else None
        up_next_obj = self._serialize_queue_row(up_next, 2) if up_next else None
        queued_list = [
            self._serialize_queue_row(row, idx)
            for idx, row in enumerate(queued, start=3)
        ]
        return {
            "playing": playing_obj,
            "up_next": up_next_obj,
            "queued": queued_list,
        }

    def _pick_fallback_track_id(
        self,
        conn: sqlite3.Connection,
        exclude_track_ids: set[int],
        cooldown_sec: float,
        now: float,
    ) -> Optional[int]:
        """
        3-tier fallback selection so the party never goes silent:
          1. _basis tracks outside cooldown (random)
          2. _basis tracks regardless of cooldown (least recently played, then random)
          3. Any available track outside/least-recently-played
        """
        cutoff = now - cooldown_sec
        excl_sql = ""
        excl_params: list[Any] = []
        if exclude_track_ids:
            placeholders = ",".join("?" for _ in exclude_track_ids)
            excl_sql = f" AND id NOT IN ({placeholders})"
            excl_params = list(exclude_track_ids)

        # Tier 1: _basis outside cooldown
        row = conn.execute(
            f"""
            SELECT id FROM tracks
            WHERE is_available = 1 AND is_basis = 1
              AND (last_played_at IS NULL OR last_played_at < ?)
              {excl_sql}
            ORDER BY RANDOM()
            LIMIT 1
            """,
            [cutoff, *excl_params],
        ).fetchone()
        if row:
            return int(row["id"])

        # Tier 2: _basis least recently played
        row = conn.execute(
            f"""
            SELECT id FROM tracks
            WHERE is_available = 1 AND is_basis = 1
              {excl_sql}
            ORDER BY COALESCE(last_played_at, 0) ASC, RANDOM()
            LIMIT 1
            """,
            excl_params,
        ).fetchone()
        if row:
            return int(row["id"])

        # Tier 3: any available track outside cooldown
        row = conn.execute(
            f"""
            SELECT id FROM tracks
            WHERE is_available = 1
              AND (last_played_at IS NULL OR last_played_at < ?)
              {excl_sql}
            ORDER BY RANDOM()
            LIMIT 1
            """,
            [cutoff, *excl_params],
        ).fetchone()
        if row:
            return int(row["id"])

        # Tier 4: any available track at all (even if already playing as last resort)
        row = conn.execute(
            f"""
            SELECT id FROM tracks
            WHERE is_available = 1
              {excl_sql}
            ORDER BY COALESCE(last_played_at, 0) ASC, RANDOM()
            LIMIT 1
            """,
            excl_params,
        ).fetchone()
        if row:
            return int(row["id"])

        row = conn.execute(
            "SELECT id FROM tracks WHERE is_available = 1 ORDER BY RANDOM() LIMIT 1"
        ).fetchone()
        return int(row["id"]) if row else None

    def _ensure_slots_in_conn(self, conn: sqlite3.Connection, now: float, cooldown_sec: float) -> bool:
        """Ensure playing (Pos 1) and up_next (Pos 2) are filled when tracks exist."""
        changed = False
        playing, up_next, queued = self._fetch_active_rows(conn)

        # Fill Position 1 (playing)
        if playing is None:
            if up_next is not None:
                conn.execute(
                    "UPDATE queue SET status = 'playing', started_at = ? WHERE id = ?",
                    (now, up_next["queue_id"]),
                )
                conn.execute(
                    "UPDATE tracks SET last_played_at = ?, play_count = play_count + 1 WHERE id = ?",
                    (now, up_next["track_id"]),
                )
                changed = True
            elif queued:
                top = queued[0]
                conn.execute(
                    "UPDATE queue SET status = 'playing', started_at = ? WHERE id = ?",
                    (now, top["queue_id"]),
                )
                conn.execute(
                    "UPDATE tracks SET last_played_at = ?, play_count = play_count + 1 WHERE id = ?",
                    (now, top["track_id"]),
                )
                changed = True
            else:
                fb_id = self._pick_fallback_track_id(conn, set(), cooldown_sec, now)
                if fb_id is not None:
                    conn.execute(
                        """
                        INSERT INTO queue (track_id, status, upvotes, is_fallback, source, created_at, started_at)
                        VALUES (?, 'playing', 0, 1, 'fallback', ?, ?)
                        """,
                        (fb_id, now, now),
                    )
                    conn.execute(
                        "UPDATE tracks SET last_played_at = ?, play_count = play_count + 1 WHERE id = ?",
                        (now, fb_id),
                    )
                    changed = True

            playing, up_next, queued = self._fetch_active_rows(conn)

        # Fill Position 2 (up_next)
        if playing is not None and up_next is None:
            if queued:
                top = queued[0]
                conn.execute(
                    "UPDATE queue SET status = 'up_next' WHERE id = ?",
                    (top["queue_id"],),
                )
                changed = True
            else:
                active_ids = {int(playing["track_id"])}
                fb_id = self._pick_fallback_track_id(conn, active_ids, cooldown_sec, now)
                if fb_id is not None:
                    conn.execute(
                        """
                        INSERT INTO queue (track_id, status, upvotes, is_fallback, source, created_at)
                        VALUES (?, 'up_next', 0, 1, 'fallback', ?)
                        """,
                        (fb_id, now),
                    )
                    changed = True

        return changed

    def ensure_playback_slots(self) -> tuple[bool, dict[str, Any]]:
        now = time.time()
        cooldown_sec = float(self.get_setting("cooldown_minutes", 90)) * 60.0
        with self.transaction() as conn:
            changed = self._ensure_slots_in_conn(conn, now, cooldown_sec)
        return changed, self.get_queue_snapshot()

    def enqueue_track(
        self,
        track_id: int,
        session_id: str,
        source: str = "guest",
    ) -> dict[str, Any]:
        """
        Add a track to the queue, or automatically upvote if it is already queued (Pos 3+).
        If Pos 2 is currently an unstarted _basis fallback and crossfade has not started yet,
        a genuine wish replaces that fallback on Pos 2 so guests hear their song next.
        """
        now = time.time()
        settings = self.get_settings()
        cooldown_sec = float(settings.get("cooldown_minutes", 90)) * 60.0
        crossfade_sec = float(settings.get("crossfade_seconds", 6))
        max_reqs = int(settings.get("max_requests_per_session", 3))
        kiosk_rate_limit = bool(settings.get("kiosk_rate_limit", False))
        requests_paused = bool(settings.get("requests_paused", False))

        if requests_paused and source != "admin":
            raise QueueError("requests_paused", "Wunsch-Pause ist aktuell aktiv.")

        with self.transaction() as conn:
            track = conn.execute(
                "SELECT * FROM tracks WHERE id = ? AND is_available = 1", (track_id,)
            ).fetchone()
            if track is None:
                raise QueueError("track_not_found", "Song wurde nicht gefunden.")

            # Check if track is already active in queue
            existing = conn.execute(
                "SELECT * FROM queue WHERE track_id = ? AND status IN ('playing', 'up_next', 'queued') LIMIT 1",
                (track_id,),
            ).fetchone()
            if existing is not None:
                if existing["status"] in ("playing", "up_next"):
                    raise QueueError(
                        "already_playing_or_next",
                        "Dieser Song läuft gerade oder kommt direkt als Nächstes.",
                    )
                # Delegate to upvote inside same transaction
                new_votes = self._apply_upvote_in_conn(conn, int(existing["id"]), session_id, source, now)
                return {
                    "action": "upvoted",
                    "queue_id": int(existing["id"]),
                    "upvotes": new_votes,
                    "replaced_up_next": False,
                }

            # Cooldown check
            if track["last_played_at"] is not None and cooldown_sec > 0 and source != "admin":
                elapsed = now - float(track["last_played_at"])
                if elapsed < cooldown_sec:
                    remaining = int(cooldown_sec - elapsed)
                    mins = max(1, (remaining + 59) // 60)
                    raise QueueError(
                        "on_cooldown",
                        f"Song ist noch ca. {mins} Min. gesperrt.",
                        {"cooldown_remaining_sec": remaining},
                    )

            # Rate-limit check (disabled for kiosk by default, always active for guests)
            enforce_limit = (source == "guest") or (source == "kiosk" and kiosk_rate_limit)
            if enforce_limit:
                active_count = conn.execute(
                    """
                    SELECT COUNT(*) AS c FROM queue
                    WHERE requested_by_session = ?
                      AND status IN ('up_next', 'queued')
                      AND is_fallback = 0
                    """,
                    (session_id,),
                ).fetchone()["c"]
                if active_count >= max_reqs:
                    raise QueueError(
                        "rate_limited",
                        f"Maximal {max_reqs} aktive Wünsche gleichzeitig erlaubt.",
                        {"max_requests": max_reqs, "active_requests": active_count},
                    )

            playing, up_next, _ = self._fetch_active_rows(conn)

            # Determine if we can replace a _basis fallback sitting on Pos 2
            replaced_up_next = False
            can_replace_fallback = False
            if up_next is not None and bool(up_next["is_fallback"]):
                if playing is None:
                    can_replace_fallback = True
                else:
                    started = float(playing["started_at"] or now)
                    dur = float(playing["duration_sec"] or 0)
                    # Only replace if not already inside crossfade pre-roll window
                    if dur <= 0 or (dur - (now - started)) > (crossfade_sec + 2.0):
                        can_replace_fallback = True

            if playing is None:
                cur = conn.execute(
                    """
                    INSERT INTO queue (track_id, status, upvotes, is_fallback, requested_by_session, source, created_at, started_at)
                    VALUES (?, 'playing', 0, 0, ?, ?, ?, ?)
                    """,
                    (track_id, session_id, source, now, now),
                )
                conn.execute(
                    "UPDATE tracks SET last_played_at = ?, play_count = play_count + 1 WHERE id = ?",
                    (now, track_id),
                )
                queue_id = int(cur.lastrowid)
                self._ensure_slots_in_conn(conn, now, cooldown_sec)
            elif can_replace_fallback and up_next is not None:
                conn.execute(
                    "UPDATE queue SET status = 'removed', finished_at = ? WHERE id = ?",
                    (now, up_next["queue_id"]),
                )
                cur = conn.execute(
                    """
                    INSERT INTO queue (track_id, status, upvotes, is_fallback, requested_by_session, source, created_at)
                    VALUES (?, 'up_next', 0, 0, ?, ?, ?)
                    """,
                    (track_id, session_id, source, now),
                )
                queue_id = int(cur.lastrowid)
                replaced_up_next = True
            elif up_next is None:
                cur = conn.execute(
                    """
                    INSERT INTO queue (track_id, status, upvotes, is_fallback, requested_by_session, source, created_at)
                    VALUES (?, 'up_next', 0, 0, ?, ?, ?)
                    """,
                    (track_id, session_id, source, now),
                )
                queue_id = int(cur.lastrowid)
                replaced_up_next = True
            else:
                cur = conn.execute(
                    """
                    INSERT INTO queue (track_id, status, upvotes, is_fallback, requested_by_session, source, created_at)
                    VALUES (?, 'queued', 0, 0, ?, ?, ?)
                    """,
                    (track_id, session_id, source, now),
                )
                queue_id = int(cur.lastrowid)

        return {
            "action": "enqueued",
            "queue_id": queue_id,
            "upvotes": 0,
            "replaced_up_next": replaced_up_next,
        }

    def _apply_upvote_in_conn(
        self,
        conn: sqlite3.Connection,
        queue_id: int,
        session_id: str,
        source: str,
        now: float,
    ) -> int:
        row = conn.execute("SELECT id, status, upvotes FROM queue WHERE id = ?", (queue_id,)).fetchone()
        if row is None:
            raise QueueError("queue_item_not_found", "Warteschlangen-Eintrag nicht gefunden.")
        if row["status"] != "queued":
            raise QueueError(
                "not_votable",
                "Nur Songs ab Position 3 können hochgevotet werden.",
            )

        if source == "kiosk":
            # Allow different guests at the 50" kiosk to upvote, with short anti-double-tap debounce
            last_ts = self._kiosk_vote_timestamps.get(queue_id, 0.0)
            if now - last_ts < 3.0:
                raise QueueError("vote_cooldown", "Kurz warten vor dem nächsten Vote am Kiosk.")
            self._kiosk_vote_timestamps[queue_id] = now
        else:
            existing_vote = conn.execute(
                "SELECT 1 FROM queue_votes WHERE queue_id = ? AND session_id = ?",
                (queue_id, session_id),
            ).fetchone()
            if existing_vote is not None:
                raise QueueError("already_voted", "Du hast diesen Song bereits hochgevotet.")
            conn.execute(
                "INSERT INTO queue_votes (queue_id, session_id, created_at) VALUES (?, ?, ?)",
                (queue_id, session_id, now),
            )

        conn.execute("UPDATE queue SET upvotes = upvotes + 1 WHERE id = ?", (queue_id,))
        updated = conn.execute("SELECT upvotes FROM queue WHERE id = ?", (queue_id,)).fetchone()
        return int(updated["upvotes"])

    def upvote_queue_item(self, queue_id: int, session_id: str, source: str = "guest") -> dict[str, Any]:
        now = time.time()
        requests_paused = bool(self.get_setting("requests_paused", False))
        if requests_paused and source != "admin":
            raise QueueError("requests_paused", "Wunsch-Pause ist aktuell aktiv.")

        with self.transaction() as conn:
            new_votes = self._apply_upvote_in_conn(conn, queue_id, session_id, source, now)
        return {"action": "upvoted", "queue_id": queue_id, "upvotes": new_votes}

    def advance_track(
        self,
        expected_queue_id: Optional[int] = None,
        reason: str = "played",
    ) -> tuple[bool, dict[str, Any]]:
        """
        Finish current playing track and promote up_next -> playing, top queued/fallback -> up_next.
        Idempotent when expected_queue_id is provided.
        """
        now = time.time()
        cooldown_sec = float(self.get_setting("cooldown_minutes", 90)) * 60.0
        final_status = "skipped" if reason == "skipped" else "played"

        with self.transaction() as conn:
            playing, _, _ = self._fetch_active_rows(conn)
            if playing is not None:
                if expected_queue_id is not None and int(playing["queue_id"]) != expected_queue_id:
                    return False, self.get_queue_snapshot()
                conn.execute(
                    "UPDATE queue SET status = ?, finished_at = ? WHERE id = ?",
                    (final_status, now, playing["queue_id"]),
                )
            elif expected_queue_id is not None:
                return False, self.get_queue_snapshot()

            self._ensure_slots_in_conn(conn, now, cooldown_sec)

        return True, self.get_queue_snapshot()

    def remove_queue_item(self, queue_id: int) -> dict[str, Any]:
        """Admin action: remove an item from queued or up_next (or skip if playing)."""
        now = time.time()
        cooldown_sec = float(self.get_setting("cooldown_minutes", 90)) * 60.0

        with self.transaction() as conn:
            row = conn.execute("SELECT id, status FROM queue WHERE id = ?", (queue_id,)).fetchone()
            if row is None or row["status"] not in ("playing", "up_next", "queued"):
                raise QueueError("queue_item_not_found", "Eintrag nicht mehr aktiv in der Warteschlange.")

            status = row["status"]
            if status == "playing":
                conn.execute(
                    "UPDATE queue SET status = 'skipped', finished_at = ? WHERE id = ?",
                    (now, queue_id),
                )
                self._ensure_slots_in_conn(conn, now, cooldown_sec)
                return {"action": "skipped_playing", "reload_up_next": False}

            conn.execute(
                "UPDATE queue SET status = 'removed', finished_at = ? WHERE id = ?",
                (now, queue_id),
            )
            reload_up_next = status == "up_next"
            if reload_up_next:
                self._ensure_slots_in_conn(conn, now, cooldown_sec)
            return {"action": "removed", "reload_up_next": reload_up_next}

    def clear_queue(self, keep_playing: bool = True) -> dict[str, Any]:
        """Admin party-reset action: clear waiting queue and refill up_next from _basis."""
        now = time.time()
        cooldown_sec = float(self.get_setting("cooldown_minutes", 90)) * 60.0
        with self.transaction() as conn:
            if keep_playing:
                conn.execute(
                    "UPDATE queue SET status = 'removed', finished_at = ? WHERE status IN ('up_next', 'queued')",
                    (now,),
                )
            else:
                conn.execute(
                    "UPDATE queue SET status = 'removed', finished_at = ? WHERE status IN ('playing', 'up_next', 'queued')",
                    (now,),
                )
            self._ensure_slots_in_conn(conn, now, cooldown_sec)
        return self.get_queue_snapshot()

    def reset_cooldowns(self) -> int:
        """Admin party-reset action: clear last_played_at on all tracks."""
        with self.transaction() as conn:
            cur = conn.execute("UPDATE tracks SET last_played_at = NULL WHERE last_played_at IS NOT NULL")
            return cur.rowcount

    def refresh_playing_started_at(self, queue_id: int) -> bool:
        """Update started_at to now when the Kiosk actually starts audio playback."""
        now = time.time()
        with self.transaction() as conn:
            cur = conn.execute(
                "UPDATE queue SET started_at = ? WHERE id = ? AND status = 'playing'",
                (now, queue_id),
            )
            return cur.rowcount > 0

    def get_session_active_count(self, session_id: str) -> int:
        with self.transaction() as conn:
            row = conn.execute(
                """
                SELECT COUNT(*) AS c FROM queue
                WHERE requested_by_session = ?
                  AND status IN ('up_next', 'queued')
                  AND is_fallback = 0
                """,
                (session_id,),
            ).fetchone()
        return int(row["c"])
