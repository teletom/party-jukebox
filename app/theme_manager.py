from __future__ import annotations

import io
import json
import logging
import os
import re
import shutil
from pathlib import Path
from typing import Any, Optional

from PIL import Image, ImageOps

logger = logging.getLogger("jukebox.themes")

BUILTIN_THEME_IDS: set[str] = {"default", "weihnachten", "karibik", "geburtstag", "apres-ski"}

FONT_STACKS: dict[str, str] = {
    "sans": 'system-ui, -apple-system, "Segoe UI", Roboto, "DejaVu Sans", sans-serif',
    "serif": 'Georgia, "Liberation Serif", "DejaVu Serif", system-ui, serif',
    "display": '"Trebuchet MS", "DejaVu Sans", system-ui, sans-serif',
}

DEFAULT_THEME_CONFIG: dict[str, Any] = {
    "id": "default",
    "name": "Party Neon",
    "party_title": "PARTY JUKEBOX",
    "subtitle": "Wünsch dir deinen nächsten Hit!",
    "enqueue_label": "+ Einreihen",
    "upvote_label": "+1",
    "effect": "sparkles",
    "font_style": "sans",
    "bg_mode": "gradient",
    "bg_primary": "#0b1020",
    "bg_secondary": "#121a30",
    "accent_color": "#6366f1",
    "accent_secondary": "#ec4899",
    "text_primary": "#f8fafc",
    "text_secondary": "#cbd5e1",
    "gradient_angle": 145,
    "bg_overlay_opacity": 0.58,
    "border_radius": 16,
    "logo_file": None,
    "bg_image_file": None,
}

_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_SLUG_RE = re.compile(r"[^a-z0-9_-]+")


def sanitize_slug(raw: str) -> str:
    s = raw.strip().lower()
    replacements = {"ä": "ae", "ö": "oe", "ü": "ue", "ß": "ss"}
    for k, v in replacements.items():
        s = s.replace(k, v)
    s = _SLUG_RE.sub("-", s).strip("-_")
    return s[:40] or "custom-theme"


def _clean_hex(val: Any, fallback: str) -> str:
    if isinstance(val, str) and _HEX_COLOR_RE.match(val.strip()):
        return val.strip().lower()
    return fallback


def _hex_to_rgb(hex_color: str) -> tuple[int, int, int]:
    h = hex_color.lstrip("#")
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)


def _rgba(hex_color: str, alpha: float) -> str:
    r, g, b = _hex_to_rgb(hex_color)
    return f"rgba({r}, {g}, {b}, {alpha:.2f})"


def _mix_hex(c1: str, c2: str, t: float) -> str:
    r1, g1, b1 = _hex_to_rgb(c1)
    r2, g2, b2 = _hex_to_rgb(c2)
    r = int(r1 + (r2 - r1) * t)
    g = int(g1 + (g2 - g1) * t)
    b = int(b1 + (b2 - b1) * t)
    return f"#{r:02x}{g:02x}{b:02x}"


def generate_theme_css(cfg: dict[str, Any]) -> str:
    """Compile structured theme configuration into clean offline CSS Custom Properties."""
    theme_id = cfg["id"]
    bg_primary = _clean_hex(cfg.get("bg_primary"), "#0b1020")
    bg_secondary = _clean_hex(cfg.get("bg_secondary"), "#121a30")
    accent1 = _clean_hex(cfg.get("accent_color"), "#6366f1")
    accent2 = _clean_hex(cfg.get("accent_secondary"), "#ec4899")
    text1 = _clean_hex(cfg.get("text_primary"), "#f8fafc")
    text2 = _clean_hex(cfg.get("text_secondary"), "#cbd5e1")
    angle = max(0, min(360, int(cfg.get("gradient_angle", 145))))
    radius = max(4, min(32, int(cfg.get("border_radius", 16))))
    overlay = max(0.0, min(0.92, float(cfg.get("bg_overlay_opacity", 0.58))))
    font_family = FONT_STACKS.get(str(cfg.get("font_style", "sans")), FONT_STACKS["sans"])

    bg_mode = str(cfg.get("bg_mode", "gradient"))
    bg_image_file = cfg.get("bg_image_file")

    card_base = _mix_hex(bg_primary, bg_secondary, 0.45)
    elev_base = _mix_hex(bg_secondary, "#ffffff", 0.08)

    if bg_mode == "image" and bg_image_file:
        bg_value = (
            f"linear-gradient(rgba(0, 0, 0, {overlay:.2f}), rgba(0, 0, 0, {min(0.95, overlay + 0.12):.2f})), "
            f'url("/themes/{theme_id}/{bg_image_file}")'
        )
        bg_size_rule = "body {\n  background-size: cover;\n  background-position: center;\n}\n"
    elif bg_mode == "solid":
        bg_value = f"linear-gradient(180deg, {bg_primary} 0%, {bg_primary} 100%)"
        bg_size_rule = ""
    else:
        bg_value = (
            f"radial-gradient(circle at 16% 14%, {_rgba(accent1, 0.30)}, transparent 46%), "
            f"radial-gradient(circle at 84% 82%, {_rgba(accent2, 0.24)}, transparent 50%), "
            f"linear-gradient({angle}deg, {bg_primary} 0%, {bg_secondary} 100%)"
        )
        bg_size_rule = ""

    return (
        ":root {\n"
        f"  --bg-primary: {bg_primary};\n"
        f"  --bg-secondary: {bg_secondary};\n"
        f"  --bg-card: {_rgba(card_base, 0.88)};\n"
        f"  --bg-elevated: {_rgba(elev_base, 0.92)};\n"
        f"  --bg-gradient: {bg_value};\n"
        f"  --border-color: {_rgba(text2, 0.22)};\n"
        f"  --accent-color: {accent1};\n"
        f"  --accent-secondary: {accent2};\n"
        f"  --accent-glow: {_rgba(accent1, 0.45)};\n"
        f"  --text-primary: {text1};\n"
        f"  --text-secondary: {text2};\n"
        f"  --text-muted: {_rgba(text2, 0.72)};\n"
        "  --success-color: #22c55e;\n"
        "  --warning-color: #f59e0b;\n"
        "  --danger-color: #ef4444;\n"
        f"  --border-radius: {radius}px;\n"
        f"  --font-family: {font_family};\n"
        f"  --particle-color: {_rgba(accent2, 0.65)};\n"
        "}\n"
        f"{bg_size_rule}"
    )


def resolve_theme_file(
    themes_dir: Path, custom_themes_dir: Path, theme_id: str, filename: str
) -> Optional[Path]:
    safe_id = Path(theme_id).name
    safe_name = Path(filename).name
    if not safe_id or not safe_name or safe_id.startswith(".") or safe_name.startswith("."):
        return None
    for base in (custom_themes_dir, themes_dir):
        candidate = (base / safe_id / safe_name).resolve()
        if base.resolve() in candidate.parents and candidate.is_file():
            return candidate
    return None


def _detect_asset(
    themes_dir: Path, custom_themes_dir: Path, theme_id: str, explicit_name: Optional[str], prefix: str
) -> Optional[str]:
    if explicit_name and resolve_theme_file(themes_dir, custom_themes_dir, theme_id, explicit_name):
        return explicit_name
    for ext in (".png", ".webp", ".svg", ".jpg", ".jpeg"):
        fname = f"{prefix}{ext}"
        if resolve_theme_file(themes_dir, custom_themes_dir, theme_id, fname):
            return fname
    return None


def load_theme_config(themes_dir: Path, custom_themes_dir: Path, theme_id: str) -> dict[str, Any]:
    safe_id = Path(theme_id).name
    cfg = dict(DEFAULT_THEME_CONFIG)
    cfg["id"] = safe_id
    cfg["name"] = safe_id.replace("-", " ").title()

    # Load built-in first, then overlay custom if separate dir
    read_order = [themes_dir] if themes_dir == custom_themes_dir else [themes_dir, custom_themes_dir]
    for base in read_order:
        cfg_file = base / safe_id / "config.json"
        if cfg_file.is_file():
            try:
                loaded = json.loads(cfg_file.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    cfg.update(loaded)
                    cfg["id"] = safe_id
            except Exception as exc:
                logger.warning("Failed to parse theme config %s: %s", cfg_file, exc)

    logo_file = _detect_asset(themes_dir, custom_themes_dir, safe_id, cfg.get("logo_file"), "logo")
    bg_file = _detect_asset(themes_dir, custom_themes_dir, safe_id, cfg.get("bg_image_file"), "bg")

    cfg["logo_file"] = logo_file
    cfg["bg_image_file"] = bg_file
    cfg["logo_url"] = f"/themes/{safe_id}/{logo_file}" if logo_file else None
    cfg["bg_image_url"] = f"/themes/{safe_id}/{bg_file}" if bg_file else None
    cfg["css_url"] = f"/themes/{safe_id}/theme.css"
    cfg["has_css"] = resolve_theme_file(themes_dir, custom_themes_dir, safe_id, "theme.css") is not None
    cfg["is_builtin"] = safe_id in BUILTIN_THEME_IDS
    return cfg


def list_available_themes(themes_dir: Path, custom_themes_dir: Path) -> list[dict[str, Any]]:
    ids: set[str] = set()
    for base in (themes_dir, custom_themes_dir):
        if base.is_dir():
            for entry in base.iterdir():
                if entry.is_dir() and not entry.name.startswith("."):
                    ids.add(entry.name)
    if not ids:
        ids.add("default")
    # Put default first, then built-ins, then custom themes alphabetically
    ordered = sorted(ids, key=lambda tid: (0 if tid == "default" else (1 if tid in BUILTIN_THEME_IDS else 2), tid))
    return [load_theme_config(themes_dir, custom_themes_dir, tid) for tid in ordered]


def save_theme(
    themes_dir: Path,
    custom_themes_dir: Path,
    payload: dict[str, Any],
) -> dict[str, Any]:
    raw_id = payload.get("id") or payload.get("name") or "custom-theme"
    theme_id = sanitize_slug(str(raw_id))
    target_dir = custom_themes_dir / theme_id
    target_dir.mkdir(parents=True, exist_ok=True)

    # Preserve existing asset references if editing an existing theme
    existing = load_theme_config(themes_dir, custom_themes_dir, theme_id)

    effect = str(payload.get("effect", existing.get("effect", "none")))
    if effect not in {"none", "sparkles", "snow", "confetti", "bubbles"}:
        effect = "none"

    font_style = str(payload.get("font_style", existing.get("font_style", "sans")))
    if font_style not in FONT_STACKS:
        font_style = "sans"

    bg_mode = str(payload.get("bg_mode", existing.get("bg_mode", "gradient")))
    if bg_mode not in {"gradient", "solid", "image"}:
        bg_mode = "gradient"

    cfg: dict[str, Any] = {
        "id": theme_id,
        "name": str(payload.get("name") or existing.get("name") or theme_id).strip()[:48],
        "party_title": str(payload.get("party_title") or "PARTY JUKEBOX").strip()[:60],
        "subtitle": str(payload.get("subtitle") or "").strip()[:100],
        "enqueue_label": str(payload.get("enqueue_label") or "+ Einreihen").strip()[:24],
        "upvote_label": str(payload.get("upvote_label") or "+1").strip()[:12],
        "effect": effect,
        "font_style": font_style,
        "bg_mode": bg_mode,
        "bg_primary": _clean_hex(payload.get("bg_primary"), existing.get("bg_primary", "#0b1020")),
        "bg_secondary": _clean_hex(payload.get("bg_secondary"), existing.get("bg_secondary", "#121a30")),
        "accent_color": _clean_hex(payload.get("accent_color"), existing.get("accent_color", "#6366f1")),
        "accent_secondary": _clean_hex(payload.get("accent_secondary"), existing.get("accent_secondary", "#ec4899")),
        "text_primary": _clean_hex(payload.get("text_primary"), existing.get("text_primary", "#f8fafc")),
        "text_secondary": _clean_hex(payload.get("text_secondary"), existing.get("text_secondary", "#cbd5e1")),
        "gradient_angle": max(0, min(360, int(payload.get("gradient_angle", existing.get("gradient_angle", 145))))),
        "bg_overlay_opacity": round(
            max(0.0, min(0.92, float(payload.get("bg_overlay_opacity", existing.get("bg_overlay_opacity", 0.58))))),
            2,
        ),
        "border_radius": max(4, min(32, int(payload.get("border_radius", existing.get("border_radius", 16))))),
        "logo_file": existing.get("logo_file"),
        "bg_image_file": existing.get("bg_image_file"),
    }

    (target_dir / "config.json").write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    (target_dir / "theme.css").write_text(generate_theme_css(cfg), encoding="utf-8")
    return load_theme_config(themes_dir, custom_themes_dir, theme_id)


def _clear_prefix_files(folder: Path, prefix: str) -> None:
    if not folder.is_dir():
        return
    for ext in (".png", ".webp", ".svg", ".jpg", ".jpeg"):
        p = folder / f"{prefix}{ext}"
        if p.is_file():
            try:
                p.unlink()
            except OSError:
                pass


def save_theme_logo(
    themes_dir: Path,
    custom_themes_dir: Path,
    theme_id: str,
    raw_bytes: bytes,
    filename: str,
) -> dict[str, Any]:
    safe_id = sanitize_slug(theme_id)
    target_dir = custom_themes_dir / safe_id
    target_dir.mkdir(parents=True, exist_ok=True)

    ext = Path(filename or "").suffix.lower()
    _clear_prefix_files(target_dir, "logo")

    if ext == ".svg" or raw_bytes.lstrip().startswith((b"<svg", b"<?xml")):
        # Basic safety strip of <script> tags for uploaded SVGs
        text = raw_bytes.decode("utf-8", errors="ignore")
        text = re.sub(r"<script[\s\S]*?</script>", "", text, flags=re.IGNORECASE)
        if "<svg" not in text.lower():
            raise ValueError("Ungültige SVG-Datei.")
        logo_file = "logo.svg"
        (target_dir / logo_file).write_text(text, encoding="utf-8")
    else:
        try:
            with Image.open(io.BytesIO(raw_bytes)) as img:
                rgba = ImageOps.exif_transpose(img).convert("RGBA")
                rgba.thumbnail((640, 640), Image.Resampling.LANCZOS)
                logo_file = "logo.png"
                tmp = target_dir / ".tmp_logo.png"
                rgba.save(tmp, format="PNG", optimize=True)
                os.replace(tmp, target_dir / logo_file)
        except Exception as exc:
            raise ValueError(f"Bild konnte nicht verarbeitet werden: {exc}") from exc

    cfg = load_theme_config(themes_dir, custom_themes_dir, safe_id)
    cfg["logo_file"] = logo_file
    return save_theme(themes_dir, custom_themes_dir, cfg)


def delete_theme_logo(themes_dir: Path, custom_themes_dir: Path, theme_id: str) -> dict[str, Any]:
    safe_id = sanitize_slug(theme_id)
    target_dir = custom_themes_dir / safe_id
    _clear_prefix_files(target_dir, "logo")
    cfg = load_theme_config(themes_dir, custom_themes_dir, safe_id)
    cfg["logo_file"] = None
    return save_theme(themes_dir, custom_themes_dir, cfg)


def save_theme_background(
    themes_dir: Path,
    custom_themes_dir: Path,
    theme_id: str,
    raw_bytes: bytes,
) -> dict[str, Any]:
    safe_id = sanitize_slug(theme_id)
    target_dir = custom_themes_dir / safe_id
    target_dir.mkdir(parents=True, exist_ok=True)
    _clear_prefix_files(target_dir, "bg")

    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            rgb = ImageOps.exif_transpose(img).convert("RGB")
            rgb.thumbnail((1920, 1080), Image.Resampling.LANCZOS)
            bg_file = "bg.jpg"
            tmp = target_dir / ".tmp_bg.jpg"
            rgb.save(tmp, format="JPEG", quality=85, optimize=True)
            os.replace(tmp, target_dir / bg_file)
    except Exception as exc:
        raise ValueError(f"Hintergrundbild konnte nicht verarbeitet werden: {exc}") from exc

    cfg = load_theme_config(themes_dir, custom_themes_dir, safe_id)
    cfg["bg_image_file"] = bg_file
    cfg["bg_mode"] = "image"
    return save_theme(themes_dir, custom_themes_dir, cfg)


def delete_theme_background(themes_dir: Path, custom_themes_dir: Path, theme_id: str) -> dict[str, Any]:
    safe_id = sanitize_slug(theme_id)
    target_dir = custom_themes_dir / safe_id
    _clear_prefix_files(target_dir, "bg")
    cfg = load_theme_config(themes_dir, custom_themes_dir, safe_id)
    cfg["bg_image_file"] = None
    if cfg.get("bg_mode") == "image":
        cfg["bg_mode"] = "gradient"
    return save_theme(themes_dir, custom_themes_dir, cfg)


def delete_custom_theme(custom_themes_dir: Path, theme_id: str) -> bool:
    safe_id = sanitize_slug(theme_id)
    if safe_id in BUILTIN_THEME_IDS:
        raise ValueError("Standard-Themes können nicht gelöscht werden.")
    target_dir = (custom_themes_dir / safe_id).resolve()
    if custom_themes_dir.resolve() not in target_dir.parents or not target_dir.is_dir():
        return False
    shutil.rmtree(target_dir)
    return True
