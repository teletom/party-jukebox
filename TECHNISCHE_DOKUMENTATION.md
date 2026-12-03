# Technische Dokumentation – Lokale Party-Jukebox

> **Repository:** `party-jukebox`  
> **Architektur:** Single-Process FastAPI-Backend · SQLite (WAL) · WebSockets · Dual-Deck Web Audio API · Offline-First Vanilla JS/CSS  
> **Zielplattform:** Lokaler Party-Server (Linux / Docker) + 50"-Touchscreen-Kiosk (Chromium) + Gäste-Smartphones im LAN

---

## Inhaltsverzeichnis

1. [Systemübersicht & Architekturprinzipien](#1-systemübersicht--architekturprinzipien)
2. [Technologie-Stack & Abhängigkeiten](#2-technologie-stack--abhängigkeiten)
3. [Verzeichnis- & Modulstruktur](#3-verzeichnis---modulstruktur)
4. [Konfiguration & Umgebungsvariablen](#4-konfiguration--umgebungsvariablen)
5. [Datenmodell & Persistenz (SQLite)](#5-datenmodell--persistenz-sqlite)
6. [Queue-, Voting- & Playback-State-Machine](#6-queue--voting---playback-state-machine)
7. [Musik-Scanner & Cover-Pipeline](#7-musik-scanner--cover-pipeline)
8. [Audio-Streaming & On-the-Fly-Transcoding](#8-audio-streaming--on-the-fly-transcoding)
9. [Theme-System & Live Theme-Editor](#9-theme-system--live-theme-editor)
10. [REST-API & WebSocket-Protokoll](#10-rest-api--websocket-protokoll)
11. [Frontend-Architektur, Audio-Engine & Visualizer](#11-frontend-architektur-audio-engine--visualizer)
12. [Sicherheit, Session-Management & Kiosk-Härtung](#12-sicherheit-session-management--kiosk-härtung)
13. [Deployment, Betrieb & bekannte Randbedingungen](#13-deployment-betrieb--bekannte-randbedingungen)

---

## 1. Systemübersicht & Architekturprinzipien

Die **Lokale Party-Jukebox** ist eine vollständig **offline-fähige** Webanwendung für lokale Netzwerke ohne externe CDNs, Cloud-Dienste oder Internetverbindung. Ein einzelner Kiosk-Browser (z. B. ein 50"-Touchscreen-Display unter Ubuntu/Chromium) übernimmt die Audio-Wiedergabe, während beliebig viele Gäste über einen automatisch generierten QR-Code per Smartphone Songs suchen, einreihen und hochvoten können.

### Zentrale Designprinzipien

- **100 % Offline-Fähigkeit:** Keine externen Fonts, Skripte oder Frameworks; alle System-Font-Stacks, SVG-Icons, QR-Codes, Cover-Platzhalter und Themes werden lokal gerendert bzw. ausgeliefert.
- **Single-Master-Audio-Architektur:** Nur ein verbundener Kiosk-Tab (`role=kiosk`) hält die Audio-Master-Rolle; weitere Kiosk-Tabs werden automatisch stummgeschaltet. Jeder Kiosk-Tab erhält eine eindeutige, im Header angezeigte Kennung (`K-XXXX` via `sessionStorage`), ersetzt beim Reload automatisch seine eigene alte Verbindung und kann im Admin-Panel jederzeit gezielt als Audio-Master bestimmt werden. Bei Verbindungsabbruch oder 70 s Heartbeat-Timeout erfolgt ein automatisches Failover (`KIOSK_MASTER_CHANGED`). Gäste-Smartphones spielen selbst kein Audio ab.
- **Single-Process-Backend (`--workers 1`):** WebSocket-Hub, Kiosk-Master-Verwaltung, In-Memory-Locks (`queue_lock`, `scan_lock`), Admin-HMAC-Secret und Kiosk-Vote-Debounce leben im Prozessspeicher.
- **Read-Only-Musikbibliothek:** Der Musikordner wird ausschließlich lesend durchsucht; extrahierte Cover-Thumbnails, SQLite-Datenbank und benutzerdefinierte Themes werden getrennt im Datenverzeichnis abgelegt.
- **Zero-Silence-Betrieb:** Ein mehrstufiger `_basis`-Fallback-Mechanismus stellt sicher, dass `playing` (Position 1) und `up_next` (Position 2) jederzeit gefüllt sind, solange mindestens ein Track existiert.

### Systemarchitektur

```mermaid
flowchart TB
    subgraph Clients["Clients im lokalen Netzwerk (LAN / WLAN)"]
        Kiosk["50&quot; Touch-Kiosk (/)<br/>Master-Audio · Dual-Deck · Visualizer"]
        Guest["Gäste-Smartphones (/guest)<br/>QR-Remote · Suche · Voting (kein Audio)"]
        Admin["Admin-Panel (/admin)<br/>PIN-Login · Steuerung · Theme-Editor"]
    end

    subgraph Backend["FastAPI Server (uvicorn --workers 1)"]
        API["REST API &amp; Jinja2 Views<br/>app/main.py"]
        WS["WebSocket ConnectionManager<br/>/ws?role=kiosk|guest|admin"]
        DBMgr["Database Manager<br/>app/database.py"]
        Scanner["Inkrementeller Musik-Scanner<br/>app/scanner.py"]
        Stream["Audio-Streamer &amp; FFmpeg<br/>app/audio_stream.py"]
        Themes["Theme-Manager &amp; CSS-Compiler<br/>app/theme_manager.py"]
    end

    subgraph Storage["Persistenz &amp; Dateisystem"]
        SQLite[("SQLite DB (WAL)<br/>jukebox.db")]
        Music[("Musikordner (Read-Only)<br/>/music bzw. ./music")]
        Covers[("Cover-Cache<br/>/data/covers")]
        ThemeDir[("Built-in &amp; Custom Themes<br/>themes/ &amp; /data/themes")]
    end

    Kiosk <-->|"HTTP + WebSocket"| API
    Kiosk <-->|"Live-Events"| WS
    Kiosk <-->|"HTTP Range / MP3-Stream"| Stream
    Guest <-->|"HTTP + WebSocket"| API
    Guest <-->|"Live-Events"| WS
    Admin <-->|"HTTP (HMAC Cookie) + WS"| API
    Admin <-->|"Live-Events"| WS

    API --> DBMgr
    API --> WS
    API --> Scanner
    API --> Themes
    DBMgr <--> SQLite
    Scanner -->|"Read-Only"| Music
    Scanner -->|"300x300 JPEG / SVG"| Covers
    Scanner --> DBMgr
    Stream -->|"aiofiles / ffmpeg"| Music
    Themes <--> ThemeDir
```

---

## 2. Technologie-Stack & Abhängigkeiten

| Bereich | Technologie / Paket | Version (`requirements.txt` / Container) | Zweck |
| :--- | :--- | :--- | :--- |
| **Laufzeitumgebung** | Python (`python:3.14-slim`) | 3.14 (Docker) | Backend-Laufzeit |
| **Web-Framework** | `fastapi` / `starlette` / `pydantic` | `0.165.0` / `1.10.0` / `2.14.4` | REST-API, Validation, Lifespan, WebSockets |
| **ASGI-Server** | `uvicorn` + `uvloop` + `httptools` + `websockets` | `0.54.0` / `0.23.0` / `0.9.0` / `17.4` | Hochperformanter Async-Server (`--workers 1`) |
| **Templates & I/O** | `Jinja2`, `aiofiles`, `python-multipart` | `3.1.6` / `25.1.0` / `0.0.34` | HTML-Rendering, Async-File-Streaming, Uploads |
| **Datenbank** | `sqlite3` (Python Stdlib) | WAL-Modus | Tracks, Queue, Votes, persistente Settings |
| **Audio-Metadaten** | `mutagen` | `1.48.1` | Tag-, Cover- & ReplayGain-Extraktion |
| **Transcoding / Probe** | `ffmpeg` / `ffprobe` (System-Paket im Container) | Debian `apt` | On-the-Fly-MP3-Transcoding & Dauer-Fallback |
| **Bildverarbeitung** | `pillow` | `13.0.0` | Cover-Thumbnails (300×300), Logo-/BG-Resize |
| **QR-Code** | `qrcode` | `8.2` | In-Memory-PNG-Generierung (`/api/qr.png`) |
| **Frontend** | Vanilla ES6+, Web Audio API, Canvas 2D, CSS Variables | Zero-Dependency | Touch-Kiosk, Gäste-Remote, Admin, Visualizer |

---

## 3. Verzeichnis- & Modulstruktur

```text
party-jukebox/
├── app/
│   ├── __init__.py            # Paket-Initialisierung
│   ├── main.py                # FastAPI-App-Factory, REST-Endpunkte, WebSocket-Hub, Kiosk-Master & System-Config
│   ├── config.py              # Konfigurationsloader (config.json + ENV), atomares Speichern, LAN-IP/QR-URL
│   ├── database.py            # SQLite-Schema (inkl. system_config), Queue-/Voting-Logik, Fallback-Auswahl
│   ├── scanner.py             # Inkrementeller Musik-Scanner, Mutagen/ffprobe, Cover-Cache & SVG-Placeholder
│   ├── audio_stream.py        # HTTP-Range-Streaming (206) & On-the-Fly-FFmpeg-MP3-Transcoding
│   └── theme_manager.py       # Theme-Verwaltung, CSS-Generator, Logo-/Hintergrund-Uploads
├── templates/
│   ├── kiosk.html             # 50"-Touch-Kiosk-Ansicht (60/40 Split, Kiosk-Kennung, Modals, Visualizer-Overlay)
│   ├── guest.html             # Mobile-First Gäste-Smartphone-Remote
│   └── admin.html             # PIN-geschütztes Admin-Dashboard (Kiosk-Master, Theme-Editor, System-Config)
├── static/
│   ├── css/
│   │   └── base.css           # Basis-Stylesheet, Responsive-Layouts, Partikel, Visualizer-Rotation, Ordner-Browser
│   └── js/
│       ├── common.js          # Utilities, Toast-System, Theme-Hot-Swap, Auto-Reconnect WebSocket (inkl. client_id)
│       ├── audio-engine.js    # Dual-Deck Web-Audio-Engine (Crossfade, ReplayGain, Compressor, Analyser)
│       ├── visualizer.js      # Full-Screen Audio-Visualizer (4 Modi, Landscape/Portrait, Logo-Motion)
│       ├── kiosk.js           # Kiosk-Controller (Kiosk-ID K-XXXX, QWERTZ-Tastatur, 5s-Long-Press, Master-Sync)
│       ├── guest.js           # Gäste-Controller (Suche, Kontingent, lokale Fortschritts-Interpolation)
│       └── admin.js           # Admin-Controller (PIN-Pad, Kiosk-Roster, Theme-Editor, System-Config & Ordner-Browser)
├── themes/
│   ├── default/               # Built-in: Party Neon (sparkles)
│   ├── apres-ski/             # Built-in: Après-Ski (snow)
│   ├── geburtstag/            # Built-in: Geburtstag (confetti)
│   ├── karibik/               # Built-in: Karibik (bubbles)
│   ├── weihnachten/           # Built-in: Weihnachten (snow)
│   └── <custom-theme>/        # Lokale Custom-Themes (über .gitignore aus Git ausgeschlossen)
├── jukebox                    # Ausführbares Terminal-CLI (start | stop | restart | status | logs)
├── config.json                # Standard-Konfiguration (Standard music_dir: ./music)
├── requirements.txt           # Gepinnte Python-Abhängigkeiten
├── Dockerfile                 # Container-Image (python:3.14-slim + ffmpeg, Non-Root User jukebox)
├── docker-compose.yml         # Produktions-/Host-Network-Setup (Read-Only /music, persistentes /data)
├── .dockerignore              # Ausschluss von .git, .venv, DB, Testmusik & Cover-Cache
├── README.md                  # Kurzanleitung für Betrieb, CLI, Docker & Chromium-Kiosk
└── TECHNISCHE_DOKUMENTATION.md # Vollständige technische System- & API-Dokumentation
```

---

## 4. Konfiguration & Umgebungsvariablen

Die Konfiguration wird in [`app/config.py`](app/config.py) geladen. Ausgangspunkt sind interne `DEFAULT_CONFIG`-Werte, die zuerst von `config.json` (bzw. dem Pfad aus `JUKEBOX_CONFIG`) und anschließend von Umgebungsvariablen überschrieben werden.

### Konfigurationsparameter

| `config.json`-Schlüssel | Default | Umgebungsvariable (Override) | Bedeutung |
| :--- | :--- | :--- | :--- |
| *(Dateipfad)* | `./config.json` | `JUKEBOX_CONFIG` | Pfad zur Konfigurationsdatei |
| *(Datenverzeichnis)* | – | `JUKEBOX_DATA_DIR` | Basisordner für DB (`jukebox.db`), Cover (`covers/`) und Custom-Themes (`themes/`) |
| `music_dir` | `./music_test` *(in `config.json`: `./music`)* | `JUKEBOX_MUSIC_DIR` | Pfad zur Musikbibliothek (Read-Only-Mount-kompatibel, live änderbar im Admin-Panel) |
| `db_path` | `./jukebox.db` | `JUKEBOX_DB_PATH` | Expliziter Pfad zur SQLite-Datenbankdatei |
| `covers_dir` | `./static/covers` | `JUKEBOX_COVERS_DIR` | Zielverzeichnis für gecachte Cover-Thumbnails & SVGs |
| *(Custom-Themes)* | `./themes` bzw. `$JUKEBOX_DATA_DIR/themes` | `JUKEBOX_CUSTOM_THEMES_DIR` | Speicherort für im Admin-Editor erstellte/bearbeitete Themes |
| `admin_pin` | `"1234"` | `JUKEBOX_ADMIN_PIN` | PIN für den Admin-Zugang |
| `crossfade_seconds` | `6` *(0–30)* | – *(Laufzeit-Setting in DB)* | Initiale Crossfade-Dauer in Sekunden |
| `cooldown_minutes` | `90` *(≥ 0)* | – *(Laufzeit-Setting in DB)* | Initiale Wiedergabe-Sperrzeit pro Song in Minuten |
| `max_requests_per_session` | `3` *(≥ 1)* | – *(Laufzeit-Setting in DB)* | Max. gleichzeitige aktive Wünsche pro Gast-Session |
| `kiosk_rate_limit` | `false` | – *(Laufzeit-Setting in DB)* | Ob das Session-Rate-Limit auch am 50"-Kiosk greift |
| `active_theme` | `"default"` | – *(Laufzeit-Setting in DB)* | Initial aktives Theme |
| `requests_paused` | `false` | – *(Laufzeit-Setting in DB)* | Initialer Zustand der Wunsch-Pause |
| `public_base_url` | `null` | `JUKEBOX_PUBLIC_URL` | Feste Basis-URL für den Gäste-QR-Code (z. B. `http://192.168.1.50:8000`) |
| `host` | `"0.0.0.0"` | `JUKEBOX_HOST` | Bind-Adresse des Servers |
| `port` | `8000` | `JUKEBOX_PORT` | Bind-Port des Servers |

> **Hinweis zur Laufzeit-Persistenz & Priorität:**  
> 1. **Öffentliche Laufzeit-Settings** (`active_theme`, `cooldown_minutes`, `crossfade_seconds`, `max_requests_per_session`, `kiosk_rate_limit`, `requests_paused`) werden beim ersten Start mittels `INSERT OR IGNORE` in die SQLite-Tabelle `settings` übernommen. Spätere Änderungen über das Admin-Panel überschreiben die DB-Werte dauerhaft.  
> 2. **Admin-System-Konfiguration** (`music_dir`, `public_base_url`, `admin_pin`): Änderungen über `/admin` → *System-Konfiguration* (`PATCH /api/admin/system-config`) werden sofort im Speicher aktiv, in der isolierten SQLite-Tabelle `system_config` gespeichert und – sofern beschreibbar – atomar in `config.json` zurückgeschrieben. Beim Neustart gilt die Priorität: `JUKEBOX_*`-Umgebungsvariable → SQLite `system_config` → `config.json` → `DEFAULT_CONFIG`.

### Automatische Gäste-URL-Ermittlung (`get_guest_url`)

Für den QR-Code auf dem Kiosk wird die Ziel-URL (`/guest`) nach folgender Priorität bestimmt:
1. Explizite `public_base_url` (`JUKEBOX_PUBLIC_URL` oder `config.json`).
2. `Host`-Header des eingehenden HTTP/WebSocket-Requests, sofern es sich **nicht** um Loopback/Wildcard (`localhost`, `127.0.0.1`, `0.0.0.0`, `::1`) handelt.
3. Automatisch erkannte LAN-IPv4-Adresse über `detect_lan_ip()` (UDP-`connect("10.255.255.255", 1)` ohne gesendeten Netzwerkverkehr, Fallback auf `gethostbyname()` bzw. `127.0.0.1`) kombiniert mit dem konfigurierten Port.

---

## 5. Datenmodell & Persistenz (SQLite)

Die Datenhaltung erfolgt in [`app/database.py`](app/database.py) über kurzlebige, transaktionale SQLite-Verbindungen (`timeout=10.0`) mit aktivierten Pragmas:
- `PRAGMA journal_mode=WAL;` (parallele Lesezugriffe während Schreibvorgängen)
- `PRAGMA synchronous=NORMAL;`
- `PRAGMA busy_timeout=5000;`
- `PRAGMA foreign_keys=ON;`

### Entity-Relationship-Diagramm

```mermaid
erDiagram
    tracks ||--o{ queue : "referenced by"
    queue ||--o{ queue_votes : "receives"

    tracks {
        INTEGER id PK
        TEXT file_path UK "Relativer POSIX-Pfad in music_dir"
        TEXT title
        TEXT artist
        TEXT album
        TEXT category "Top-Level-Ordner, _basis oder Sonstige"
        INTEGER is_basis "0 oder 1"
        REAL duration_sec
        TEXT file_format "z. B. mp3, flac, wma"
        INTEGER needs_transcode "0 oder 1"
        TEXT cover_file "Dateiname in covers_dir"
        REAL replaygain_db "Optional (-24 bis +24 dB)"
        REAL file_mtime
        INTEGER file_size
        INTEGER is_available "Soft-Delete Flag (0/1)"
        REAL last_played_at
        INTEGER play_count
        REAL created_at
        REAL updated_at
    }

    queue {
        INTEGER id PK
        INTEGER track_id FK
        TEXT status "playing | up_next | queued | played | skipped | removed"
        INTEGER upvotes
        INTEGER is_fallback "0=Wunsch, 1=Auto-Mix"
        TEXT requested_by_session
        TEXT source "guest | kiosk | fallback"
        REAL created_at
        REAL started_at
        REAL finished_at
    }

    queue_votes {
        INTEGER queue_id PK, FK "ON DELETE CASCADE"
        TEXT session_id PK
        REAL created_at
    }

    settings {
        TEXT key PK
        TEXT value "JSON-serialisierter Wert"
        REAL updated_at
    }

    system_config {
        TEXT key PK
        TEXT value "Admin-only Overrides (music_dir, public_base_url, admin_pin)"
        REAL updated_at
    }
```

### Indizes

- `idx_tracks_avail_cat ON tracks(is_available, category)` – Kategoriefilterung & Statistik
- `idx_tracks_avail_basis ON tracks(is_available, is_basis)` – Schnelle `_basis`-Fallback-Auswahl
- `idx_tracks_search ON tracks(is_available, artist, title)` – Sortierung der Titelliste
- `idx_queue_status_order ON queue(status, upvotes DESC, created_at ASC)` – Sortierung der Warteschlange ab Position 3
- `idx_queue_session ON queue(requested_by_session, status)` – Session-Kontingent-Prüfung

### Persistierte Laufzeit-Settings (`settings`-Tabelle)

Zusätzlich zu den Start-Defaults aus `config.json` persistiert `init_db()` folgende Laufzeitzustände:
- `playback_paused` (`false`), `master_volume` (`1.0`)
- `visualizer_active` (`false`), `visualizer_mode` (`"spectrum-tunnel"`), `visualizer_orientation` (`"landscape"`), `visualizer_logo_motion` (`"bounce"`), `visualizer_show_hud` (`true`)

---

## 6. Queue-, Voting- & Playback-State-Machine

Alle mutierenden Operationen auf der Warteschlange sind im Backend durch ein gemeinsames `asyncio.Lock` (`queue_lock`) und atomare SQLite-Transaktionen geschützt.

### Slot- & Statusmodell

| Position | `status` | Eigenschaften |
| :--- | :--- | :--- |
| **#1** | `playing` | Aktuell laufender Song auf dem aktiven Deck des Master-Kiosks. Gesperrt gegen Voting/Duplikate. |
| **#2** | `up_next` | Fixierter nächster Song, der auf dem Standby-Deck vorgeladen wird (für unterbrechungsfreies Crossfading). Gesperrt gegen Voting. |
| **#3+** | `queued` | Dynamische Warteschlange, sortiert nach `upvotes DESC, created_at ASC, id ASC`. Hochvotebar. |
| *Archiv* | `played` / `skipped` / `removed` | Abgeschlossene, übersprungene (Fehler/Admin-Skip) oder entfernte Einträge. |

### Einreihungs-, Cooldown- & Voting-Regeln (`enqueue_track` & `upvote_queue_item`)

1. **Wunsch-Pause (`requests_paused`):** Blockiert neue Wünsche und Votes für `guest` und `kiosk` (Fehlercode `requests_paused`).
2. **Duplikat-Behandlung:**
   - Ist der Track bereits auf Position 1 (`playing`) oder Position 2 (`up_next`), wird der Request mit `already_playing_or_next` (HTTP 400) abgelehnt.
   - Ist der Track bereits auf Position 3+ (`queued`), wandelt `enqueue_track()` die Aktion transparent in einen **Upvote** (`action: "upvoted"`) in derselben Transaktion um.
3. **Song-Cooldown:** Prüft `now - track.last_played_at < cooldown_minutes * 60`. Bei aktivem Cooldown wird `on_cooldown` inkl. `cooldown_remaining_sec` zurückgegeben.
4. **Rate-Limit:** Für `source == "guest"` immer aktiv (für `source == "kiosk"` nur bei `kiosk_rate_limit == true`). Zählt Einträge der Session mit `status IN ('up_next', 'queued') AND is_fallback = 0`. Bei Erreichen von `max_requests_per_session` folgt `rate_limited`.
5. **Intelligente Fallback-Verdrängung auf Position 2:** Liegt auf Position 2 (`up_next`) aktuell ein automatischer `_basis`-Fallback (`is_fallback = 1`) und befindet sich der laufende Track noch außerhalb des Crossfade-Vorlauffensers (`duration - elapsed > crossfade_seconds + 2.0`), wird der Fallback entfernt (`removed`), der echte Wunsch direkt auf `up_next` platziert und per WebSocket `ADMIN_COMMAND: RELOAD_UP_NEXT` an den Kiosk gemeldet.
6. **Voting-Schutz:**
   - **Gäste (`guest`):** Primärschlüssel `(queue_id, session_id)` in `queue_votes` garantiert maximal 1 Vote pro Gast und Queue-Eintrag (`already_voted`).
   - **50"-Kiosk (`kiosk`):** Da am Kiosk viele verschiedene Gäste tippen, wird kein Session-Limit pro Vote erzwungen, sondern ein 3-Sekunden-Anti-Double-Tap-Debounce pro `queue_id` im Speicher (`_kiosk_vote_timestamps`).

### 4-Stufen-Fallback-Auswahl (`_pick_fallback_track_id`)

Wenn beim Nachfüllen von `playing` oder `up_next` keine regulären Wünsche in `queued` liegen, wählt das Backend automatisch einen Auto-Mix-Track (`is_fallback = 1`, `source = 'fallback'`):

1. **Stufe 1:** Zufälliger verfügbarer `_basis`-Track außerhalb des Cooldowns (ohne aktuell spielenden Track).
2. **Stufe 2:** Verfügbarer `_basis`-Track unabhängig vom Cooldown, priorisiert nach ältestem `last_played_at` (Least Recently Played).
3. **Stufe 3:** Beliebiger verfügbarer Track aus der gesamten Bibliothek außerhalb des Cooldowns.
4. **Stufe 4:** Beliebiger verfügbarer Track (am längsten nicht gespielt; als allerletzter Ausweg sogar Wiederholung des einzigen vorhandenen Tracks).

### Idempotentes Weiterschalten (`advance_track`)

Beim Ende oder Crossfade eines Tracks sendet der Kiosk `POST /api/playback/advance` mit `finished_queue_id`. Stimmt `expected_queue_id` nicht mehr mit dem aktuellen `playing`-Eintrag überein (z. B. durch parallelen Admin-Skip oder Netzwerk-Retry), gibt die Methode `changed = False` zurück und verhindert doppeltes Überspringen.

---

## 7. Musik-Scanner & Cover-Pipeline

Der Scanner in [`app/scanner.py`](app/scanner.py) läuft automatisch beim Serverstart (in `lifespan` via `asyncio.to_thread`) sowie manuell über `POST /api/admin/rescan` (abgesichert durch `scan_lock`, HTTP 409 bei parallelem Aufruf).

### Inkrementelle Synchronisation

- Traversiert `music_dir` deterministisch (`os.walk`, versteckte Dateien/Ordner mit führendem `.` werden ignoriert).
- Speichert **relative POSIX-Pfade** (`file_path`), sodass die SQLite-Datenbank zwischen Host- und Docker-Mounts portabel bleibt.
- **Skip-Heuristik:** Eine Datei wird übersprungen, wenn `is_available == 1`, `abs(file_mtime - stat.st_mtime) < 0.01`, `file_size == stat.st_size` und die referenzierte Cover-Datei noch in `covers_dir` existiert.
- **Soft-Delete:** Nicht mehr vorhandene Dateien erhalten `is_available = 0`; offene Einträge in `queue` (`queued`, `up_next`) werden automatisch auf `removed` gesetzt.

### Ordner-Kategorisierung

- Dateien in Unterordnern (`<Kategorie>/...`): Der Name des ersten Unterordners definiert die `category`.
- Spezialordner `_basis/`: Setzt `is_basis = 1` und `category = "_basis"`. Diese Tracks erscheinen nicht als normale Kategorie-Chips, sondern speisen den automatischen Auto-Mix-Fallback (sind aber über die Suche weiterhin auffindbar, sofern `include_basis=true`).
- Dateien direkt im Root von `music_dir`: Erhalten `category = "Sonstige"`.

### Unterstützte Audioformate

| Kategorie | Dateiendungen | Wiedergabe-Pfad |
| :--- | :--- | :--- |
| **Nativ (Browser-direkt)** | `.mp3`, `.flac`, `.m4a` *(ohne ALAC)*, `.ogg`, `.opus`, `.wav` | Direktes HTTP-Range-Streaming (`206 Partial Content`) |
| **Transcoding-Pflicht** | `.wma`, `.alac`, `.aiff`, `.aif`, `.ape`, `.aac`, `.mka`, `.mpc`, `.wv` sowie **ALAC in `.m4a`** | On-the-Fly-Transcoding via `ffmpeg` nach MP3 (192 kbit/s) |

### Metadaten- & Cover-Extraktion

- **Tags:** Primär via `mutagen.File(..., easy=True)`, sekundär über Raw-Tags (`Title`/`TIT2`/`©nam`, `Author`/`TPE1`/`©ART`, `WM/AlbumTitle`/`TALB`/`©alb`) für Formate wie ASF/WMA.
- **Dateinamen-Fallback:** Entfernt führende Tracknummern (`^\s*\d{1,3}\s*[-._)]\s*`) und parst `Artist - Title`; ansonsten `("Unbekannt", stem)`.
- **Dauer & ReplayGain:** Länge aus `mutagen.info.length` mit `ffprobe`-Fallback (Timeout 5 s). ReplayGain (`REPLAYGAIN_TRACK_GAIN` / `TXXX:...`) wird im Bereich `-24.0` bis `+24.0 dB` ausgelesen.
- **3-stufige Cover-Pipeline:**
  1. **Eingebettetes Cover:** FLAC `pictures`, ID3 `APIC`, MP4 `covr`, Ogg/Opus `metadata_block_picture` (Base64-FLAC-Picture), ASF/WMA `WM/Picture` (UTF-16LE-Header-Parsing).
  2. **Ordnerbild (gecacht pro Ordner):** Bevorzugt Dateinamen `cover`, `folder`, `front`, `album`, `artwork` (`.jpg`, `.jpeg`, `.png`, `.webp`), sonst erstes Bild im Ordner.
  3. **Deterministischer SVG-Platzhalter:** SHA-1-Hash über `artist|title` wählt eines von 10 Farbverlaufs-Paaren und rendert 2 Initialen als `ph_<hash>.svg`.
- **Optimierung & Deduplizierung:** Rasterbilder werden per SHA-1 (16 Hex-Zeichen) dedupliziert, EXIF-korrigiert, per `ImageOps.fit` (LANCZOS) auf **300×300 px JPEG (Qualität 84)** skaliert und atomar via `os.replace()` geschrieben.

---

## 8. Audio-Streaming & On-the-Fly-Transcoding

Implementiert in [`app/audio_stream.py`](app/audio_stream.py) und angebunden über `GET /api/audio/{track_id}?transcode=<optional bool>`.

### Natives Streaming (`stream_native_file`)

- Verwendet `aiofiles` mit `64 KB` Chunk-Größe (`NATIVE_CHUNK_SIZE`).
- Unterstützt vollständige HTTP-Byte-Ranges (`bytes=start-end`, offene Ranges `bytes=start-`, Suffix-Ranges `bytes=-N`).
- Antwortet mit `206 Partial Content`, `Content-Range`, `Accept-Ranges: bytes` und `Cache-Control: private, max-age=3600` (bzw. `416 Range Not Satisfiable` bei ungültigen Bereichen).

### On-the-Fly-FFmpeg-Transcoding (`stream_transcoded_file`)

- Startet pro Stream asynchron `ffmpeg -hide_banner -loglevel error -i <file> -vn -acodec libmp3lame -b:a 192k -f mp3 pipe:1`.
- Liest `32 KB`-Chunks (`TRANSCODE_CHUNK_SIZE`) und prüft kontinuierlich `await request.is_disconnected()`.
- Setzt `Accept-Ranges: none`, `Cache-Control: no-store` und `X-Transcoded: 1`.
- Alle laufenden Subprozesse werden in `_ACTIVE_FFMPEG_PROCS` verfolgt, bei Client-Abbruch im `finally`-Block sauber beendet (`terminate()` mit 2 s Timeout, dann `kill()`) und beim Server-Shutdown über `terminate_all_transcoders()` abgeräumt.

---

## 9. Theme-System & Live Theme-Editor

Implementiert in [`app/theme_manager.py`](app/theme_manager.py) und gesteuert über das Admin-Panel.

### Verzeichnis-Overlay & Built-in-Themes

Es existieren 5 geschützte Standard-Themes (`BUILTIN_THEME_IDS`), die nicht gelöscht, wohl aber im Editor angepasst (überlagert) werden können:

| Theme-ID | Name | Party-Titel | Partikel-Effekt | Schriftstil |
| :--- | :--- | :--- | :--- | :--- |
| `default` | Party Neon | `PARTY JUKEBOX` | `sparkles` | `sans` |
| `apres-ski` | Après-Ski | `APRÈS-SKI HÜTTE` | `snow` | `sans` |
| `geburtstag` | Geburtstag | `BIRTHDAY PARTY` | `confetti` | `display` |
| `karibik` | Karibik | `KARIBIK BEACH` | `bubbles` | `sans` |
| `weihnachten` | Weihnachten | `XMAS JUKEBOX` | `snow` | `serif` |

Darüber hinaus können beliebig viele eigene Themes angelegt werden (lokal in `themes/` bzw. `/data/themes/`, per `.gitignore` vom Git-Upload ausgeschlossen).  
Wenn `JUKEBOX_DATA_DIR` gesetzt ist (Docker), werden neue/bearbeitete Themes persistent nach `/data/themes/<slug>/` geschrieben und überlagern beim Laden die eingebauten Dateien aus `themes/` (`resolve_theme_file` prüft immer `custom_themes_dir` vor `themes_dir`).

### CSS-Kompilierung & Assets

Beim Speichern eines Themes (`save_theme`) werden `config.json` und `theme.css` generiert:
- **CSS Custom Properties:** `--bg-primary`, `--bg-secondary`, `--bg-card`, `--bg-elevated`, `--bg-gradient`, `--border-color`, `--accent-color`, `--accent-secondary`, `--accent-glow`, `--text-primary`, `--text-secondary`, `--text-muted`, `--border-radius`, `--font-family`, `--particle-color`.
- **Hintergrund-Modi (`bg_mode`):** `gradient` (2 Radial-Glows + Linear-Gradient mit `gradient_angle`), `solid`, `image` (dunkles Overlay mit `bg_overlay_opacity` über `/themes/<id>/bg.jpg`).
- **Asset-Uploads (Limit: 10 MB):**
  - **Logo (`/logo`):** SVG (mit `<script>`-Tag-Entfernung) oder Rasterbild (EXIF-korrigiert, RGBA, Thumbnail max. `640×640` als `logo.png`).
  - **Hintergrund (`/background`):** Rasterbild (EXIF-korrigiert, RGB, Thumbnail max. `1920×1080` als `bg.jpg`, Qualität 85), schaltet automatisch `bg_mode = "image"`.
- **Live-Hot-Swap:** Bei Änderungen am aktiven Theme sendet das Backend `THEME_CHANGED` per WebSocket; `JukeboxCommon.applyTheme()` tauscht das `<link id="theme-stylesheet">` inkl. Cache-Busting (`?v=<timestamp>`), Logo, Texte und Partikel ohne Seiten-Reload aus.

---

## 10. REST-API & WebSocket-Protokoll

### HTML-Views & statische Routen

| Methode | Pfad | Beschreibung |
| :--- | :--- | :--- |
| `GET` | `/` | 50"-Touch-Kiosk (`templates/kiosk.html`) |
| `GET` | `/guest` | Gäste-Smartphone-Remote (`templates/guest.html`) |
| `GET` | `/admin` | PIN-geschütztes Admin-Panel (`templates/admin.html`) |
| `GET` | `/favicon.ico` | Inline-SVG-Vinyl-Icon (24h Cache) |
| `GET` | `/themes/{theme_id}/{filename}` | Theme-CSS & -Assets mit Overlay-Auflösung (`Cache-Control: no-cache`) |
| `MOUNT` | `/static`, `/covers` | Statische JS/CSS-Assets sowie gecachte Cover-Thumbnails |

### Öffentliche & Kiosk-API-Endpunkte

| Methode | Pfad | Beschreibung |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Healthcheck (Status, Bibliotheks-Stats, Client-Zähler, letzter Scan) – genutzt im Docker `HEALTHCHECK` |
| `GET` | `/api/state` | Kompletter Initialzustand (Queue, Settings, aktives Theme, Stats, `guest_url`, Session-Kontingent, `server_ts`) |
| `GET` | `/api/qr.png` | In-Memory gecachter QR-Code (PNG) für `guest_url` inkl. Header `X-Guest-URL` |
| `GET` | `/api/themes` | Liste aller verfügbaren Built-in- und Custom-Themes + `active_theme` |
| `GET` | `/api/categories` | Verfügbare Ordner-Kategorien (ohne `_basis`) mit Song-Anzahl |
| `GET` | `/api/tracks` | Paginierte Suche (`q`, `category`, `limit` 1–250, `offset`, `include_basis`) inkl. `ui_state`, Cooldown & `has_voted` |
| `POST` | `/api/queue` | Song einreihen (oder automatisch hochvoten); Body: `{track_id, source}` |
| `POST` | `/api/queue/{queue_id}/upvote` | Song ab Position 3 hochvoten; Body: `{source}` |
| `POST` | `/api/playback/sync-start` | Aktualisiert `started_at` nach Audio-Unlock am Kiosk; Body: `{queue_id}` |
| `POST` | `/api/playback/advance` | Idempotentes Weiterschalten nach Track-Ende/Fehler; Body: `{finished_queue_id, reason}` |
| `GET` | `/api/audio/{track_id}` | Natives HTTP-Range-Audio-Streaming oder FFmpeg-Transcoding (`?transcode=true\|false`) |

### Admin-API-Endpunkte

| Methode | Pfad | Auth | Beschreibung |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/admin/login` | Nein | PIN-Prüfung (Brute-Force-Limit), setzt `jukebox_admin`-Cookie & liefert Token |
| `POST` | `/api/admin/logout` | Nein | Löscht `jukebox_admin`-Cookie |
| `GET` | `/api/admin/session` | Nein | Prüft Gültigkeit der aktuellen Admin-Session (`{authenticated: bool}`) |
| `POST` | `/api/admin/skip` | **Admin** | Überspringt aktuellen Track (`SKIP_TRACK` mit 1,5 s Crossfade) |
| `POST` | `/api/admin/playback/pause` | **Admin** | Pausiert/setzt Wiedergabe fort (`SET_PAUSED`) |
| `POST` | `/api/admin/playback/volume` | **Admin** | Setzt Kiosk-Master-Lautstärke `0.0–1.0` (`SET_VOLUME`) |
| `DELETE` | `/api/admin/queue/{queue_id}` | **Admin** | Entfernt Queue-Eintrag (bzw. überspringt bei `playing` / lädt `up_next` neu) |
| `POST` | `/api/admin/queue/clear` | **Admin** | Leert Warteschlange (`keep_playing: bool`) und füllt Fallback nach |
| `POST` | `/api/admin/cooldowns/reset` | **Admin** | Setzt `last_played_at = NULL` für alle Tracks (Party-Reset) |
| `PATCH` | `/api/admin/settings` | **Admin** | Aktualisiert `active_theme`, `cooldown_minutes`, `crossfade_seconds`, `requests_paused`, `max_requests_per_session`, `kiosk_rate_limit` |
| `POST` | `/api/admin/themes` | **Admin** | Erstellt/aktualisiert ein Theme (`config.json` + `theme.css`), optional sofort aktiv (`activate: true`) |
| `POST` / `DELETE` | `/api/admin/themes/{theme_id}/logo` | **Admin** | Upload/Löschung des Theme-Logos |
| `POST` / `DELETE` | `/api/admin/themes/{theme_id}/background` | **Admin** | Upload/Löschung des Theme-Hintergrundbilds |
| `DELETE` | `/api/admin/themes/{theme_id}` | **Admin** | Löscht ein eigenes Theme (schützt Built-ins; schaltet bei Bedarf zurück auf `default`) |
| `POST` | `/api/admin/visualizer` | **Admin** | Steuert Kiosk-Vollbild-Visualizer (`active`, `mode`, `orientation`, `logo_motion`, `show_hud`) |
| `POST` | `/api/admin/rescan` | **Admin** | Startet inkrementellen Musik-Scan (`SCAN_STATUS`-Broadcasts, 409 bei parallelem Lauf) |
| `GET` | `/api/admin/system-config` | **Admin** | Liefert System-Konfiguration (`music_dir`, `public_base_url`, effektive Gäste-URL, Pfade, Schreibbarkeit, ENV-Overrides) |
| `PATCH` | `/api/admin/system-config` | **Admin** | Ändert `music_dir`, `public_base_url` und/oder `admin_pin` live, persistiert in SQLite `system_config` + `config.json` und startet optional direkt einen Musik-Scan |
| `GET` | `/api/admin/browse-dirs` | **Admin** | Verzeichnis-Browser für die Touch-Ordnerauswahl im Admin-Panel (`?path=...`, liefert Unterordner, Audioanzahl & `_basis`-Status) |
| `GET` | `/api/admin/kiosks` | **Admin** | Listet alle aktuell verbundenen Kiosk-Clients (`client_id`, `ip`, `device`, `is_local`, `connected_at`, `is_master`) |
| `POST` | `/api/admin/kiosks/{client_id}/master` | **Admin** | Überträgt den Audio-Master-Status live an den Kiosk mit der Kennung `client_id` und schaltet alle anderen Kiosks stumm |

### WebSocket-Protokoll (`/ws?role=kiosk|guest|admin&client_id=<optional>`)

Alle Nachrichten folgen dem JSON-Format `{"type": "<EVENT>", "payload": {...}, "server_ts": <unix_float>}`. Clients senden alle 25 Sekunden `{"type": "PING"}` und erhalten `PONG`; serverseitig werden inaktive Verbindungen nach **70 Sekunden ohne Nachricht** (`WS_HEARTBEAT_TIMEOUT_SEC`) sauber geschlossen, um „Geister-Kiosks“ zu vermeiden. Kiosk-Clients übergeben ihre per `sessionStorage` gespeicherte Kennung (`client_id=K-XXXX`), sodass ein Browser-Reload seine eigene Alt-Verbindung atomar ersetzt und den Master-Status behält. Bei Verbindungsabbruch erfolgt clientseitig exponentielles Reconnect-Backoff (1 s → max. 10 s).

| Event-Typ | Empfänger | Auslöser / Inhalt |
| :--- | :--- | :--- |
| `STATE_SYNC` | Persönlich (bei Connect) | Vollständiger Zustand inkl. `is_kiosk_master`, `kiosk_id` & `master_kiosk_id` |
| `KIOSK_MASTER_CHANGED` | Persönlich (Kiosks) | Überträgt oder entzieht die Audio-Master-Rolle (`{is_kiosk_master, master_id}`) bei Failover oder manuellem Admin-Wechsel |
| `KIOSKS_UPDATED` | Broadcast (nur `admin`) | Aktuelle Liste verbundener Kiosks inkl. IP, Gerät/OS, `is_local` und `master_id` |
| `QUEUE_UPDATED` | Broadcast | Aktueller Queue-Snapshot (`playing`, `up_next`, `queued`) |
| `NOW_PLAYING_CHANGED` | Broadcast | Neuer `playing`- und `up_next`-Slot nach Trackwechsel / `sync-start` |
| `THEME_CHANGED` | Broadcast | Vollständige Theme-Konfiguration für Live-CSS-/Logo-Hot-Swap |
| `SETTINGS_UPDATED` | Broadcast | Aktualisierte Laufzeit-Einstellungen (bei QR-URL-Änderung zusätzlich `guest_url` für Live-QR-Refresh am Kiosk) |
| `ADMIN_COMMAND` | Broadcast (primär Kiosk) | `SKIP_TRACK`, `RELOAD_UP_NEXT`, `SET_PAUSED`, `SET_VOLUME`, `SET_VISUALIZER` |
| `SCAN_STATUS` | Broadcast | `running: true/false`, Scan-Ergebnis & neue Kategorien/Stats |

### Ablaufdiagramm: Gastwunsch & Crossfade-Übergang

```mermaid
sequenceDiagram
    participant G as Gast-Smartphone (/guest)
    participant S as FastAPI Backend & SQLite
    participant K as Master-Kiosk (/)

    G->>S: POST /api/queue {track_id, source: "guest"}
    S->>S: Prüfe Pause, Duplikat, Cooldown, Rate-Limit (queue_lock)
    alt Position 2 ist ersetzbarer _basis-Fallback
        S->>S: Ersetze up_next durch Gastwunsch
        S-->>K: WS ADMIN_COMMAND (RELOAD_UP_NEXT)
        K->>K: Preload auf Standby-Deck
    end
    S-->>G: HTTP 200 + session_active_requests
    S-->>K: WS QUEUE_UPDATED
    S-->>G: WS QUEUE_UPDATED

    Note over K: 250ms Monitor-Loop erkennt remaining <= crossfade_seconds
    K->>K: Equal-Power-Crossfade (cos/sin) Deck A -> Deck B
    K->>S: POST /api/playback/advance {finished_queue_id, reason: "played"}
    S->>S: Markiere alt als played, promote up_next -> playing, fülle up_next
    S-->>K: WS NOW_PLAYING_CHANGED & QUEUE_UPDATED
    S-->>G: WS NOW_PLAYING_CHANGED & QUEUE_UPDATED
    K->>K: Nach Crossfade-Ende: Preload neues up_next auf freiem Deck
```

---

## 11. Frontend-Architektur, Audio-Engine & Visualizer

### Dual-Deck Web-Audio-API-Engine ([`static/js/audio-engine.js`](static/js/audio-engine.js))

Die Audio-Engine betreibt zwei persistente `HTMLAudioElement`-Decks (Deck A & Deck B) innerhalb eines gemeinsamen `AudioContext`:

```mermaid
flowchart LR
    DA["Deck A<br/>HTMLAudioElement"] --> SA["MediaElementSourceNode"] --> RGA["ReplayGain<br/>(clamped -6 bis +4 dB)"] --> FGA["FadeGain A<br/>(cos/sin Kurve)"]
    DB["Deck B<br/>HTMLAudioElement"] --> SB["MediaElementSourceNode"] --> RGB["ReplayGain<br/>(clamped -6 bis +4 dB)"] --> FGB["FadeGain B<br/>(cos/sin Kurve)"]

    FGA --> Comp["DynamicsCompressorNode<br/>Threshold -18 dB · Ratio 4.5"]
    FGB --> Comp
    Comp --> Makeup["MakeupGain<br/>1.15x"]
    Makeup --> Master["MasterGain<br/>(Volume / Mute)"]
    Master --> Analyser["AnalyserNode<br/>fftSize 128 · smooth 0.8"]
    Analyser --> Out["AudioContext.destination"]
```

**Technische Highlights:**
- **Equal-Power-Crossfade:** 32-Punkte-Kurve (`Math.cos(x * π/2)` für Fade-Out, `Math.sin(x * π/2)` für Fade-In) über `AudioParam.setValueCurveAtTime()` verhindert Lautstärke-Einbrüche während der Überblendung.
- **Sichere Crossfade-Erkennung für transcoded Streams:** Da `ffmpeg`-MP3-Streams ohne `Content-Length` im Browser häufig `audio.duration = Infinity` melden, nutzt `_getEffectiveDuration()` automatisch die aus SQLite gelieferte `track.duration_sec` als Fallback.
- **Automatische Fehlerbehandlung:** Bei Audio-Dekodier-/Netzwerkfehlern meldet das aktive Deck nach 1,8 s `reason: "error"` an `/api/playback/advance`, sodass defekte Dateien selbstständig übersprungen werden.
- **Autoplay-Policy-Handling:** Wird der `AudioContext` vom Browser blockiert (`suspended`), zeigt der Kiosk das „Audio aktivieren“-Overlay und synchronisiert nach dem Entsperren per `POST /api/playback/sync-start` den exakten Startzeitpunkt für alle Gäste.

### Ansichten im Überblick

1. **50"-Touch-Kiosk (`/` – [`kiosk.html`](templates/kiosk.html), [`kiosk.js`](static/js/kiosk.js)):**
   - **60/40-Split-Screen:** Links Header (inkl. sichtbarer Kiosk-Kennung `K-XXXX • Master/Stumm`), Suche, horizontale Kategorie-Chips, paginierte Song-Liste (`limit=60`) und einblendbare **deutsche QWERTZ-Touch-Tastatur**; rechts Now-Playing-Karte mit Live-QR-Code, Mini-Frequenz-Balken-Visualizer, Fortschrittsbalken und Warteschlange.
   - **Versteckter Admin-Zugang:** 5-Sekunden-Long-Press auf das Logo links oben mit animiertem SVG-Fortschrittsring (ab 500 ms sichtbar) öffnet das Touch-PIN-Modal.
2. **Gäste-Smartphone-Remote (`/guest` – [`guest.html`](templates/guest.html), [`guest.js`](static/js/guest.js)):**
   - Mobile-First-Layout mit 2 Tabs (*Musik suchen* / *Warteschlange*) und Kontingent-Badge (`x / 3 Wünsche`).
   - **Lokale Fortschritts-Interpolation:** Berechnet die Laufzeit lokal alle 500 ms aus `started_at` und `server_ts`-Offset (kein WebSocket-Traffic für Zeitticks).
   - **Sleep-Recovery:** `visibilitychange`-Listener ruft beim Aufwecken des Smartphones sofort `/api/state` ab.
3. **Admin-Panel (`/admin` – [`admin.html`](templates/admin.html), [`admin.js`](static/js/admin.js)):**
   - Touch-PIN-Keypad + Unterstützung physischer Tastaturen.
   - Live-Steuerung für Skip (1,5 s Crossfade), Play/Pause, Master-Lautstärke (80 ms Debounce) + Mute, Wunsch-Pause, **Verbundene Kiosks & Audio-Master-Umschaltung** (mit Kiosk-Kennung `K-XXXX`, IP & Gerät), Queue-Moderation, Party-Reset (Queue leeren / Cooldowns zurücksetzen), Bibliotheks-Rescan, Live-Theme-Switcher, Visualizer-Remote, den **Theme-Editor mit Echtzeit-Vorschau** sowie die **System-Konfiguration** (Musikordner inkl. interaktivem Ordner-Browser, QR-Basis-URL mit Live-Update am Kiosk, Admin-PIN-Änderung).

### Full-Screen Audio-Visualizer ([`static/js/visualizer.js`](static/js/visualizer.js))

- **4 audio-reaktive Canvas-2D-Modi:** `spectrum-tunnel` (Sternenfeld + konzentrische Ringe + Beat-Schockwellen), `radial-bars` (64 rotierende 360°-EQ-Balken), `aurora-waves` (4 Time-Domain-Wellen + Boden-EQ), `kaleidoscope` (12 Club-Laser + 5 gegenläufige Hexagone).
- **Beat-Detektion:** Analysiert Bass-, Mitten- und Höhenbänder aus dem `AnalyserNode`; bei Bass-Sprüngen (`delta > 0.11 && rawBass > 0.32`) werden Schockwellen und Funkenpartikel ausgelöst. Im Pause-/Idle-Zustand läuft eine sanfte Ambient-Animation.
- **Landscape- & Portrait-Unterstützung:** Über CSS-Stage-Rotation (`0°`, `90°`, `-90°` mit getauschten `100vh`/`100vw`-Dimensionen) direkt für hochkant oder quer montierte Fernseher nutzbar. Umschaltbar sowohl dauerhaft im Admin-Panel (`/admin` → *Full-Screen Visualisierung → Ausrichtung*) als auch direkt im geöffneten Kiosk-Visualizer über die obere Steuerleiste (*Querformat / Hochformat 90° / Hochformat -90°*).
- **Bewegtes Party-Logo:** Rendert das hochgeladene Theme-Logo (oder ein Fallback-Vinyl-Emblem + Party-Titel) in den Modi `bounce` (DVD-Bounce mit Rand-Flash), `orbit` (Lissajous-Bahn) oder `center-pulse`.
- **Overlay-HUD & Auto-Hide:** Blendet eine kompakte Now-Playing-Leiste inkl. QR-Code ein; Steuerungsbuttons blenden nach 4,2 s Inaktivität automatisch aus.

---

## 12. Sicherheit, Session-Management & Kiosk-Härtung

| Schutzbereich | Implementierung |
| :--- | :--- |
| **Admin-Authentifizierung** | `AdminAuth` in [`app/main.py`](app/main.py): Zeitkonstanter PIN-Vergleich (`hmac.compare_digest`), Brute-Force-Drosselung (**max. 5 Fehlversuche pro IP innerhalb 60 s** → HTTP `429`), HMAC-SHA256-signiertes Cookie `jukebox_admin` (`httponly=True`, `samesite="lax"`, TTL **12 Stunden**) oder Header `x-admin-token`. |
| **Gäste-Sessions** | Zufälliges `jukebox_session`-Cookie (`secrets.token_urlsafe(16)`, `httponly=True`, `samesite="lax"`, 7 Tage) oder Header `x-session-id` zur Durchsetzung von Rate-Limit & Einmal-Voting. |
| **Path-Traversal-Schutz** | `AppConfig.resolve_music_file()` prüft, dass aufgelöste Audio-Pfade strikt innerhalb von `music_dir` liegen (sonst HTTP `403`). `resolve_theme_file()` bereinigt `theme_id` und `filename` über `Path(...).name` und prüft Elternverzeichnisse. |
| **Upload-Sicherheit** | Maximale Upload-Größe `10 MB`; Rasterbilder werden vollständig über Pillow neu kodiert (entfernt EXIF/Fremddaten); hochgeladene SVGs werden von `<script>`-Blöcken bereinigt und auf `<svg` validiert. |
| **XSS-Prävention** | Konsequentes Escaping aller dynamischen Metadaten über `JukeboxCommon.escapeHtml()` im Frontend sowie `html.escape()` bei serverseitigen SVG-Platzhaltern. |
| **Kiosk-Härtung** | Blockiert Kontextmenü (`contextmenu`), Pinch-Zoom (`gesturestart`, `Ctrl+Wheel`), Textselektion (`user-select: none`) und Browser-Overscroll (`overscroll-behavior: none`). |
| **Container-Härtung** | Docker-Image läuft als unprivilegierter Benutzer `jukebox` (UID 1000); Musikordner wird per `:ro` eingebunden. |

---

## 13. Deployment, Betrieb & bekannte Randbedingungen

### 1. Lokaler Start & Terminal-Steuerung (Bare-Metal)

Über das mitgelieferte Steuerungs-Skript [`jukebox`](jukebox) (auch global nutzbar via `~/.local/bin/jukebox`):

```bash
jukebox start      # Server im Hintergrund starten (inkl. Healthcheck)
jukebox stop       # Laufenden Server sauber stoppen
jukebox restart    # Neustart
jukebox status     # Status, PID, Laufzeit, Musik- & Client-Übersicht
jukebox logs -f    # Live-Logdatei (jukebox.log) verfolgen
```

Alternativ direkter Vordergrund-Start:

```bash
./.venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 8000 --workers 1
```

### 2. Docker Compose (Empfohlener Linux-Server-Betrieb)

```bash
mkdir -p data
docker compose up -d --build
```

- **Host-Networking (`network_mode: host`):** Auf Linux-Hosts empfohlen, damit `detect_lan_ip()` automatisch die echte WLAN-/LAN-IP für den Gäste-QR-Code erkennt. Im Bridge-Modus stattdessen `JUKEBOX_PUBLIC_URL=http://<LAN-IP>:8000` setzen.
- **Volumes:**
  - `./music:/music:ro` → Produktiven Musikpfad Read-Only einhängen (z. B. `/srv/musik:/music:ro`).
  - `./data:/data` → Persistente Ablage für `jukebox.db`, `covers/` und eigene `themes/`.
  - `./config.json:/app/config.json:ro` → Optionale Basiskonfiguration.
- **Healthcheck:** Prüft alle 30 s `http://127.0.0.1:8000/api/health` (Startperiode 20 s, 3 Retries).

### 3. 50"-Touchscreen-Kiosk auf dem Host (Chromium)

Chromium sollte direkt auf dem Host (nicht im Container) laufen, um zuverlässigen Audio-Output und Touchscreen-Events sicherzustellen:

```bash
chromium-browser \
  --kiosk \
  --autoplay-policy=no-user-gesture-required \
  --disable-pinch \
  --overscroll-history-navigation=0 \
  --noerrdialogs \
  --disable-infobars \
  --check-for-update-interval=31536000 \
  http://127.0.0.1:8000/
```

### Bekannte technische Randbedingungen & Betriebshinweise

1. **Zwingend `--workers 1`:** Ein Multi-Worker-Betrieb würde den WebSocket-Broadcast, die Kiosk-Master-Auswahl, `queue_lock`/`scan_lock` sowie das Admin-HMAC-Secret zwischen Prozessen aufspalten.
2. **Ephemere Admin-Sessions:** `AdminAuth` generiert sein 32-Byte-HMAC-Secret bei jedem Serverstart neu (`secrets.token_bytes(32)`). Nach einem Server-Neustart müssen sich Admins erneut per PIN anmelden.
3. **Vertrauenswürdiges Party-LAN:** Die Kiosk-Lifecycle-Endpunkte `POST /api/playback/advance` und `POST /api/playback/sync-start` sind nicht PIN-geschützt; die Anwendung ist konzeptionell für den Betrieb in einem geschlossenen lokalen Party-Netzwerk ohne öffentliches Internet-Exposure ausgelegt.
4. **Standard-PIN ändern:** In `config.json` ist standardmäßig `"admin_pin": "1234"` hinterlegt – für produktive Events über `config.json` oder `JUKEBOX_ADMIN_PIN` anpassen.
