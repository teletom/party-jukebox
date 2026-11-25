from __future__ import annotations

import asyncio
import logging
import re
from pathlib import Path
from typing import AsyncIterator, Optional

import aiofiles
from fastapi import HTTPException, Request
from fastapi.responses import Response, StreamingResponse

logger = logging.getLogger("jukebox.stream")

NATIVE_MIME_TYPES: dict[str, str] = {
    "mp3": "audio/mpeg",
    "flac": "audio/flac",
    "m4a": "audio/mp4",
    "ogg": "audio/ogg",
    "opus": "audio/ogg",
    "wav": "audio/wav",
}

_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
_ACTIVE_FFMPEG_PROCS: set[asyncio.subprocess.Process] = set()

NATIVE_CHUNK_SIZE = 64 * 1024
TRANSCODE_CHUNK_SIZE = 32 * 1024


async def terminate_all_transcoders() -> None:
    """Gracefully stop any active ffmpeg subprocesses on server shutdown."""
    procs = list(_ACTIVE_FFMPEG_PROCS)
    for proc in procs:
        if proc.returncode is None:
            try:
                proc.terminate()
            except ProcessLookupError:
                pass
    for proc in procs:
        if proc.returncode is None:
            try:
                await asyncio.wait_for(proc.wait(), timeout=2.0)
            except asyncio.TimeoutError:
                try:
                    proc.kill()
                    await proc.wait()
                except ProcessLookupError:
                    pass
        _ACTIVE_FFMPEG_PROCS.discard(proc)


def _parse_range_header(range_header: str, file_size: int) -> tuple[int, int]:
    """Parse HTTP Range header into inclusive (start, end) byte indices."""
    match = _RANGE_RE.match(range_header.strip())
    if not match:
        raise ValueError("Unsupported Range header")

    start_str, end_str = match.groups()
    if not start_str and not end_str:
        raise ValueError("Empty Range header")

    if start_str:
        start = int(start_str)
        end = int(end_str) if end_str else file_size - 1
    else:
        # Suffix range: bytes=-500 -> last 500 bytes
        suffix = int(end_str)
        if suffix <= 0:
            raise ValueError("Invalid suffix range")
        start = max(0, file_size - suffix)
        end = file_size - 1

    if start >= file_size or end < start:
        raise ValueError("Range out of bounds")

    end = min(end, file_size - 1)
    return start, end


async def _iter_file_range(file_path: Path, start: int, length: int) -> AsyncIterator[bytes]:
    remaining = length
    async with aiofiles.open(file_path, "rb") as fh:
        if start > 0:
            await fh.seek(start)
        while remaining > 0:
            chunk = await fh.read(min(NATIVE_CHUNK_SIZE, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


def stream_native_file(file_path: Path, file_format: str, request: Request) -> Response:
    """Serve native browser-compatible audio with full HTTP Range (206) support."""
    if not file_path.exists() or not file_path.is_file():
        raise HTTPException(status_code=404, detail="Audio file missing on disk")

    file_size = file_path.stat().st_size
    media_type = NATIVE_MIME_TYPES.get(file_format.lower(), "application/octet-stream")
    range_header = request.headers.get("range")

    if range_header:
        try:
            start, end = _parse_range_header(range_header, file_size)
        except ValueError:
            return Response(
                status_code=416,
                headers={"Content-Range": f"bytes */{file_size}"},
            )

        content_length = end - start + 1
        headers = {
            "Content-Range": f"bytes {start}-{end}/{file_size}",
            "Accept-Ranges": "bytes",
            "Content-Length": str(content_length),
            "Cache-Control": "private, max-age=3600",
        }
        return StreamingResponse(
            _iter_file_range(file_path, start, content_length),
            status_code=206,
            media_type=media_type,
            headers=headers,
        )

    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(file_size),
        "Cache-Control": "private, max-age=3600",
    }
    return StreamingResponse(
        _iter_file_range(file_path, 0, file_size),
        status_code=200,
        media_type=media_type,
        headers=headers,
    )


async def _iter_ffmpeg_mp3(file_path: Path, request: Request) -> AsyncIterator[bytes]:
    proc = await asyncio.create_subprocess_exec(
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(file_path),
        "-vn",
        "-acodec",
        "libmp3lame",
        "-b:a",
        "192k",
        "-f",
        "mp3",
        "pipe:1",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _ACTIVE_FFMPEG_PROCS.add(proc)
    assert proc.stdout is not None
    try:
        while True:
            if await request.is_disconnected():
                break
            chunk = await proc.stdout.read(TRANSCODE_CHUNK_SIZE)
            if not chunk:
                break
            yield chunk
    except asyncio.CancelledError:
        raise
    finally:
        if proc.returncode is None:
            try:
                proc.terminate()
                await asyncio.wait_for(proc.wait(), timeout=2.0)
            except (ProcessLookupError, asyncio.TimeoutError):
                try:
                    proc.kill()
                    await proc.wait()
                except ProcessLookupError:
                    pass
        _ACTIVE_FFMPEG_PROCS.discard(proc)


def stream_transcoded_file(file_path: Path, request: Request) -> StreamingResponse:
    """On-the-fly transcode exotic audio formats (e.g. wma, alac) to MP3 via ffmpeg."""
    if not file_path.exists() or not file_path.is_file():
        raise HTTPException(status_code=404, detail="Audio file missing on disk")

    headers = {
        "Accept-Ranges": "none",
        "Cache-Control": "no-store",
        "X-Transcoded": "1",
    }
    return StreamingResponse(
        _iter_ffmpeg_mp3(file_path, request),
        status_code=200,
        media_type="audio/mpeg",
        headers=headers,
    )


def build_audio_response(
    file_path: Path,
    file_format: str,
    needs_transcode: bool,
    request: Request,
    force_transcode: Optional[bool] = None,
) -> Response:
    use_transcode = needs_transcode if force_transcode is None else force_transcode
    if use_transcode:
        return stream_transcoded_file(file_path, request)
    return stream_native_file(file_path, file_format, request)
