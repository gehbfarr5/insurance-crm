#!/usr/bin/env python3
"""Private self-hosted Chinese ASR HTTP loopback service for Insurance CRM.

Uses ffmpeg (from imageio-ffmpeg or PATH) + sherpa-onnx SenseVoiceSmall (int8)
to transcribe Huawei / iPhone call recordings locally on Seoul without sending
customer audio to third-party cloud vendors. Temp audio is deleted immediately.
"""

from __future__ import annotations

import hmac
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Optional

import numpy as np
import sherpa_onnx

try:
    import imageio_ffmpeg
except ImportError:  # pragma: no cover
    imageio_ffmpeg = None

BIND_HOST = os.environ.get("ASR_BIND_HOST", "172.17.0.1")
BIND_PORT = int(os.environ.get("ASR_BIND_PORT", "18771"))
BRIDGE_TOKEN = os.environ.get("CRM_ASR_BRIDGE_TOKEN", "").strip()
MODEL_DIR = Path(
    os.environ.get(
        "ASR_MODEL_DIR",
        "/opt/insurance-crm-asr/models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17",
    )
)
NUM_THREADS = max(1, int(os.environ.get("ASR_NUM_THREADS", "2")))
MAX_BYTES = int(os.environ.get("ASR_MAX_BYTES", str(26 * 1024 * 1024)))
IDLE_UNLOAD_SEC = int(os.environ.get("ASR_IDLE_UNLOAD_SEC", "600"))
CHUNK_SECONDS = 25.0
SAMPLE_RATE = 16000


def resolve_ffmpeg() -> str:
    env_bin = os.environ.get("FFMPEG_BIN", "").strip()
    if env_bin and Path(env_bin).exists():
        return env_bin
    in_path = shutil.which("ffmpeg")
    if in_path:
        return in_path
    if imageio_ffmpeg is not None:
        return imageio_ffmpeg.get_ffmpeg_exe()
    raise RuntimeError("ffmpeg binary not found")


class SenseVoiceEngine:
    def __init__(self, model_dir: Path, num_threads: int = 2) -> None:
        self.model_dir = model_dir
        self.num_threads = num_threads
        self._lock = threading.Lock()
        self._recognizer: Optional[sherpa_onnx.OfflineRecognizer] = None
        self._last_used = 0.0

    def model_ready(self) -> bool:
        return (self.model_dir / "model.int8.onnx").is_file() and (self.model_dir / "tokens.txt").is_file()

    def is_loaded(self) -> bool:
        return self._recognizer is not None

    def _ensure_loaded(self) -> sherpa_onnx.OfflineRecognizer:
        if self._recognizer is None:
            model_path = self.model_dir / "model.int8.onnx"
            tokens_path = self.model_dir / "tokens.txt"
            if not model_path.is_file() or not tokens_path.is_file():
                raise RuntimeError(f"SenseVoice model files missing in {self.model_dir}")
            self._recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                model=str(model_path),
                tokens=str(tokens_path),
                use_itn=True,
                language="zh",
                num_threads=self.num_threads,
                debug=False,
            )
        self._last_used = time.monotonic()
        return self._recognizer

    def maybe_unload_idle(self) -> None:
        if IDLE_UNLOAD_SEC <= 0:
            return
        with self._lock:
            if self._recognizer is not None and (time.monotonic() - self._last_used) > IDLE_UNLOAD_SEC:
                self._recognizer = None

    def transcribe_bytes(self, raw_audio: bytes, filename: str = "recording.m4a") -> dict:
        ffmpeg_bin = resolve_ffmpeg()
        ext = Path(filename).suffix.lower()
        if not ext or len(ext) > 6 or not ext[1:].isalnum():
            ext = ".bin"

        with tempfile.TemporaryDirectory(prefix="crm-asr-") as tmp:
            os.chmod(tmp, 0o700)
            in_path = Path(tmp) / f"input{ext}"
            wav_path = Path(tmp) / "audio.wav"
            in_path.write_bytes(raw_audio)

            proc = subprocess.run(
                [
                    ffmpeg_bin,
                    "-nostdin",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-i",
                    str(in_path),
                    "-ac",
                    "1",
                    "-ar",
                    str(SAMPLE_RATE),
                    "-sample_fmt",
                    "s16",
                    "-f",
                    "wav",
                    str(wav_path),
                ],
                capture_output=True,
                timeout=60,
                check=False,
            )
            if proc.returncode != 0 or not wav_path.is_file():
                detail = proc.stderr.decode("utf-8", errors="replace").strip()[:240]
                raise RuntimeError(f"ffmpeg decode failed: {detail or proc.returncode}")

            with wave.open(str(wav_path), "rb") as wf:
                if wf.getnchannels() != 1 or wf.getsampwidth() != 2 or wf.getframerate() != SAMPLE_RATE:
                    raise RuntimeError("Unexpected WAV format after ffmpeg decode")
                pcm = np.frombuffer(wf.readframes(wf.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0

        duration_sec = round(len(pcm) / float(SAMPLE_RATE), 2)
        if len(pcm) < 800:
            return {
                "ok": True,
                "text": "",
                "duration_sec": duration_sec,
                "segments": 0,
                "engine": "sensevoice-small-int8",
            }

        chunk_samples = int(CHUNK_SECONDS * SAMPLE_RATE)
        pieces: list[str] = []
        t0 = time.monotonic()
        with self._lock:
            recognizer = self._ensure_loaded()
            for start in range(0, len(pcm), chunk_samples):
                seg = pcm[start : start + chunk_samples]
                if len(seg) < 400:
                    continue
                stream = recognizer.create_stream()
                stream.accept_waveform(SAMPLE_RATE, seg)
                recognizer.decode_stream(stream)
                text = (stream.result.text or "").strip()
                if text:
                    pieces.append(text)
            self._last_used = time.monotonic()

        return {
            "ok": True,
            "text": "\n".join(pieces),
            "duration_sec": duration_sec,
            "segments": len(pieces),
            "elapsed_sec": round(time.monotonic() - t0, 2),
            "engine": "sensevoice-small-int8",
        }


ENGINE = SenseVoiceEngine(MODEL_DIR, NUM_THREADS)


def _idle_reaper() -> None:
    while True:
        time.sleep(60)
        ENGINE.maybe_unload_idle()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:  # quiet, never log audio or text
        return

    def _send_json(self, code: int, payload: dict) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _authorized(self) -> bool:
        if not BRIDGE_TOKEN:
            return False
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer "):
            return False
        return hmac.compare_digest(auth[7:].strip(), BRIDGE_TOKEN)

    def do_GET(self) -> None:
        if self.path != "/health":
            self._send_json(404, {"ok": False, "error": "NOT_FOUND"})
            return
        if not self._authorized():
            self._send_json(401, {"ok": False, "error": "UNAUTHORIZED"})
            return
        try:
            ffmpeg_ok = bool(resolve_ffmpeg())
        except Exception:
            ffmpeg_ok = False
        self._send_json(
            200,
            {
                "ok": ENGINE.model_ready() and ffmpeg_ok,
                "engine": "sensevoice-small-int8",
                "model_ready": ENGINE.model_ready(),
                "model_loaded": ENGINE.is_loaded(),
                "ffmpeg_ok": ffmpeg_ok,
            },
        )

    def do_POST(self) -> None:
        if self.path != "/transcribe":
            self._send_json(404, {"ok": False, "error": "NOT_FOUND"})
            return
        if not self._authorized():
            self._send_json(401, {"ok": False, "error": "UNAUTHORIZED"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"ok": False, "error": "INVALID_LENGTH"})
            return
        if length <= 0 or length > MAX_BYTES:
            self._send_json(413, {"ok": False, "error": "AUDIO_TOO_LARGE", "max_bytes": MAX_BYTES})
            return
        raw = self.rfile.read(length)
        filename = self.headers.get("X-Audio-Filename", "recording.m4a")
        try:
            result = ENGINE.transcribe_bytes(raw, filename)
            self._send_json(200, result)
        except Exception as err:
            self._send_json(502, {"ok": False, "error": "ASR_FAILED", "message": str(err)[:240]})


def main() -> None:
    if not BRIDGE_TOKEN:
        raise SystemExit("CRM_ASR_BRIDGE_TOKEN is required")
    threading.Thread(target=_idle_reaper, daemon=True).start()
    server = ThreadingHTTPServer((BIND_HOST, BIND_PORT), Handler)
    print(f"CRM ASR listening on {BIND_HOST}:{BIND_PORT} (model_ready={ENGINE.model_ready()})", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
