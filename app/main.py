from __future__ import annotations

import asyncio
import hashlib
import hmac
import io
import json
import logging
import os
import re
import secrets
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, Optional

import qrcode
from fastapi import Depends, FastAPI, File, HTTPException, Query, Request, Response, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel, Field

from app.audio_stream import build_audio_response, terminate_all_transcoders
from app.config import AppConfig, get_guest_url, is_config_writable, load_config, save_config_file
from app.database import Database, QueueError
from app.scanner import ALL_AUDIO_EXTENSIONS, scan_music_library
from app.theme_manager import (
    delete_custom_theme,
    delete_theme_background,
    delete_theme_logo,
    list_available_themes,
    load_theme_config,
    resolve_theme_file,
    sanitize_slug,
    save_theme,
    save_theme_background,
    save_theme_logo,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("jukebox.main")


# ------------------------------------------------------------------
# Request Schemas
# ------------------------------------------------------------------
class EnqueueRequest(BaseModel):
    track_id: int
    source: Literal["guest", "kiosk"] = "guest"


class UpvoteRequest(BaseModel):
    source: Literal["guest", "kiosk"] = "guest"


class AdvanceRequest(BaseModel):
    finished_queue_id: Optional[int] = None
    reason: Literal["played", "error"] = "played"


class SyncStartRequest(BaseModel):
    queue_id: int


class AdminLoginRequest(BaseModel):
    pin: str = Field(..., min_length=1, max_length=64)


class PausePlaybackRequest(BaseModel):
    paused: bool


class VolumeRequest(BaseModel):
    volume: float = Field(..., ge=0.0, le=1.0)


class ClearQueueRequest(BaseModel):
    keep_playing: bool = True


class SettingsUpdateRequest(BaseModel):
    active_theme: Optional[str] = None
    cooldown_minutes: Optional[int] = Field(default=None, ge=0, le=1440)
    crossfade_seconds: Optional[int] = Field(default=None, ge=0, le=30)
    requests_paused: Optional[bool] = None
    max_requests_per_session: Optional[int] = Field(default=None, ge=1, le=50)
    kiosk_rate_limit: Optional[bool] = None


class ThemeSaveRequest(BaseModel):
    id: Optional[str] = None
    name: str = Field(..., min_length=1, max_length=48)
    party_title: str = Field(default="PARTY JUKEBOX", min_length=1, max_length=60)
    subtitle: str = Field(default="", max_length=100)
    enqueue_label: str = Field(default="+ Einreihen", min_length=1, max_length=24)
    upvote_label: str = Field(default="+1", min_length=1, max_length=12)
    effect: Literal["none", "sparkles", "snow", "confetti", "bubbles"] = "none"
    font_style: Literal["sans", "serif", "display"] = "sans"
    bg_mode: Literal["gradient", "solid", "image"] = "gradient"
    bg_primary: str = "#0b1020"
    bg_secondary: str = "#121a30"
    accent_color: str = "#6366f1"
    accent_secondary: str = "#ec4899"
    text_primary: str = "#f8fafc"
    text_secondary: str = "#cbd5e1"
    gradient_angle: int = Field(default=145, ge=0, le=360)
    bg_overlay_opacity: float = Field(default=0.58, ge=0.0, le=0.92)
    border_radius: int = Field(default=16, ge=4, le=32)
    activate: bool = False


class VisualizerConfigRequest(BaseModel):
    active: Optional[bool] = None
    mode: Optional[Literal["spectrum-tunnel", "radial-bars", "aurora-waves", "kaleidoscope"]] = None
    orientation: Optional[Literal["landscape", "portrait", "portrait-ccw"]] = None
    logo_motion: Optional[Literal["bounce", "orbit", "center-pulse"]] = None
    show_hud: Optional[bool] = None


class SystemConfigUpdateRequest(BaseModel):
    music_dir: Optional[str] = Field(default=None, max_length=1024)
    public_base_url: Optional[str] = Field(default=None, max_length=256)
    admin_pin: Optional[str] = Field(default=None, max_length=64)
    rescan_on_change: bool = True


# ------------------------------------------------------------------
# WebSocket Connection Manager (with Kiosk IDs, Self-Reload & Master Switch)
# ------------------------------------------------------------------
_KIOSK_ID_RE = re.compile(r"^[A-Za-z0-9_-]{2,24}$")
_KIOSK_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
WS_HEARTBEAT_TIMEOUT_SEC = 70.0


def _generate_kiosk_id() -> str:
    return "K-" + "".join(secrets.choice(_KIOSK_ALPHABET) for _ in range(4))


def _parse_device_label(user_agent: str) -> str:
    ua = user_agent or ""
    if "Edg/" in ua:
        browser = "Edge"
    elif "Firefox/" in ua:
        browser = "Firefox"
    elif "Chromium/" in ua:
        browser = "Chromium"
    elif "Chrome/" in ua:
        browser = "Chrome"
    elif "Safari/" in ua:
        browser = "Safari"
    else:
        browser = "Browser"

    if "Android" in ua:
        os_name = "Android"
    elif "iPhone" in ua or "iPad" in ua:
        os_name = "iOS"
    elif "Windows" in ua:
        os_name = "Windows"
    elif "Mac OS X" in ua:
        os_name = "macOS"
    elif "Linux" in ua:
        os_name = "Linux"
    else:
        os_name = "Unbekannt"
    return f"{browser} / {os_name}"


@dataclass
class _ClientInfo:
    ws: WebSocket
    role: str
    client_id: str
    ip: str
    device: str
    is_local: bool
    connected_at: float
    last_seen: float


class ConnectionManager:
    def __init__(self) -> None:
        self._connections: dict[WebSocket, _ClientInfo] = {}
        self._kiosk_master: Optional[WebSocket] = None
        self._lock = asyncio.Lock()

    def _sanitize_kiosk_id(self, raw: Optional[str]) -> str:
        if raw:
            cleaned = raw.strip()
            if _KIOSK_ID_RE.match(cleaned):
                return cleaned.upper()
        return _generate_kiosk_id()

    async def connect(
        self,
        ws: WebSocket,
        role: str,
        raw_client_id: Optional[str] = None,
        ip: str = "unknown",
        user_agent: str = "",
    ) -> tuple[_ClientInfo, bool, Optional[WebSocket]]:
        """
        Accept WebSocket and register client metadata.
        If a kiosk reconnects with the same client_id (page reload / reconnect),
        it atomically replaces its stale socket and preserves Master status.
        Returns: (client_info, is_master, replaced_stale_ws)
        """
        await ws.accept()
        now = time.time()
        client_id = self._sanitize_kiosk_id(raw_client_id) if role == "kiosk" else (raw_client_id or secrets.token_hex(4))
        info = _ClientInfo(
            ws=ws,
            role=role,
            client_id=client_id,
            ip=ip,
            device=_parse_device_label(user_agent),
            is_local=ip in {"127.0.0.1", "::1", "localhost"},
            connected_at=now,
            last_seen=now,
        )

        is_master = False
        replaced_ws: Optional[WebSocket] = None

        async with self._lock:
            if role == "kiosk":
                # Replace any stale socket from the exact same kiosk tab (reload/reconnect)
                for old_ws, old_info in list(self._connections.items()):
                    if old_info.role == "kiosk" and old_info.client_id == client_id:
                        replaced_ws = old_ws
                        self._connections.pop(old_ws, None)
                        if self._kiosk_master is old_ws:
                            self._kiosk_master = ws
                            is_master = True
                        break

                self._connections[ws] = info
                if self._kiosk_master is None:
                    self._kiosk_master = ws
                    is_master = True
                elif self._kiosk_master is ws:
                    is_master = True
            else:
                self._connections[ws] = info

        if replaced_ws is not None:
            try:
                await replaced_ws.close(code=1000, reason="Replaced by reconnect")
            except Exception:
                pass

        return info, is_master, replaced_ws

    async def touch(self, ws: WebSocket) -> None:
        async with self._lock:
            info = self._connections.get(ws)
            if info is not None:
                info.last_seen = time.time()

    async def disconnect(self, ws: WebSocket) -> tuple[bool, Optional[WebSocket]]:
        """Remove a WebSocket. Returns (was_kiosk, promoted_kiosk_ws)."""
        was_kiosk = False
        promoted_kiosk: Optional[WebSocket] = None
        async with self._lock:
            removed = self._connections.pop(ws, None)
            if removed is not None and removed.role == "kiosk":
                was_kiosk = True
            if self._kiosk_master is ws:
                self._kiosk_master = None
                for candidate, info in self._connections.items():
                    if info.role == "kiosk":
                        self._kiosk_master = candidate
                        promoted_kiosk = candidate
                        break
        return was_kiosk, promoted_kiosk

    async def set_kiosk_master(self, target_client_id: str) -> tuple[bool, Optional[WebSocket], list[WebSocket]]:
        """
        Manually assign Audio-Master status to a connected kiosk by client_id.
        Returns (found, new_master_ws, other_kiosk_sockets).
        """
        norm = target_client_id.strip().upper()
        async with self._lock:
            target_ws: Optional[WebSocket] = None
            kiosk_sockets: list[WebSocket] = []
            for ws, info in self._connections.items():
                if info.role == "kiosk":
                    kiosk_sockets.append(ws)
                    if info.client_id.upper() == norm:
                        target_ws = ws
            if target_ws is None:
                return False, None, []
            self._kiosk_master = target_ws
            others = [ws for ws in kiosk_sockets if ws is not target_ws]
            return True, target_ws, others

    @property
    def kiosk_master_id(self) -> Optional[str]:
        if self._kiosk_master is None:
            return None
        info = self._connections.get(self._kiosk_master)
        return info.client_id if info else None

    def list_kiosks(self) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        for ws, info in list(self._connections.items()):
            if info.role == "kiosk":
                items.append(
                    {
                        "client_id": info.client_id,
                        "ip": info.ip,
                        "device": info.device,
                        "is_local": info.is_local,
                        "connected_at": info.connected_at,
                        "last_seen": info.last_seen,
                        "is_master": ws is self._kiosk_master,
                    }
                )
        items.sort(key=lambda x: (0 if x["is_master"] else 1, x["connected_at"]))
        return items

    async def send_personal(self, ws: WebSocket, event_type: str, payload: dict[str, Any]) -> None:
        msg = json.dumps({"type": event_type, "payload": payload, "server_ts": time.time()})
        try:
            await ws.send_text(msg)
        except Exception:
            await self.disconnect(ws)

    async def broadcast(
        self,
        event_type: str,
        payload: dict[str, Any],
        roles: Optional[set[str]] = None,
    ) -> None:
        msg = json.dumps({"type": event_type, "payload": payload, "server_ts": time.time()})
        async with self._lock:
            targets = [
                ws
                for ws, info in self._connections.items()
                if roles is None or info.role in roles
            ]
        stale: list[WebSocket] = []
        for ws in targets:
            try:
                await ws.send_text(msg)
            except Exception:
                stale.append(ws)
        for ws in stale:
            await self.disconnect(ws)

    async def broadcast_kiosk_roster(self) -> None:
        """Push updated kiosk list to Admins and current master_id to all Kiosks."""
        kiosks = self.list_kiosks()
        master_id = self.kiosk_master_id
        await self.broadcast(
            "KIOSKS_UPDATED",
            {"kiosks": kiosks, "master_id": master_id},
            roles={"admin"},
        )
        # Keep non-master kiosks aware of who currently holds Master status
        async with self._lock:
            kiosk_targets = [
                (ws, ws is self._kiosk_master)
                for ws, info in self._connections.items()
                if info.role == "kiosk"
            ]
        for ws, is_master in kiosk_targets:
            await self.send_personal(
                ws,
                "KIOSK_MASTER_CHANGED",
                {"is_kiosk_master": is_master, "master_id": master_id},
            )

    @property
    def client_counts(self) -> dict[str, int]:
        counts = {"total": len(self._connections), "kiosk": 0, "guest": 0, "admin": 0}
        for info in self._connections.values():
            if info.role in counts:
                counts[info.role] += 1
        return counts


# ------------------------------------------------------------------
# Admin Auth Helper (HMAC Cookie + Brute-Force Throttle)
# ------------------------------------------------------------------
class AdminAuth:
    COOKIE_NAME = "jukebox_admin"
    TOKEN_TTL = 12 * 3600

    def __init__(self, pin: str) -> None:
        self._pin = pin
        self._secret = secrets.token_bytes(32)
        self._failed_attempts: dict[str, list[float]] = {}

    def set_pin(self, pin: str) -> None:
        self._pin = pin.strip()

    def verify_pin(self, pin: str, client_ip: str) -> bool:
        now = time.time()
        attempts = [ts for ts in self._failed_attempts.get(client_ip, []) if now - ts < 60.0]
        if len(attempts) >= 5:
            raise HTTPException(
                status_code=429,
                detail="Zu viele Fehlversuche. Bitte 1 Minute warten.",
            )

        if hmac.compare_digest(pin.strip(), self._pin):
            self._failed_attempts.pop(client_ip, None)
            return True

        attempts.append(now)
        self._failed_attempts[client_ip] = attempts
        return False

    def create_token(self) -> str:
        issued = str(int(time.time()))
        nonce = secrets.token_hex(8)
        body = f"{issued}.{nonce}"
        sig = hmac.new(self._secret, body.encode("utf-8"), hashlib.sha256).hexdigest()
        return f"{body}.{sig}"

    def is_valid_token(self, token: Optional[str]) -> bool:
        if not token:
            return False
        parts = token.split(".")
        if len(parts) != 3:
            return False
        issued_str, nonce, sig = parts
        try:
            issued = int(issued_str)
        except ValueError:
            return False
        if time.time() - issued > self.TOKEN_TTL:
            return False
        body = f"{issued_str}.{nonce}"
        expected = hmac.new(self._secret, body.encode("utf-8"), hashlib.sha256).hexdigest()
        return hmac.compare_digest(sig, expected)


# ------------------------------------------------------------------
# App Factory
# ------------------------------------------------------------------
def create_app(custom_config: Optional[AppConfig] = None) -> FastAPI:
    config = custom_config or load_config()
    db = Database(config.db_path)
    ws_manager = ConnectionManager()
    admin_auth = AdminAuth(config.admin_pin)
    queue_lock = asyncio.Lock()
    scan_lock = asyncio.Lock()
    qr_cache: dict[str, bytes] = {}
    last_scan_result: dict[str, Any] = {}

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        db.init_db(config)
        sys_overrides = db.get_system_config()
        if not os.getenv("JUKEBOX_MUSIC_DIR") and isinstance(sys_overrides.get("music_dir"), str):
            override_dir = Path(sys_overrides["music_dir"]).expanduser().resolve()
            if override_dir.exists() and override_dir.is_dir():
                config.music_dir = override_dir
        if not os.getenv("JUKEBOX_PUBLIC_URL") and "public_base_url" in sys_overrides:
            raw_url = sys_overrides.get("public_base_url")
            config.public_base_url = str(raw_url).strip().rstrip("/") or None if raw_url else None
        if not os.getenv("JUKEBOX_ADMIN_PIN") and isinstance(sys_overrides.get("admin_pin"), str):
            saved_pin = sys_overrides["admin_pin"].strip()
            if len(saved_pin) >= 4:
                config.admin_pin = saved_pin
                admin_auth.set_pin(saved_pin)
        logger.info("Starting initial incremental music scan on %s", config.music_dir)
        scan_res = await asyncio.to_thread(scan_music_library, config, db)
        last_scan_result.clear()
        last_scan_result.update(scan_res)
        async with queue_lock:
            db.ensure_playback_slots()
        yield
        logger.info("Shutting down Party-Jukebox, terminating active ffmpeg streams...")
        await terminate_all_transcoders()

    app = FastAPI(title="Lokale Party-Jukebox", version="1.0.0", lifespan=lifespan)

    # Expose internals for tests / inspection
    app.state.config = config
    app.state.db = db
    app.state.ws_manager = ws_manager
    app.state.last_scan_result = last_scan_result

    # Ensure mount directories exist
    config.static_dir.mkdir(parents=True, exist_ok=True)
    config.covers_dir.mkdir(parents=True, exist_ok=True)
    config.themes_dir.mkdir(parents=True, exist_ok=True)
    config.custom_themes_dir.mkdir(parents=True, exist_ok=True)
    config.templates_dir.mkdir(parents=True, exist_ok=True)

    app.mount("/covers", StaticFiles(directory=str(config.covers_dir)), name="covers")
    app.mount("/static", StaticFiles(directory=str(config.static_dir)), name="static")

    @app.get("/themes/{theme_id}/{filename}", include_in_schema=False)
    async def serve_theme_asset(theme_id: str, filename: str) -> Response:
        asset = resolve_theme_file(config.themes_dir, config.custom_themes_dir, theme_id, filename)
        if asset is None:
            raise HTTPException(status_code=404, detail="Theme-Asset nicht gefunden.")
        return FileResponse(asset, headers={"Cache-Control": "no-cache"})

    templates = Jinja2Templates(directory=str(config.templates_dir))

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------
    SESSION_COOKIE = "jukebox_session"

    def get_session_id(request: Request, response: Response) -> str:
        sid = request.headers.get("x-session-id") or request.cookies.get(SESSION_COOKIE)
        if not sid or len(sid) < 8 or len(sid) > 128:
            sid = secrets.token_urlsafe(16)
            response.set_cookie(
                key=SESSION_COOKIE,
                value=sid,
                httponly=True,
                samesite="lax",
                max_age=7 * 24 * 3600,
            )
        return sid

    def require_admin(request: Request) -> None:
        token = request.cookies.get(AdminAuth.COOKIE_NAME) or request.headers.get("x-admin-token")
        if not admin_auth.is_valid_token(token):
            raise HTTPException(status_code=401, detail="Admin-Authentifizierung erforderlich.")

    def build_state_payload(
        request_host: Optional[str] = None,
        scheme: str = "http",
        session_id: Optional[str] = None,
    ) -> dict[str, Any]:
        settings = db.get_settings()
        theme_id = str(settings.get("active_theme", config.active_theme))
        theme = load_theme_config(config.themes_dir, config.custom_themes_dir, theme_id)
        queue_snap = db.get_queue_snapshot()
        stats = db.get_library_stats()
        guest_url = get_guest_url(config, request_host=request_host, scheme=scheme)
        session_active = db.get_session_active_count(session_id) if session_id else 0

        return {
            "queue": queue_snap,
            "settings": settings,
            "theme": theme,
            "stats": stats,
            "guest_url": guest_url,
            "session_active_requests": session_active,
            "clients": ws_manager.client_counts,
            "last_scan": last_scan_result,
            "server_ts": time.time(),
        }

    def render_view_or_placeholder(template_name: str, request: Request, title: str) -> Response:
        tpl_file = config.templates_dir / template_name
        if tpl_file.is_file():
            settings = db.get_settings()
            theme_id = str(settings.get("active_theme", config.active_theme))
            theme = load_theme_config(config.themes_dir, config.custom_themes_dir, theme_id)
            return templates.TemplateResponse(
                request=request,
                name=template_name,
                context={
                    "theme": theme,
                    "settings": settings,
                    "guest_url": get_guest_url(config, request.headers.get("host"), request.url.scheme),
                },
            )
        return HTMLResponse(
            f"<html><body><h1>{title}</h1><p>Backend aktiv. Frontend-Template ({template_name}) folgt in Phase 4.</p></body></html>"
        )

    # ------------------------------------------------------------------
    # Views
    # ------------------------------------------------------------------
    @app.get("/favicon.ico", include_in_schema=False)
    async def favicon() -> Response:
        svg = (
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
            '<rect width="64" height="64" rx="16" fill="#6366f1"/>'
            '<circle cx="32" cy="32" r="18" fill="none" stroke="#fff" stroke-width="5"/>'
            '<circle cx="32" cy="32" r="5" fill="#fff"/>'
            "</svg>"
        )
        return Response(content=svg, media_type="image/svg+xml", headers={"Cache-Control": "public, max-age=86400"})

    @app.get("/", response_class=HTMLResponse)
    async def kiosk_view(request: Request) -> Response:
        return render_view_or_placeholder("kiosk.html", request, "Party-Jukebox Kiosk")

    @app.get("/guest", response_class=HTMLResponse)
    async def guest_view(request: Request) -> Response:
        return render_view_or_placeholder("guest.html", request, "Party-Jukebox Gäste-Remote")

    @app.get("/admin", response_class=HTMLResponse)
    async def admin_view(request: Request) -> Response:
        return render_view_or_placeholder("admin.html", request, "Party-Jukebox Admin")

    # ------------------------------------------------------------------
    # Public / Library / State Endpoints
    # ------------------------------------------------------------------
    @app.get("/api/health")
    async def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "library": db.get_library_stats(),
            "clients": ws_manager.client_counts,
            "last_scan": last_scan_result,
        }

    @app.get("/api/state")
    async def get_state(request: Request, response: Response) -> dict[str, Any]:
        sid = get_session_id(request, response)
        return build_state_payload(
            request_host=request.headers.get("host"),
            scheme=request.url.scheme,
            session_id=sid,
        )

    @app.get("/api/qr.png")
    async def get_qr_png(request: Request) -> Response:
        guest_url = get_guest_url(config, request.headers.get("host"), request.url.scheme)
        png_bytes = qr_cache.get(guest_url)
        if png_bytes is None:
            qr = qrcode.QRCode(
                version=None,
                error_correction=qrcode.constants.ERROR_CORRECT_M,
                box_size=8,
                border=2,
            )
            qr.add_data(guest_url)
            qr.make(fit=True)
            img = qr.make_image(fill_color="black", back_color="white")
            buf = io.BytesIO()
            img.save(buf, format="PNG")
            png_bytes = buf.getvalue()
            qr_cache[guest_url] = png_bytes

        return Response(
            content=png_bytes,
            media_type="image/png",
            headers={"Cache-Control": "public, max-age=300", "X-Guest-URL": guest_url},
        )

    @app.get("/api/themes")
    async def get_themes() -> dict[str, Any]:
        active = str(db.get_setting("active_theme", config.active_theme))
        return {
            "active_theme": active,
            "themes": list_available_themes(config.themes_dir, config.custom_themes_dir),
        }

    @app.get("/api/categories")
    async def get_categories() -> dict[str, Any]:
        return {"categories": db.get_categories()}

    @app.get("/api/tracks")
    async def get_tracks(
        request: Request,
        response: Response,
        q: str = Query(default=""),
        category: Optional[str] = Query(default=None),
        limit: int = Query(default=80, ge=1, le=250),
        offset: int = Query(default=0, ge=0),
        include_basis: bool = Query(default=True),
    ) -> dict[str, Any]:
        sid = get_session_id(request, response)
        return db.search_tracks(
            query=q,
            category=category,
            limit=limit,
            offset=offset,
            session_id=sid,
            include_basis=include_basis,
        )

    # ------------------------------------------------------------------
    # Queue & Voting Endpoints
    # ------------------------------------------------------------------
    @app.post("/api/queue")
    async def enqueue_track(body: EnqueueRequest, request: Request, response: Response) -> JSONResponse:
        sid = get_session_id(request, response)
        async with queue_lock:
            try:
                res = db.enqueue_track(
                    track_id=body.track_id,
                    session_id=sid,
                    source=body.source,
                )
            except QueueError as err:
                return JSONResponse(
                    status_code=400,
                    content={"error": err.code, "detail": err.message, **err.extra},
                )
            queue_snap = db.get_queue_snapshot()

        await ws_manager.broadcast("QUEUE_UPDATED", {"queue": queue_snap})
        if res.get("replaced_up_next"):
            await ws_manager.broadcast(
                "ADMIN_COMMAND",
                {"command": "RELOAD_UP_NEXT", "up_next": queue_snap["up_next"]},
            )

        payload = {
            **res,
            "queue": queue_snap,
            "session_active_requests": db.get_session_active_count(sid),
        }
        return JSONResponse(content=payload, headers=dict(response.headers))

    @app.post("/api/queue/{queue_id}/upvote")
    async def upvote_track(
        queue_id: int,
        body: UpvoteRequest,
        request: Request,
        response: Response,
    ) -> JSONResponse:
        sid = get_session_id(request, response)
        async with queue_lock:
            try:
                res = db.upvote_queue_item(queue_id=queue_id, session_id=sid, source=body.source)
            except QueueError as err:
                return JSONResponse(
                    status_code=400,
                    content={"error": err.code, "detail": err.message, **err.extra},
                )
            queue_snap = db.get_queue_snapshot()

        await ws_manager.broadcast("QUEUE_UPDATED", {"queue": queue_snap})
        return JSONResponse(content={**res, "queue": queue_snap}, headers=dict(response.headers))

    # ------------------------------------------------------------------
    # Kiosk Playback Lifecycle & Audio Streaming
    # ------------------------------------------------------------------
    @app.post("/api/playback/sync-start")
    async def sync_playback_start(body: SyncStartRequest) -> dict[str, Any]:
        """Refresh started_at when the Kiosk actually unlocks/begins playback."""
        async with queue_lock:
            updated = db.refresh_playing_started_at(body.queue_id)
            queue_snap = db.get_queue_snapshot()
        if updated:
            await ws_manager.broadcast(
                "NOW_PLAYING_CHANGED",
                {"playing": queue_snap["playing"], "up_next": queue_snap["up_next"]},
            )
        return {"updated": updated}

    @app.post("/api/playback/advance")
    async def advance_playback(body: AdvanceRequest) -> dict[str, Any]:
        async with queue_lock:
            reason = "skipped" if body.reason == "error" else "played"
            changed, queue_snap = db.advance_track(
                expected_queue_id=body.finished_queue_id,
                reason=reason,
            )

        if changed:
            await ws_manager.broadcast(
                "NOW_PLAYING_CHANGED",
                {"playing": queue_snap["playing"], "up_next": queue_snap["up_next"]},
            )
            await ws_manager.broadcast("QUEUE_UPDATED", {"queue": queue_snap})

        return {"changed": changed, "queue": queue_snap}

    @app.get("/api/audio/{track_id}")
    async def stream_audio(
        track_id: int,
        request: Request,
        transcode: Optional[bool] = Query(default=None),
    ) -> Response:
        track = db.get_track(track_id)
        if track is None or not track["is_available"]:
            raise HTTPException(status_code=404, detail="Track nicht gefunden.")
        try:
            file_path = config.resolve_music_file(track["file_path"])
        except ValueError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc

        return build_audio_response(
            file_path=file_path,
            file_format=track["file_format"],
            needs_transcode=bool(track["needs_transcode"]),
            request=request,
            force_transcode=transcode,
        )

    # ------------------------------------------------------------------
    # Admin Endpoints
    # ------------------------------------------------------------------
    @app.post("/api/admin/login")
    async def admin_login(body: AdminLoginRequest, request: Request, response: Response) -> dict[str, Any]:
        client_ip = request.client.host if request.client else "unknown"
        if not admin_auth.verify_pin(body.pin, client_ip):
            raise HTTPException(status_code=401, detail="Falsche PIN.")
        token = admin_auth.create_token()
        response.set_cookie(
            key=AdminAuth.COOKIE_NAME,
            value=token,
            httponly=True,
            samesite="lax",
            max_age=AdminAuth.TOKEN_TTL,
        )
        return {"authenticated": True, "token": token}

    @app.post("/api/admin/logout")
    async def admin_logout(response: Response) -> dict[str, Any]:
        response.delete_cookie(AdminAuth.COOKIE_NAME)
        return {"authenticated": False}

    @app.get("/api/admin/session")
    async def admin_session(request: Request) -> dict[str, Any]:
        token = request.cookies.get(AdminAuth.COOKIE_NAME) or request.headers.get("x-admin-token")
        return {"authenticated": admin_auth.is_valid_token(token)}

    @app.post("/api/admin/skip", dependencies=[Depends(require_admin)])
    async def admin_skip() -> dict[str, Any]:
        async with queue_lock:
            changed, queue_snap = db.advance_track(expected_queue_id=None, reason="skipped")

        await ws_manager.broadcast(
            "ADMIN_COMMAND",
            {
                "command": "SKIP_TRACK",
                "playing": queue_snap["playing"],
                "up_next": queue_snap["up_next"],
            },
        )
        await ws_manager.broadcast(
            "NOW_PLAYING_CHANGED",
            {"playing": queue_snap["playing"], "up_next": queue_snap["up_next"]},
        )
        await ws_manager.broadcast("QUEUE_UPDATED", {"queue": queue_snap})
        return {"skipped": changed, "queue": queue_snap}

    @app.post("/api/admin/playback/pause", dependencies=[Depends(require_admin)])
    async def admin_pause_playback(body: PausePlaybackRequest) -> dict[str, Any]:
        settings = db.update_settings({"playback_paused": body.paused})
        await ws_manager.broadcast("ADMIN_COMMAND", {"command": "SET_PAUSED", "paused": body.paused})
        await ws_manager.broadcast("SETTINGS_UPDATED", {"settings": settings})
        return {"settings": settings}

    @app.post("/api/admin/playback/volume", dependencies=[Depends(require_admin)])
    async def admin_volume(body: VolumeRequest) -> dict[str, Any]:
        vol = round(float(body.volume), 3)
        settings = db.update_settings({"master_volume": vol})
        await ws_manager.broadcast("ADMIN_COMMAND", {"command": "SET_VOLUME", "volume": vol})
        await ws_manager.broadcast("SETTINGS_UPDATED", {"settings": settings})
        return {"settings": settings}

    @app.delete("/api/admin/queue/{queue_id}", dependencies=[Depends(require_admin)])
    async def admin_delete_queue_item(queue_id: int) -> JSONResponse:
        async with queue_lock:
            try:
                res = db.remove_queue_item(queue_id)
            except QueueError as err:
                return JSONResponse(status_code=404, content={"error": err.code, "detail": err.message})
            queue_snap = db.get_queue_snapshot()

        if res["action"] == "skipped_playing":
            await ws_manager.broadcast(
                "ADMIN_COMMAND",
                {
                    "command": "SKIP_TRACK",
                    "playing": queue_snap["playing"],
                    "up_next": queue_snap["up_next"],
                },
            )
            await ws_manager.broadcast(
                "NOW_PLAYING_CHANGED",
                {"playing": queue_snap["playing"], "up_next": queue_snap["up_next"]},
            )
        elif res["reload_up_next"]:
            await ws_manager.broadcast(
                "ADMIN_COMMAND",
                {"command": "RELOAD_UP_NEXT", "up_next": queue_snap["up_next"]},
            )

        await ws_manager.broadcast("QUEUE_UPDATED", {"queue": queue_snap})
        return JSONResponse(content={**res, "queue": queue_snap})

    @app.post("/api/admin/queue/clear", dependencies=[Depends(require_admin)])
    async def admin_clear_queue(body: ClearQueueRequest) -> dict[str, Any]:
        async with queue_lock:
            queue_snap = db.clear_queue(keep_playing=body.keep_playing)

        if body.keep_playing:
            await ws_manager.broadcast(
                "ADMIN_COMMAND",
                {"command": "RELOAD_UP_NEXT", "up_next": queue_snap["up_next"]},
            )
        else:
            await ws_manager.broadcast(
                "ADMIN_COMMAND",
                {
                    "command": "SKIP_TRACK",
                    "playing": queue_snap["playing"],
                    "up_next": queue_snap["up_next"],
                },
            )
            await ws_manager.broadcast(
                "NOW_PLAYING_CHANGED",
                {"playing": queue_snap["playing"], "up_next": queue_snap["up_next"]},
            )
        await ws_manager.broadcast("QUEUE_UPDATED", {"queue": queue_snap})
        return {"queue": queue_snap}

    @app.post("/api/admin/cooldowns/reset", dependencies=[Depends(require_admin)])
    async def admin_reset_cooldowns() -> dict[str, Any]:
        async with queue_lock:
            cleared = db.reset_cooldowns()
            queue_snap = db.get_queue_snapshot()
        await ws_manager.broadcast("QUEUE_UPDATED", {"queue": queue_snap})
        return {"reset_tracks": cleared}

    @app.patch("/api/admin/settings", dependencies=[Depends(require_admin)])
    async def admin_update_settings(body: SettingsUpdateRequest) -> dict[str, Any]:
        updates = body.model_dump(exclude_none=True)
        if not updates:
            return {"settings": db.get_settings()}

        theme_changed = False
        if "active_theme" in updates:
            theme_id = sanitize_slug(str(updates["active_theme"]))
            available_ids = {t["id"] for t in list_available_themes(config.themes_dir, config.custom_themes_dir)}
            if theme_id not in available_ids:
                raise HTTPException(status_code=400, detail=f"Theme '{theme_id}' existiert nicht.")
            updates["active_theme"] = theme_id
            theme_changed = True

        settings = db.update_settings(updates)
        await ws_manager.broadcast("SETTINGS_UPDATED", {"settings": settings})

        theme_cfg = None
        if theme_changed:
            theme_cfg = load_theme_config(config.themes_dir, config.custom_themes_dir, settings["active_theme"])
            await ws_manager.broadcast("THEME_CHANGED", {"theme": theme_cfg})

        return {"settings": settings, "theme": theme_cfg}

    # ------------------------------------------------------------------
    # Admin Theme-Editor & Visualizer Endpoints
    # ------------------------------------------------------------------
    MAX_UPLOAD_BYTES = 10 * 1024 * 1024  # 10 MB

    @app.post("/api/admin/themes", dependencies=[Depends(require_admin)])
    async def admin_save_theme(body: ThemeSaveRequest) -> dict[str, Any]:
        theme_cfg = save_theme(config.themes_dir, config.custom_themes_dir, body.model_dump())
        active_id = str(db.get_setting("active_theme", config.active_theme))
        if body.activate:
            settings = db.update_settings({"active_theme": theme_cfg["id"]})
            await ws_manager.broadcast("SETTINGS_UPDATED", {"settings": settings})
            await ws_manager.broadcast("THEME_CHANGED", {"theme": theme_cfg})
        elif active_id == theme_cfg["id"]:
            await ws_manager.broadcast("THEME_CHANGED", {"theme": theme_cfg})
        return {
            "theme": theme_cfg,
            "themes": list_available_themes(config.themes_dir, config.custom_themes_dir),
            "active_theme": str(db.get_setting("active_theme", config.active_theme)),
        }

    @app.post("/api/admin/themes/{theme_id}/logo", dependencies=[Depends(require_admin)])
    async def admin_upload_theme_logo(theme_id: str, file: UploadFile = File(...)) -> dict[str, Any]:
        raw = await file.read()
        if not raw or len(raw) > MAX_UPLOAD_BYTES:
            raise HTTPException(status_code=400, detail="Datei leer oder größer als 10 MB.")
        try:
            theme_cfg = save_theme_logo(config.themes_dir, config.custom_themes_dir, theme_id, raw, file.filename or "")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if str(db.get_setting("active_theme", config.active_theme)) == theme_cfg["id"]:
            await ws_manager.broadcast("THEME_CHANGED", {"theme": theme_cfg})
        return {
            "theme": theme_cfg,
            "themes": list_available_themes(config.themes_dir, config.custom_themes_dir),
        }

    @app.delete("/api/admin/themes/{theme_id}/logo", dependencies=[Depends(require_admin)])
    async def admin_delete_theme_logo(theme_id: str) -> dict[str, Any]:
        theme_cfg = delete_theme_logo(config.themes_dir, config.custom_themes_dir, theme_id)
        if str(db.get_setting("active_theme", config.active_theme)) == theme_cfg["id"]:
            await ws_manager.broadcast("THEME_CHANGED", {"theme": theme_cfg})
        return {
            "theme": theme_cfg,
            "themes": list_available_themes(config.themes_dir, config.custom_themes_dir),
        }

    @app.post("/api/admin/themes/{theme_id}/background", dependencies=[Depends(require_admin)])
    async def admin_upload_theme_background(theme_id: str, file: UploadFile = File(...)) -> dict[str, Any]:
        raw = await file.read()
        if not raw or len(raw) > MAX_UPLOAD_BYTES:
            raise HTTPException(status_code=400, detail="Datei leer oder größer als 10 MB.")
        try:
            theme_cfg = save_theme_background(config.themes_dir, config.custom_themes_dir, theme_id, raw)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if str(db.get_setting("active_theme", config.active_theme)) == theme_cfg["id"]:
            await ws_manager.broadcast("THEME_CHANGED", {"theme": theme_cfg})
        return {
            "theme": theme_cfg,
            "themes": list_available_themes(config.themes_dir, config.custom_themes_dir),
        }

    @app.delete("/api/admin/themes/{theme_id}/background", dependencies=[Depends(require_admin)])
    async def admin_delete_theme_background(theme_id: str) -> dict[str, Any]:
        theme_cfg = delete_theme_background(config.themes_dir, config.custom_themes_dir, theme_id)
        if str(db.get_setting("active_theme", config.active_theme)) == theme_cfg["id"]:
            await ws_manager.broadcast("THEME_CHANGED", {"theme": theme_cfg})
        return {
            "theme": theme_cfg,
            "themes": list_available_themes(config.themes_dir, config.custom_themes_dir),
        }

    @app.delete("/api/admin/themes/{theme_id}", dependencies=[Depends(require_admin)])
    async def admin_delete_theme(theme_id: str) -> dict[str, Any]:
        try:
            deleted = delete_custom_theme(config.custom_themes_dir, theme_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if not deleted:
            raise HTTPException(status_code=404, detail="Eigenes Theme nicht gefunden.")

        active_id = str(db.get_setting("active_theme", config.active_theme))
        if active_id == sanitize_slug(theme_id):
            settings = db.update_settings({"active_theme": "default"})
            default_cfg = load_theme_config(config.themes_dir, config.custom_themes_dir, "default")
            await ws_manager.broadcast("SETTINGS_UPDATED", {"settings": settings})
            await ws_manager.broadcast("THEME_CHANGED", {"theme": default_cfg})

        return {
            "deleted": True,
            "themes": list_available_themes(config.themes_dir, config.custom_themes_dir),
            "active_theme": str(db.get_setting("active_theme", config.active_theme)),
        }

    @app.post("/api/admin/visualizer", dependencies=[Depends(require_admin)])
    async def admin_set_visualizer(body: VisualizerConfigRequest) -> dict[str, Any]:
        updates: dict[str, Any] = {}
        if body.active is not None:
            updates["visualizer_active"] = body.active
        if body.mode is not None:
            updates["visualizer_mode"] = body.mode
        if body.orientation is not None:
            updates["visualizer_orientation"] = body.orientation
        if body.logo_motion is not None:
            updates["visualizer_logo_motion"] = body.logo_motion
        if body.show_hud is not None:
            updates["visualizer_show_hud"] = body.show_hud

        settings = db.update_settings(updates) if updates else db.get_settings()
        viz_state = {
            "active": bool(settings.get("visualizer_active", False)),
            "mode": settings.get("visualizer_mode", "spectrum-tunnel"),
            "orientation": settings.get("visualizer_orientation", "landscape"),
            "logo_motion": settings.get("visualizer_logo_motion", "bounce"),
            "show_hud": bool(settings.get("visualizer_show_hud", True)),
        }
        await ws_manager.broadcast("ADMIN_COMMAND", {"command": "SET_VISUALIZER", **viz_state})
        await ws_manager.broadcast("SETTINGS_UPDATED", {"settings": settings})
        return {"visualizer": viz_state, "settings": settings}

    @app.post("/api/admin/rescan", dependencies=[Depends(require_admin)])
    async def admin_rescan() -> dict[str, Any]:
        if scan_lock.locked():
            raise HTTPException(status_code=409, detail="Ein Musik-Scan läuft bereits.")
        async with scan_lock:
            await ws_manager.broadcast("SCAN_STATUS", {"running": True})
            res = await asyncio.to_thread(scan_music_library, config, db)
            last_scan_result.clear()
            last_scan_result.update(res)
            async with queue_lock:
                db.ensure_playback_slots()
                queue_snap = db.get_queue_snapshot()
            stats = db.get_library_stats()
            await ws_manager.broadcast(
                "SCAN_STATUS",
                {"running": False, "result": res, "stats": stats},
            )
            await ws_manager.broadcast("QUEUE_UPDATED", {"queue": queue_snap})
        return {"result": res, "stats": stats, "queue": queue_snap}

    # ------------------------------------------------------------------
    # Admin System-Config & Directory Browser Endpoints
    # ------------------------------------------------------------------
    def _serialize_system_config(request: Request) -> dict[str, Any]:
        return {
            "music_dir": str(config.music_dir),
            "music_dir_exists": config.music_dir.exists() and config.music_dir.is_dir(),
            "public_base_url": config.public_base_url or "",
            "effective_guest_url": get_guest_url(config, request.headers.get("host"), request.url.scheme),
            "db_path": str(config.db_path),
            "covers_dir": str(config.covers_dir),
            "config_path": str(config.config_path),
            "config_writable": is_config_writable(config.config_path),
            "env_overrides": {
                "music_dir": bool(os.getenv("JUKEBOX_MUSIC_DIR")),
                "public_base_url": bool(os.getenv("JUKEBOX_PUBLIC_URL")),
                "admin_pin": bool(os.getenv("JUKEBOX_ADMIN_PIN")),
            },
        }

    @app.get("/api/admin/system-config", dependencies=[Depends(require_admin)])
    async def admin_get_system_config(request: Request) -> dict[str, Any]:
        return {"system_config": _serialize_system_config(request)}

    @app.patch("/api/admin/system-config", dependencies=[Depends(require_admin)])
    async def admin_update_system_config(body: SystemConfigUpdateRequest, request: Request) -> dict[str, Any]:
        persisted_updates: dict[str, Any] = {}
        music_dir_changed = False
        public_url_changed = False
        pin_changed = False

        if body.music_dir is not None:
            raw_dir = body.music_dir.strip()
            if not raw_dir:
                raise HTTPException(status_code=400, detail="Musikordner-Pfad darf nicht leer sein.")
            candidate = Path(raw_dir).expanduser().resolve()
            if not candidate.exists() or not candidate.is_dir():
                raise HTTPException(
                    status_code=400,
                    detail=f"Musikordner existiert nicht oder ist kein Verzeichnis: {candidate}",
                )
            if not os.access(candidate, os.R_OK | os.X_OK):
                raise HTTPException(
                    status_code=400,
                    detail=f"Keine Leseberechtigung für Musikordner: {candidate}",
                )
            if candidate != config.music_dir.resolve():
                if body.rescan_on_change and scan_lock.locked():
                    raise HTTPException(status_code=409, detail="Ein Musik-Scan läuft bereits.")
                config.music_dir = candidate
                music_dir_changed = True
            persisted_updates["music_dir"] = str(candidate)

        if body.public_base_url is not None:
            raw_url = body.public_base_url.strip().rstrip("/")
            if raw_url:
                if not (raw_url.startswith("http://") or raw_url.startswith("https://")):
                    raise HTTPException(
                        status_code=400,
                        detail="Öffentliche Basis-URL muss mit http:// oder https:// beginnen (oder leer für Auto-Erkennung).",
                    )
                new_url: Optional[str] = raw_url
            else:
                new_url = None
            if new_url != config.public_base_url:
                config.public_base_url = new_url
                qr_cache.clear()
                public_url_changed = True
            persisted_updates["public_base_url"] = new_url

        if body.admin_pin is not None and body.admin_pin.strip() != "":
            new_pin = body.admin_pin.strip()
            if len(new_pin) < 4:
                raise HTTPException(status_code=400, detail="Die Admin-PIN muss mindestens 4 Zeichen lang sein.")
            config.admin_pin = new_pin
            admin_auth.set_pin(new_pin)
            persisted_updates["admin_pin"] = new_pin
            pin_changed = True

        saved_to_file = False
        if persisted_updates:
            db.update_system_config(persisted_updates)
            saved_to_file = save_config_file(config.config_path, persisted_updates)

        if public_url_changed:
            effective_url = get_guest_url(config, request.headers.get("host"), request.url.scheme)
            await ws_manager.broadcast(
                "SETTINGS_UPDATED",
                {"settings": db.get_settings(), "guest_url": effective_url},
            )

        rescan_result: Optional[dict[str, Any]] = None
        stats: Optional[dict[str, Any]] = None
        queue_snap: Optional[dict[str, Any]] = None
        if music_dir_changed and body.rescan_on_change:
            async with scan_lock:
                await ws_manager.broadcast("SCAN_STATUS", {"running": True})
                rescan_result = await asyncio.to_thread(scan_music_library, config, db)
                last_scan_result.clear()
                last_scan_result.update(rescan_result)
                async with queue_lock:
                    db.ensure_playback_slots()
                    queue_snap = db.get_queue_snapshot()
                stats = db.get_library_stats()
                await ws_manager.broadcast(
                    "SCAN_STATUS",
                    {"running": False, "result": rescan_result, "stats": stats},
                )
                await ws_manager.broadcast("QUEUE_UPDATED", {"queue": queue_snap})

        return {
            "system_config": _serialize_system_config(request),
            "saved_to_file": saved_to_file,
            "music_dir_changed": music_dir_changed,
            "public_url_changed": public_url_changed,
            "pin_changed": pin_changed,
            "rescan_result": rescan_result,
            "stats": stats,
            "queue": queue_snap,
        }

    @app.get("/api/admin/browse-dirs", dependencies=[Depends(require_admin)])
    async def admin_browse_dirs(path: Optional[str] = Query(default=None)) -> dict[str, Any]:
        if path and path.strip():
            target = Path(path.strip()).expanduser().resolve()
        elif config.music_dir.exists() and config.music_dir.is_dir():
            target = config.music_dir.resolve()
        else:
            target = Path.home().resolve()

        while not (target.exists() and target.is_dir()) and target != target.parent:
            target = target.parent

        if not os.access(target, os.R_OK | os.X_OK):
            raise HTTPException(status_code=403, detail=f"Kein Lesezugriff auf Verzeichnis: {target}")

        dirs: list[dict[str, Any]] = []
        audio_count = 0
        try:
            for entry in sorted(target.iterdir(), key=lambda p: p.name.lower()):
                if entry.name.startswith("."):
                    continue
                try:
                    if entry.is_dir() and os.access(entry, os.R_OK | os.X_OK):
                        dirs.append({"name": entry.name, "path": str(entry)})
                    elif entry.is_file() and entry.suffix.lower() in ALL_AUDIO_EXTENSIONS:
                        audio_count += 1
                except OSError:
                    continue
        except OSError as exc:
            raise HTTPException(status_code=403, detail=f"Verzeichnis konnte nicht gelesen werden: {exc}") from exc

        parent = str(target.parent) if target.parent != target else None
        return {
            "current": str(target),
            "parent": parent,
            "dirs": dirs,
            "audio_files_here": audio_count,
            "has_basis": (target / "_basis").is_dir(),
        }

    # ------------------------------------------------------------------
    # Admin Kiosk Audio-Master Management Endpoints
    # ------------------------------------------------------------------
    @app.get("/api/admin/kiosks", dependencies=[Depends(require_admin)])
    async def admin_list_kiosks() -> dict[str, Any]:
        return {
            "kiosks": ws_manager.list_kiosks(),
            "master_id": ws_manager.kiosk_master_id,
        }

    @app.post("/api/admin/kiosks/{client_id}/master", dependencies=[Depends(require_admin)])
    async def admin_set_kiosk_master(client_id: str) -> dict[str, Any]:
        found, _, _ = await ws_manager.set_kiosk_master(client_id)
        if not found:
            raise HTTPException(
                status_code=404,
                detail=f"Kiosk '{client_id}' ist aktuell nicht verbunden.",
            )
        await ws_manager.broadcast_kiosk_roster()
        return {
            "master_id": ws_manager.kiosk_master_id,
            "kiosks": ws_manager.list_kiosks(),
        }

    # ------------------------------------------------------------------
    # WebSocket Endpoint
    # ------------------------------------------------------------------
    @app.websocket("/ws")
    async def websocket_endpoint(
        ws: WebSocket,
        role: str = Query(default="guest"),
        client_id: Optional[str] = Query(default=None),
    ) -> None:
        normalized_role = role if role in {"kiosk", "guest", "admin"} else "guest"
        client_ip = ws.client.host if ws.client else "unknown"
        user_agent = ws.headers.get("user-agent", "")
        info, is_master, _ = await ws_manager.connect(
            ws,
            normalized_role,
            raw_client_id=client_id,
            ip=client_ip,
            user_agent=user_agent,
        )
        try:
            state = build_state_payload(
                request_host=ws.headers.get("host"),
                scheme="http",
            )
            state["is_kiosk_master"] = is_master if normalized_role == "kiosk" else False
            if normalized_role == "kiosk":
                state["kiosk_id"] = info.client_id
                state["master_kiosk_id"] = ws_manager.kiosk_master_id
            await ws_manager.send_personal(ws, "STATE_SYNC", state)

            if normalized_role == "kiosk":
                await ws_manager.broadcast(
                    "KIOSKS_UPDATED",
                    {"kiosks": ws_manager.list_kiosks(), "master_id": ws_manager.kiosk_master_id},
                    roles={"admin"},
                )

            while True:
                try:
                    raw = await asyncio.wait_for(ws.receive_text(), timeout=WS_HEARTBEAT_TIMEOUT_SEC)
                except asyncio.TimeoutError:
                    logger.info("WebSocket heartbeat timeout for %s (%s)", normalized_role, info.client_id)
                    try:
                        await ws.close(code=1001, reason="Heartbeat timeout")
                    except Exception:
                        pass
                    break
                await ws_manager.touch(ws)
                try:
                    data = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                if isinstance(data, dict) and data.get("type") == "PING":
                    await ws_manager.send_personal(ws, "PONG", {"ok": True})
        except WebSocketDisconnect:
            pass
        finally:
            was_kiosk, promoted = await ws_manager.disconnect(ws)
            if was_kiosk:
                if promoted is not None:
                    await ws_manager.broadcast_kiosk_roster()
                else:
                    await ws_manager.broadcast(
                        "KIOSKS_UPDATED",
                        {"kiosks": ws_manager.list_kiosks(), "master_id": ws_manager.kiosk_master_id},
                        roles={"admin"},
                    )

    return app


app = create_app()

if __name__ == "__main__":
    import uvicorn

    cfg = load_config()
    uvicorn.run("app.main:app", host=cfg.host, port=cfg.port, reload=False, workers=1)
