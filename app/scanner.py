from __future__ import annotations

import base64
import hashlib
import html
import io
import logging
import os
import re
import subprocess
import time
from pathlib import Path
from typing import Any, Optional

import mutagen
from mutagen.flac import Picture
from PIL import Image, ImageOps

from app.config import AppConfig
from app.database import Database

logger = logging.getLogger("jukebox.scanner")

NATIVE_EXTENSIONS: set[str] = {".mp3", ".flac", ".m4a", ".ogg", ".opus", ".wav"}
TRANSCODE_EXTENSIONS: set[str] = {".wma", ".alac", ".aiff", ".aif", ".ape", ".aac", ".mka", ".mpc", ".wv"}
ALL_AUDIO_EXTENSIONS: set[str] = NATIVE_EXTENSIONS | TRANSCODE_EXTENSIONS

IMAGE_EXTENSIONS: set[str] = {".jpg", ".jpeg", ".png", ".webp"}
PREFERRED_COVER_STEMS: tuple[str, ...] = ("cover", "folder", "front", "album", "artwork")

# Pleasant curated gradient pairs for SVG placeholders
PLACEHOLDER_PALETTES: list[tuple[str, str]] = [
    ("#6366f1", "#a855f7"),
    ("#ec4899", "#f43f5e"),
    ("#0ea5e9", "#2563eb"),
    ("#10b981", "#059669"),
    ("#f59e0b", "#ef4444"),
    ("#14b8a6", "#0284c7"),
    ("#8b5cf6", "#ec4899"),
    ("#f97316", "#db2777"),
    ("#22c55e", "#0d9488"),
    ("#3b82f6", "#6366f1"),
]

_TRACK_NUM_PREFIX_RE = re.compile(r"^\s*\d{1,3}\s*[-._)]\s*")


def _parse_filename_fallback(file_path: Path) -> tuple[str, str]:
    """
    Parse 'Artist - Title.ext' (handling optional leading track numbers like '01 - Artist - Title').
    Fallback: ('Unbekannt', stem).
    """
    stem = file_path.stem.strip()
    cleaned = _TRACK_NUM_PREFIX_RE.sub("", stem, count=1).strip()
    candidate = cleaned or stem

    if " - " in candidate:
        parts = [p.strip() for p in candidate.split(" - ") if p.strip()]
        if len(parts) >= 2:
            artist = parts[0]
            title = " - ".join(parts[1:])
            return artist, title

    return "Unbekannt", candidate


def _extract_first_tag(tags: Any, keys: tuple[str, ...]) -> str:
    if not tags:
        return ""
    for key in keys:
        val = tags.get(key)
        if val is None:
            continue
        if isinstance(val, (list, tuple)):
            for item in val:
                text = str(item).strip()
                if text:
                    return text
        else:
            text = str(val).strip()
            if text:
                return text
    return ""


def _parse_replaygain_db(raw_audio: Any) -> Optional[float]:
    if raw_audio is None or not getattr(raw_audio, "tags", None):
        return None
    tags = raw_audio.tags
    candidates: list[str] = []
    for k in ("TXXX:REPLAYGAIN_TRACK_GAIN", "TXXX:replaygain_track_gain", "replaygain_track_gain", "REPLAYGAIN_TRACK_GAIN"):
        try:
            v = tags.get(k)
        except Exception:
            v = None
        if v is not None:
            if isinstance(v, (list, tuple)):
                candidates.extend(str(x) for x in v)
            else:
                candidates.append(str(v))

    for raw in candidates:
        m = re.search(r"([+-]?\d+(?:\.\d+)?)\s*dB", raw, re.IGNORECASE)
        if m:
            try:
                val = float(m.group(1))
                if -24.0 <= val <= 24.0:
                    return val
            except ValueError:
                pass
    return None


def _extract_embedded_cover_bytes(raw_audio: Any) -> Optional[bytes]:
    if raw_audio is None:
        return None

    # FLAC
    pictures = getattr(raw_audio, "pictures", None)
    if pictures:
        for pic in pictures:
            if getattr(pic, "data", None):
                return bytes(pic.data)

    tags = getattr(raw_audio, "tags", None)
    if not tags:
        return None

    # MP3 / ID3 APIC frames
    try:
        for key in list(tags.keys()):
            if str(key).startswith("APIC"):
                frame = tags[key]
                data = getattr(frame, "data", None)
                if data:
                    return bytes(data)
    except Exception:
        pass

    # MP4 / M4A covr atom
    try:
        covr = tags.get("covr")
        if covr and len(covr) > 0:
            return bytes(covr[0])
    except Exception:
        pass

    # Ogg / Opus metadata_block_picture (base64 FLAC Picture)
    try:
        mbp = tags.get("metadata_block_picture")
        if mbp and len(mbp) > 0:
            raw_b64 = mbp[0]
            pic = Picture(base64.b64decode(raw_b64))
            if pic.data:
                return bytes(pic.data)
    except Exception:
        pass

    # ASF / WMA WM/Picture
    try:
        wm_pics = tags.get("WM/Picture")
        if wm_pics and len(wm_pics) > 0:
            blob = wm_pics[0].value if hasattr(wm_pics[0], "value") else bytes(wm_pics[0])
            # WM/Picture structure: 1B type, 4B data_len, UTF-16LE mime + \0\0, UTF-16LE desc + \0\0, image data
            if isinstance(blob, (bytes, bytearray)) and len(blob) > 10:
                idx = 5
                # Skip 2 null-terminated UTF-16LE strings
                for _ in range(2):
                    while idx + 1 < len(blob) and not (blob[idx] == 0 and blob[idx + 1] == 0):
                        idx += 2
                    idx += 2
                if idx < len(blob):
                    return bytes(blob[idx:])
    except Exception:
        pass

    return None


def _probe_duration_ffprobe(file_path: Path) -> float:
    try:
        proc = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                str(file_path),
            ],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        out = proc.stdout.strip()
        if out:
            val = float(out)
            if val > 0:
                return val
    except Exception:
        pass
    return 0.0


def _cache_raster_cover(image_bytes: bytes, covers_dir: Path) -> Optional[str]:
    digest = hashlib.sha1(image_bytes).hexdigest()[:16]
    filename = f"{digest}.jpg"
    target = covers_dir / filename
    if target.exists() and target.stat().st_size > 0:
        return filename

    try:
        with Image.open(io.BytesIO(image_bytes)) as img:
            rgb = ImageOps.exif_transpose(img).convert("RGB")
            thumb = ImageOps.fit(rgb, (300, 300), method=Image.Resampling.LANCZOS)
            tmp_target = covers_dir / f".tmp_{filename}"
            thumb.save(tmp_target, format="JPEG", quality=84, optimize=True)
            os.replace(tmp_target, target)
            return filename
    except Exception as exc:
        logger.debug("Failed to process cover image: %s", exc)
        return None


def _find_folder_cover(folder: Path, folder_cache: dict[Path, Optional[bytes]]) -> Optional[bytes]:
    if folder in folder_cache:
        return folder_cache[folder]

    image_files: list[Path] = []
    try:
        for entry in sorted(folder.iterdir()):
            if entry.is_file() and not entry.name.startswith(".") and entry.suffix.lower() in IMAGE_EXTENSIONS:
                image_files.append(entry)
    except OSError:
        folder_cache[folder] = None
        return None

    chosen: Optional[Path] = None
    for stem in PREFERRED_COVER_STEMS:
        for img in image_files:
            if img.stem.lower() == stem:
                chosen = img
                break
        if chosen is not None:
            break

    if chosen is None and image_files:
        chosen = image_files[0]

    data: Optional[bytes] = None
    if chosen is not None:
        try:
            data = chosen.read_bytes()
        except OSError:
            data = None

    folder_cache[folder] = data
    return data


def _generate_placeholder_cover(artist: str, title: str, covers_dir: Path) -> str:
    key = f"{artist.lower().strip()}|{title.lower().strip()}"
    digest = hashlib.sha1(key.encode("utf-8")).hexdigest()[:16]
    filename = f"ph_{digest}.svg"
    target = covers_dir / filename
    if target.exists() and target.stat().st_size > 0:
        return filename

    palette_idx = int(digest[:4], 16) % len(PLACEHOLDER_PALETTES)
    c1, c2 = PLACEHOLDER_PALETTES[palette_idx]

    words = [w for w in re.split(r"[\s\-_/]+", artist if artist and artist != "Unbekannt" else title) if w]
    if len(words) >= 2:
        initials = (words[0][0] + words[1][0]).upper()
    elif len(words) == 1:
        initials = words[0][:2].upper()
    else:
        initials = "♫"

    safe_initials = html.escape(initials)
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300" width="300" height="300">'
        "<defs>"
        f'<linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">'
        f'<stop offset="0%" stop-color="{c1}"/>'
        f'<stop offset="100%" stop-color="{c2}"/>'
        "</linearGradient>"
        "</defs>"
        '<rect width="300" height="300" fill="url(#g)"/>'
        '<circle cx="150" cy="150" r="105" fill="rgba(255,255,255,0.08)"/>'
        '<circle cx="150" cy="150" r="65" fill="rgba(0,0,0,0.12)"/>'
        f'<text x="150" y="172" text-anchor="middle" fill="#ffffff" '
        'font-family="system-ui, -apple-system, DejaVu Sans, sans-serif" '
        'font-size="88" font-weight="700" letter-spacing="2">'
        f"{safe_initials}</text>"
        "</svg>"
    )
    tmp_target = covers_dir / f".tmp_{filename}"
    tmp_target.write_text(svg, encoding="utf-8")
    os.replace(tmp_target, target)
    return filename


def _needs_transcode(ext: str, raw_audio: Any) -> bool:
    if ext in TRANSCODE_EXTENSIONS:
        return True
    # Detect ALAC inside .m4a container (Chromium cannot natively decode ALAC)
    if ext == ".m4a" and raw_audio is not None and getattr(raw_audio, "info", None):
        codec = str(getattr(raw_audio.info, "codec", "") or "").lower()
        codec_desc = str(getattr(raw_audio.info, "codec_description", "") or "").lower()
        if "alac" in codec or "alac" in codec_desc:
            return True
    return False


def scan_music_library(config: AppConfig, db: Database) -> dict[str, Any]:
    """
    Incrementally scan config.music_dir (read-only) and synchronize tracks into SQLite.
    Stores POSIX relative paths so the database remains portable across host and Docker mounts.
    """
    started = time.time()
    music_dir = config.music_dir
    covers_dir = config.covers_dir
    covers_dir.mkdir(parents=True, exist_ok=True)

    if not music_dir.exists() or not music_dir.is_dir():
        logger.warning("Music directory does not exist: %s", music_dir)
        return {
            "status": "warning",
            "music_dir": str(music_dir),
            "scanned_files": 0,
            "added": 0,
            "updated": 0,
            "skipped_unchanged": 0,
            "removed": 0,
            "errors": 1,
            "duration_sec": round(time.time() - started, 2),
        }

    existing = db.get_existing_track_index()
    present_paths: set[str] = set()
    to_upsert: list[dict[str, Any]] = []
    folder_cover_cache: dict[Path, Optional[bytes]] = {}

    scanned_files = 0
    skipped_unchanged = 0
    errors = 0

    for root, dirs, files in os.walk(music_dir):
        # Skip hidden directories and keep deterministic order
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
        root_path = Path(root)

        for fname in sorted(files):
            if fname.startswith("."):
                continue
            fpath = root_path / fname
            ext = fpath.suffix.lower()
            if ext not in ALL_AUDIO_EXTENSIONS:
                continue

            scanned_files += 1
            try:
                rel_path = fpath.relative_to(music_dir)
                rel_posix = rel_path.as_posix()
                stat = fpath.stat()
            except OSError as exc:
                logger.warning("Cannot stat %s: %s", fpath, exc)
                errors += 1
                continue

            present_paths.add(rel_posix)

            # Incremental check: skip unchanged files whose cached cover still exists
            prev = existing.get(rel_posix)
            if (
                prev is not None
                and prev["is_available"] == 1
                and abs(float(prev["file_mtime"]) - stat.st_mtime) < 0.01
                and int(prev["file_size"]) == stat.st_size
                and prev["cover_file"]
                and (covers_dir / prev["cover_file"]).exists()
            ):
                skipped_unchanged += 1
                continue

            # Folder categorization
            if len(rel_path.parts) >= 2:
                top_folder = rel_path.parts[0]
                is_basis = top_folder == "_basis"
                category = "_basis" if is_basis else top_folder
            else:
                is_basis = False
                category = "Sonstige"

            # Extract metadata via mutagen
            raw_audio = None
            easy_audio = None
            try:
                raw_audio = mutagen.File(str(fpath))
            except Exception as exc:
                logger.debug("mutagen raw read failed for %s: %s", rel_posix, exc)
            try:
                easy_audio = mutagen.File(str(fpath), easy=True)
            except Exception:
                easy_audio = None

            fallback_artist, fallback_title = _parse_filename_fallback(fpath)
            easy_tags = getattr(easy_audio, "tags", None)
            title = _extract_first_tag(easy_tags, ("title",)) or fallback_title
            artist = _extract_first_tag(easy_tags, ("artist", "albumartist")) or fallback_artist
            album = _extract_first_tag(easy_tags, ("album",))

            # Fallback to raw tags for formats where easy=True might not expose them (e.g. ASF/WMA)
            if (not title or title == fallback_title or artist == fallback_artist) and getattr(raw_audio, "tags", None):
                raw_tags = raw_audio.tags
                if not _extract_first_tag(easy_tags, ("title",)):
                    t_raw = _extract_first_tag(raw_tags, ("Title", "TIT2", "\xa9nam"))
                    if t_raw:
                        title = t_raw
                if not _extract_first_tag(easy_tags, ("artist", "albumartist")):
                    a_raw = _extract_first_tag(raw_tags, ("Author", "TPE1", "\xa9ART", "WM/AlbumArtist"))
                    if a_raw:
                        artist = a_raw
                if not album:
                    alb_raw = _extract_first_tag(raw_tags, ("WM/AlbumTitle", "TALB", "\xa9alb"))
                    if alb_raw:
                        album = alb_raw

            duration_sec = 0.0
            if raw_audio is not None and getattr(raw_audio, "info", None):
                duration_sec = float(getattr(raw_audio.info, "length", 0.0) or 0.0)
            if duration_sec <= 0.0:
                duration_sec = _probe_duration_ffprobe(fpath)

            replaygain_db = _parse_replaygain_db(raw_audio)
            needs_transcode = _needs_transcode(ext, raw_audio)

            # Cover extraction: embedded -> folder image -> SVG placeholder
            cover_file: Optional[str] = None
            emb_bytes = _extract_embedded_cover_bytes(raw_audio)
            if emb_bytes:
                cover_file = _cache_raster_cover(emb_bytes, covers_dir)

            if not cover_file:
                folder_bytes = _find_folder_cover(fpath.parent, folder_cover_cache)
                if folder_bytes:
                    cover_file = _cache_raster_cover(folder_bytes, covers_dir)

            if not cover_file:
                cover_file = _generate_placeholder_cover(artist, title, covers_dir)

            to_upsert.append(
                {
                    "file_path": rel_posix,
                    "title": title,
                    "artist": artist,
                    "album": album,
                    "category": category,
                    "is_basis": is_basis,
                    "duration_sec": round(duration_sec, 2),
                    "file_format": ext.lstrip("."),
                    "needs_transcode": needs_transcode,
                    "cover_file": cover_file,
                    "replaygain_db": replaygain_db,
                    "file_mtime": stat.st_mtime,
                    "file_size": stat.st_size,
                }
            )

    added, updated = db.upsert_tracks_batch(to_upsert) if to_upsert else (0, 0)
    removed = db.mark_missing_tracks_unavailable(present_paths)

    result = {
        "status": "ok",
        "music_dir": str(music_dir),
        "scanned_files": scanned_files,
        "added": added,
        "updated": updated,
        "skipped_unchanged": skipped_unchanged,
        "removed": removed,
        "errors": errors,
        "duration_sec": round(time.time() - started, 2),
    }
    logger.info("Library scan finished: %s", result)
    return result
