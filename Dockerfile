FROM python:3.14-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    JUKEBOX_MUSIC_DIR=/music \
    JUKEBOX_DATA_DIR=/data \
    JUKEBOX_HOST=0.0.0.0 \
    JUKEBOX_PORT=8000

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app
COPY static ./static
COPY templates ./templates
COPY themes ./themes
COPY config.json ./config.json

RUN useradd -m -u 1000 jukebox \
    && mkdir -p /data /music \
    && chown -R jukebox:jukebox /app /data

USER jukebox

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=3)" || exit 1

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
