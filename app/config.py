from __future__ import annotations

import json
import os
import socket
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

PROJECT_ROOT = Path(__file__).resolve().parent.parent


@dataclass
class AppConfig:
    config_path: Path
    music_dir: Path
    db_path: Path
    covers_dir: Path
    themes_dir: Path
    custom_themes_dir: Path
    static_dir: Path
    templates_dir: Path
    admin_pin: str
    crossfade_seconds: int
    cooldown_minutes: int
    max_requests_per_session: int
    kiosk_rate_limit: bool
    active_theme: str
    requests_paused: bool
    public_base_url: Optional[str]
    host: str
    port: int

    def resolve_music_file(self, relative_path: str) -> Path:
        """Resolve a POSIX relative track path safely inside music_dir."""
        candidate = (self.music_dir / Path(*relative_path.split("/"))).resolve()
        music_root = self.music_dir.resolve()
        if music_root not in candidate.parents and candidate != music_root:
            raise ValueError("Path escapes music_dir")
        return candidate


DEFAULT_CONFIG: dict[str, Any] = {
    "music_dir": "./music_test",
    "db_path": "./jukebox.db",
    "covers_dir": "./static/covers",
    "admin_pin": "1234",
    "crossfade_seconds": 6,
    "cooldown_minutes": 90,
    "max_requests_per_session": 3,
    "kiosk_rate_limit": False,
    "active_theme": "default",
    "requests_paused": False,
    "public_base_url": None,
    "host": "0.0.0.0",
    "port": 8000,
}


def _resolve_path(raw: str, base_dir: Path) -> Path:
    p = Path(raw)
    if p.is_absolute():
        return p
    return (base_dir / p).resolve()


def _parse_bool(val: Any, default: bool = False) -> bool:
    if isinstance(val, bool):
        return val
    if isinstance(val, str):
        return val.strip().lower() in {"1", "true", "yes", "on"}
    if isinstance(val, (int, float)):
        return bool(val)
    return default


def save_config_file(config_path: Path, updates: dict[str, Any]) -> bool:
    """
    Persist selected keys back into config.json atomically.
    Returns False (non-fatal) when config.json is mounted read-only (e.g. Docker :ro).
    """
    try:
        data: dict[str, Any] = dict(DEFAULT_CONFIG)
        if config_path.exists():
            with config_path.open("r", encoding="utf-8") as fh:
                loaded = json.load(fh)
                if isinstance(loaded, dict):
                    data.update(loaded)
        data.update(updates)
        tmp_path = config_path.parent / f".tmp_{config_path.name}"
        tmp_path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(tmp_path, config_path)
        return True
    except OSError:
        return False


def is_config_writable(config_path: Path) -> bool:
    """Check whether config.json (or its parent directory) can be written."""
    if config_path.exists():
        return os.access(config_path, os.W_OK) and os.access(config_path.parent, os.W_OK)
    return os.access(config_path.parent, os.W_OK)


def load_config() -> AppConfig:
    """
    Load config.json with optional Docker/environment variable overrides:
      - JUKEBOX_CONFIG: path to config.json
      - JUKEBOX_DATA_DIR: base dir for db_path & covers_dir if not explicitly overridden
      - JUKEBOX_MUSIC_DIR: music directory (read-only mount friendly)
      - JUKEBOX_DB_PATH: explicit SQLite DB file path
      - JUKEBOX_COVERS_DIR: explicit cached covers directory
      - JUKEBOX_ADMIN_PIN: admin PIN override
      - JUKEBOX_PUBLIC_URL: public base URL for QR code (e.g. http://192.168.1.50:8000)
      - JUKEBOX_HOST / JUKEBOX_PORT: bind host & port
    """
    env_config = os.getenv("JUKEBOX_CONFIG")
    config_path = Path(env_config).resolve() if env_config else (PROJECT_ROOT / "config.json")

    raw: dict[str, Any] = dict(DEFAULT_CONFIG)
    if config_path.exists():
        with config_path.open("r", encoding="utf-8") as fh:
            loaded = json.load(fh)
            if isinstance(loaded, dict):
                raw.update(loaded)

    base_dir = config_path.parent
    data_dir_env = os.getenv("JUKEBOX_DATA_DIR")
    data_dir = Path(data_dir_env).resolve() if data_dir_env else None

    if os.getenv("JUKEBOX_MUSIC_DIR"):
        music_dir = Path(os.environ["JUKEBOX_MUSIC_DIR"]).resolve()
    else:
        music_dir = _resolve_path(str(raw["music_dir"]), base_dir)

    if os.getenv("JUKEBOX_DB_PATH"):
        db_path = Path(os.environ["JUKEBOX_DB_PATH"]).resolve()
    elif data_dir is not None:
        db_path = (data_dir / "jukebox.db").resolve()
    else:
        db_path = _resolve_path(str(raw["db_path"]), base_dir)

    if os.getenv("JUKEBOX_COVERS_DIR"):
        covers_dir = Path(os.environ["JUKEBOX_COVERS_DIR"]).resolve()
    elif data_dir is not None:
        covers_dir = (data_dir / "covers").resolve()
    else:
        covers_dir = _resolve_path(str(raw["covers_dir"]), base_dir)

    db_path.parent.mkdir(parents=True, exist_ok=True)
    covers_dir.mkdir(parents=True, exist_ok=True)

    themes_dir = (PROJECT_ROOT / "themes").resolve()
    if os.getenv("JUKEBOX_CUSTOM_THEMES_DIR"):
        custom_themes_dir = Path(os.environ["JUKEBOX_CUSTOM_THEMES_DIR"]).resolve()
    elif data_dir is not None:
        custom_themes_dir = (data_dir / "themes").resolve()
    else:
        custom_themes_dir = themes_dir
    custom_themes_dir.mkdir(parents=True, exist_ok=True)

    public_base_url = os.getenv("JUKEBOX_PUBLIC_URL") or raw.get("public_base_url")
    if isinstance(public_base_url, str):
        public_base_url = public_base_url.strip().rstrip("/") or None

    return AppConfig(
        config_path=config_path,
        music_dir=music_dir,
        db_path=db_path,
        covers_dir=covers_dir,
        themes_dir=themes_dir,
        custom_themes_dir=custom_themes_dir,
        static_dir=(PROJECT_ROOT / "static").resolve(),
        templates_dir=(PROJECT_ROOT / "templates").resolve(),
        admin_pin=str(os.getenv("JUKEBOX_ADMIN_PIN") or raw["admin_pin"]),
        crossfade_seconds=max(0, min(30, int(raw.get("crossfade_seconds", 6)))),
        cooldown_minutes=max(0, int(raw.get("cooldown_minutes", 90))),
        max_requests_per_session=max(1, int(raw.get("max_requests_per_session", 3))),
        kiosk_rate_limit=_parse_bool(raw.get("kiosk_rate_limit", False)),
        active_theme=str(raw.get("active_theme", "default")),
        requests_paused=_parse_bool(raw.get("requests_paused", False)),
        public_base_url=public_base_url,
        host=str(os.getenv("JUKEBOX_HOST") or raw.get("host", "0.0.0.0")),
        port=int(os.getenv("JUKEBOX_PORT") or raw.get("port", 8000)),
    )


def detect_lan_ip() -> str:
    """Detect primary LAN IPv4 address without sending network traffic."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("10.255.255.255", 1))
        ip = sock.getsockname()[0]
        if ip and not ip.startswith("127."):
            return ip
    except OSError:
        pass
    finally:
        sock.close()

    try:
        hostname_ip = socket.gethostbyname(socket.gethostname())
        if hostname_ip and not hostname_ip.startswith("127."):
            return hostname_ip
    except OSError:
        pass
    return "127.0.0.1"


def get_guest_url(config: AppConfig, request_host: Optional[str] = None, scheme: str = "http") -> str:
    """
    Build the guest QR target URL.
    Priority:
      1. Explicit public_base_url (config.json / JUKEBOX_PUBLIC_URL)
      2. Request Host header if it's not localhost/127.0.0.1
      3. Detected LAN IP + configured port
    """
    if config.public_base_url:
        return f"{config.public_base_url}/guest"

    if request_host:
        host_only = request_host.split(":")[0].strip().lower()
        if host_only not in {"localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"}:
            return f"{scheme}://{request_host}/guest"

    lan_ip = detect_lan_ip()
    default_port = 443 if scheme == "https" else 80
    if config.port == default_port:
        return f"{scheme}://{lan_ip}/guest"
    return f"{scheme}://{lan_ip}:{config.port}/guest"
