# Lokale Party-Jukebox (50" Kiosk + Gäste-QR-Remote)

Vollständig offline-fähige Party-Jukebox mit FastAPI-Backend, SQLite-Metadatenbank, WebSockets, Dual-Deck Web-Audio-API Crossfader und 5 umschaltbaren Offline-Themes.

## Ansichten
* **50"-Touch-Kiosk:** `http://<SERVER-IP>:8000/` *(versteckter Admin-Zugang: 5 Sekunden Long-Press auf das Logo links oben)*
* **Gäste-Smartphone-Remote:** `http://<SERVER-IP>:8000/guest` *(QR-Code wird automatisch auf dem Kiosk angezeigt)*
* **Admin-Panel (PIN-geschützt):** `http://<SERVER-IP>:8000/admin` *(Standard-PIN in `config.json`: `1234`)*

---

## 1. Lokal starten (mit `./.venv`)
```bash
./.venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 8000 --workers 1
```
> **Wichtig:** Immer mit `--workers 1` betreiben, damit der WebSocket-Hub und die Kiosk-Synchronisation in einem Prozess bleiben.

---

## 2. Mit Docker Compose starten (Backend im Container, Kiosk auf dem Host)
```bash
mkdir -p data
docker compose up -d --build
```
* Musikordner anpassen: In `docker-compose.yml` den Mount `./music_test:/music:ro` auf deinen echten Musikpfad ändern (z. B. `/srv/musik:/music:ro`).
* Alle persistenten Daten (`jukebox.db` + Cover-Cache) landen in `./data`.
* Bei `network_mode: host` (Linux-Standard in der Compose-Datei) erkennt der QR-Code automatisch die echte LAN-IP des Ubuntu-Servers. Im Bridge-Modus stattdessen `JUKEBOX_PUBLIC_URL=http://<LAN-IP>:8000` setzen.

---

## 3. Ubuntu 50" Chromium Kiosk-Start (auf dem Host)
Chromium bleibt direkt auf dem Host (für stabile Audio- und Touchscreen-Anbindung):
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
