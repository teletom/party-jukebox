# Lokale Party-Jukebox (50" Kiosk + Gäste-QR-Remote)

Vollständig offline-fähige Party-Jukebox mit FastAPI-Backend, SQLite-Datenbank (WAL), WebSockets, Dual-Deck Web-Audio-API Crossfader, Full-Screen Audio-Visualizer (Quer- & Hochformat), Live Theme-Editor und Multi-Kiosk Audio-Master-Steuerung.

> Eine ausführliche Architektur-, API- und Datenbank-Referenz findest du in [`TECHNISCHE_DOKUMENTATION.md`](TECHNISCHE_DOKUMENTATION.md).

---

## Ansichten

* **50"-Touch-Kiosk:** `http://<SERVER-IP>:8000/`  
  *Versteckter Admin-Zugang: 5 Sekunden Long-Press auf das Logo links oben · Eindeutige Kiosk-Kennung (`K-XXXX • Master/Stumm`) oben rechts*
* **Gäste-Smartphone-Remote:** `http://<SERVER-IP>:8000/guest`  
  *QR-Code wird automatisch auf dem Kiosk angezeigt (kein Audio auf Smartphones)*
* **Admin-Panel (PIN-geschützt):** `http://<SERVER-IP>:8000/admin`  
  *Standard-PIN in `config.json`: `1234` (live änderbar unter „System-Konfiguration“)*

---

## 1. Steuerung im Terminal (`jukebox`-CLI)

Über das mitgelieferte Skript [`jukebox`](jukebox) (auch global über `~/.local/bin/jukebox` verlinkt):

```bash
jukebox start      # Startet den Server im Hintergrund (inkl. Healthcheck)
jukebox stop       # Stoppt den laufenden Server sauber
jukebox restart    # Startet den Server neu
jukebox status     # Zeigt Status, PID, Laufzeit, geladene Songs & verbundene Clients
jukebox logs       # Zeigt die letzten 40 Zeilen aus jukebox.log
jukebox logs -f    # Live-Log im Terminal (Beenden mit Strg+C)
```

Alternativ direkter Start im Vordergrund:

```bash
./.venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 8000 --workers 1
```

> **Wichtig:** Immer mit `--workers 1` betreiben, damit WebSocket-Hub, Kiosk-Master-Verwaltung und Synchronisation in einem Prozess bleiben.

---

## 2. Musikordner & Ordnerstruktur

* **Standard-Musikordner:** `./music` (in `config.json` und `docker-compose.yml`, im Produktivbetrieb z. B. `/srv/musik`).
* **Live änderbar im Betrieb:** Unter `/admin` → **System-Konfiguration** lässt sich der Musikordner (inkl. Touch-Ordner-Browser), die öffentliche QR-Basis-URL und die Admin-PIN jederzeit ohne Server-Neustart anpassen.
* **Kategorien & Auto-Mix:**
  ```text
  /srv/musik/
  ├── _basis/          # Auto-Mix-Fallback (läuft automatisch, wenn keine Wünsche anstehen)
  ├── 90er/            # erscheint als Kategorie-Chip "90er"
  ├── Rock/            # erscheint als Kategorie-Chip "Rock"
  └── song.mp3         # Dateien direkt im Hauptordner landen in "Sonstige"
  ```

---

## 3. Wichtige Bedienfunktionen

* **Audio-Master bei mehreren Kiosks umschalten:**  
  Jeder Kiosk-Tab zeigt oben rechts seine Kennung (`K-XXXX`). Im Admin-Panel unter **„Verbundene Kiosks (Tonausgabe)“** kannst du per Klick auf **„Ton hierhin“** jederzeit festlegen, welcher Kiosk die Musik abspielt – alle anderen werden automatisch stummgeschaltet.
* **Full-Screen Visualizer & Ausrichtung (Quer- / Hochformat):**  
  * **Im Admin-Panel (`/admin`):** Karte *„Full-Screen Visualisierung (Kiosk)“* → *Ausrichtung* (`Querformat 0°`, `Hochformat 90°`, `Hochformat -90°`), Visual-Modus, Logo-Bewegung & HUD steuern.
  * **Direkt am Kiosk (`/`):** Auf **„Visuals“** tippen (bzw. im laufenden Visualizer einmal auf den Bildschirm tippen) und oben auf **„Querformat“ / „Hochformat 90°“ / „Hochformat -90°“** tippen.
* **Themes & Live Theme-Editor:**  
  5 eingebaute Offline-Themes (`Party Neon`, `Après-Ski`, `Geburtstag`, `Karibik`, `Weihnachten`) sowie ein vollständiger **Theme-Editor** im Admin-Panel für eigene Farben, Texte, Partikeleffekte, Hintergrundbilder und Party-Logos (Live-Hot-Swap ohne Reload).

---

## 4. Mit Docker Compose starten (Backend im Container, Kiosk auf dem Host)

```bash
mkdir -p data
docker compose up -d --build
```

* Musikordner anpassen: In `docker-compose.yml` den Mount `./music:/music:ro` auf deinen echten Musikpfad ändern (z. B. `/srv/musik:/music:ro`).
* Alle persistenten Daten (`jukebox.db`, Cover-Cache und Custom-Themes) landen in `./data`.
* Bei `network_mode: host` (Linux-Standard in der Compose-Datei) erkennt der QR-Code automatisch die echte LAN-IP des Servers. Im Bridge-Modus stattdessen `JUKEBOX_PUBLIC_URL=http://<LAN-IP>:8000` setzen (oder im Admin-Panel unter *System-Konfiguration* eintragen).

---

## 5. Ubuntu 50" Chromium Kiosk-Start (auf dem Host)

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
