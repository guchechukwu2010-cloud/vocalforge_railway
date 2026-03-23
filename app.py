"""
VocalForge — Flask application
All routes and job management live here.
Audio processing logic is in audio/
"""

import os
import uuid
import threading
import time
import traceback
import webbrowser
from pathlib import Path

import soundfile as sf
from flask import Flask, request, jsonify, send_file, render_template

from audio import (
    run_separation, demucs_available,
    run_pitch, run_tempo, run_key, run_bpm,
    run_cut, run_join, run_noise_removal,
    download_youtube, ytdlp_available,
)

# ─── CONFIG ───────────────────────────────────────────────────────────────────

app = Flask(__name__)

TMP          = Path("vocalforge_temp")
UPLOAD_DIR   = TMP / "uploads"
OUTPUT_DIR   = TMP / "outputs"
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

MAX_FILE_MB     = int(os.environ.get("MAX_FILE_MB", 150))
CLEANUP_HOURS   = float(os.environ.get("CLEANUP_HOURS", 2))
PORT            = int(os.environ.get("PORT", 5050))

ALLOWED_EXT = {'.mp3', '.wav', '.flac', '.m4a', '.aac', '.ogg', '.webm', '.weba'}

# ─── JOB STORE ────────────────────────────────────────────────────────────────

jobs: dict = {}
jobs_lock   = threading.Lock()


def new_job(filename: str, tool: str) -> str:
    jid = str(uuid.uuid4())
    with jobs_lock:
        jobs[jid] = {
            "status":   "queued",
            "progress": 0,
            "message":  "Queued...",
            "tool":     tool,
            "filename": filename,
            "stems":    {},
            "result":   {},
            "error":    None,
            "duration": 0,
            "created":  time.time(),
        }
    return jid


def upd(jid: str, **kw):
    with jobs_lock:
        if jid in jobs:
            jobs[jid].update(kw)


def progress_cb(jid: str):
    def _cb(p, m):
        upd(jid, progress=p, message=m, status="processing")
    return _cb


# ─── UPLOAD HELPER ────────────────────────────────────────────────────────────

def save_upload(f) -> Path:
    ext = Path(f.filename).suffix.lower()
    if ext not in ALLOWED_EXT:
        raise ValueError(f"Unsupported format: {ext}")
    size_mb = f.content_length / 1_048_576 if f.content_length else 0
    if size_mb > MAX_FILE_MB:
        raise ValueError(f"File too large (max {MAX_FILE_MB} MB)")
    p = UPLOAD_DIR / f"{uuid.uuid4()}{ext}"
    f.save(str(p))
    # Check actual size on disk
    actual_mb = p.stat().st_size / 1_048_576
    if actual_mb > MAX_FILE_MB:
        p.unlink()
        raise ValueError(f"File too large (max {MAX_FILE_MB} MB)")
    return p


def save_stems(jid: str, stems: dict) -> dict:
    """Save stem dict {name: (y_stereo, sr)} to wav files. Returns {name: path}."""
    out = OUTPUT_DIR / jid
    out.mkdir(exist_ok=True)
    files = {}
    for name, (y, sr) in stems.items():
        import numpy as np
        p = out / f"{name}.wav"
        if y.ndim == 2:
            y_save = y.T
        else:
            y_save = y
        peak = float(abs(y_save).max())
        if peak > 0:
            y_save = y_save / peak * 0.92
        import soundfile as sf_mod
        sf_mod.write(str(p), y_save.astype('float32'), sr, subtype='PCM_16')
        files[name] = str(p)
    return files


# ─── BACKGROUND WORKERS ───────────────────────────────────────────────────────

def worker_separate(jid, path, mode):
    try:
        out_dir = OUTPUT_DIR / jid
        out_dir.mkdir(exist_ok=True)
        upd(jid, status="processing", progress=2, message="Loading audio...")

        import librosa
        _, sr = librosa.load(str(path), sr=None, mono=True, duration=1)
        y_full, sr = librosa.load(str(path), sr=44100, mono=True)
        dur = len(y_full) / sr
        upd(jid, duration=dur)

        stems = run_separation(path, out_dir, mode, progress_cb(jid))
        files = save_stems(jid, stems)
        upd(jid, status="done", progress=100, message="Done!", stems=files)
    except Exception as e:
        upd(jid, status="error", message=str(e), error=traceback.format_exc())
    finally:
        _cleanup_upload(path)


def worker_single(jid, fn, *args):
    """Generic worker for single-output tools."""
    try:
        upd(jid, status="processing")
        out = OUTPUT_DIR / jid
        out.mkdir(exist_ok=True)
        out_path = out / "output.wav"
        dur = fn(*args, out_path=out_path, progress_cb=progress_cb(jid))
        upd(jid, status="done", progress=100, message="Done!",
            stems={"output": str(out_path)}, duration=dur)
    except Exception as e:
        upd(jid, status="error", message=str(e), error=traceback.format_exc())
    finally:
        for a in args:
            if isinstance(a, Path):
                _cleanup_upload(a)


def worker_analysis(jid, fn, path, *args):
    """Worker for key/bpm analysis (no output file)."""
    try:
        upd(jid, status="processing")
        result = fn(path, *args, progress_cb=progress_cb(jid))
        upd(jid, status="done", progress=100, message="Done!", result=result)
    except Exception as e:
        upd(jid, status="error", message=str(e), error=traceback.format_exc())
    finally:
        _cleanup_upload(path)


def worker_join(jid, paths, crossfade):
    try:
        upd(jid, status="processing")
        out = OUTPUT_DIR / jid
        out.mkdir(exist_ok=True)
        out_path = out / "output.wav"
        dur = run_join(paths, out_path, crossfade, progress_cb=progress_cb(jid))
        upd(jid, status="done", progress=100, message="Done!",
            stems={"output": str(out_path)}, duration=dur)
    except Exception as e:
        upd(jid, status="error", message=str(e), error=traceback.format_exc())
    finally:
        for p in paths:
            _cleanup_upload(p)


def worker_youtube(jid, url, mode):
    """Download from YouTube then run separation."""
    try:
        upd(jid, status="processing", progress=5, message="Connecting to YouTube...")
        yt_dir = UPLOAD_DIR / jid
        yt_dir.mkdir(exist_ok=True)
        audio_path = download_youtube(url, yt_dir, progress_cb(jid))
        upd(jid, filename=audio_path.name)
        # Now separate
        out_dir = OUTPUT_DIR / jid
        out_dir.mkdir(exist_ok=True)

        import librosa
        y_full, sr = librosa.load(str(audio_path), sr=44100, mono=True)
        dur = len(y_full) / sr
        upd(jid, duration=dur, progress=40, message="Running separation...")

        stems = run_separation(audio_path, out_dir, mode, progress_cb(jid))
        files = save_stems(jid, stems)
        upd(jid, status="done", progress=100, message="Done!", stems=files)
    except Exception as e:
        upd(jid, status="error", message=str(e), error=traceback.format_exc())
    finally:
        try:
            import shutil
            shutil.rmtree(str(UPLOAD_DIR / jid), ignore_errors=True)
        except Exception:
            pass


def _cleanup_upload(path: Path):
    try:
        if path.exists():
            path.unlink()
    except Exception:
        pass


def _thread(target, *args):
    threading.Thread(target=target, args=args, daemon=True).start()


# ─── AUTO CLEANUP ─────────────────────────────────────────────────────────────

def _auto_cleanup():
    """Background thread: delete jobs and files older than CLEANUP_HOURS."""
    while True:
        time.sleep(1800)  # run every 30 min
        cutoff = time.time() - CLEANUP_HOURS * 3600
        to_del = []
        with jobs_lock:
            for jid, j in jobs.items():
                if j.get("created", 0) < cutoff:
                    to_del.append(jid)
        for jid in to_del:
            with jobs_lock:
                j = jobs.pop(jid, {})
            for p in j.get("stems", {}).values():
                try:
                    Path(p).unlink()
                except Exception:
                    pass
            try:
                (OUTPUT_DIR / jid).rmdir()
            except Exception:
                pass


threading.Thread(target=_auto_cleanup, daemon=True).start()


# ─── ROUTES — FRONTEND ────────────────────────────────────────────────────────

@app.route("/")
def index():
    return render_template(
        "index.html",
        demucs=demucs_available(),
        ytdlp=ytdlp_available(),
        max_mb=MAX_FILE_MB,
    )


# ─── ROUTES — API: HEALTH ─────────────────────────────────────────────────────

@app.route("/api/health")
def health():
    return jsonify({
        "ok":     True,
        "demucs": demucs_available(),
        "ytdlp":  ytdlp_available(),
    })


# ─── ROUTES — API: TOOLS ──────────────────────────────────────────────────────

@app.route("/api/separate", methods=["POST"])
def api_separate():
    try:
        f = request.files.get("file")
        if not f:
            return jsonify({"error": "No file"}), 400
        mode = int(request.form.get("mode", 2))
        p = save_upload(f)
        jid = new_job(f.filename, "separate")
        _thread(worker_separate, jid, p, mode)
        return jsonify({"job_id": jid})
    except Exception as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/youtube", methods=["POST"])
def api_youtube():
    try:
        data = request.get_json()
        url  = (data or {}).get("url", "").strip()
        mode = int((data or {}).get("mode", 2))
        if not url:
            return jsonify({"error": "No URL provided"}), 400
        if "youtube.com" not in url and "youtu.be" not in url:
            return jsonify({"error": "Only YouTube URLs are supported"}), 400
        jid = new_job("youtube", "youtube")
        _thread(worker_youtube, jid, url, mode)
        return jsonify({"job_id": jid})
    except Exception as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/pitch", methods=["POST"])
def api_pitch():
    try:
        f = request.files.get("file")
        if not f:
            return jsonify({"error": "No file"}), 400
        semitones = float(request.form.get("semitones", 0))
        p   = save_upload(f)
        jid = new_job(f.filename, "pitch")
        _thread(worker_single, jid,
                lambda *a, out_path, progress_cb: run_pitch(p, out_path, semitones, progress_cb))
        return jsonify({"job_id": jid})
    except Exception as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/tempo", methods=["POST"])
def api_tempo():
    try:
        f = request.files.get("file")
        if not f:
            return jsonify({"error": "No file"}), 400
        rate = float(request.form.get("rate", 100))
        p    = save_upload(f)
        jid  = new_job(f.filename, "tempo")
        _thread(worker_single, jid,
                lambda *a, out_path, progress_cb: run_tempo(p, out_path, rate, progress_cb))
        return jsonify({"job_id": jid})
    except Exception as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/key", methods=["POST"])
def api_key():
    try:
        f = request.files.get("file")
        if not f:
            return jsonify({"error": "No file"}), 400
        p   = save_upload(f)
        jid = new_job(f.filename, "key")
        _thread(worker_analysis, jid, run_key, p)
        return jsonify({"job_id": jid})
    except Exception as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/bpm", methods=["POST"])
def api_bpm():
    try:
        f = request.files.get("file")
        if not f:
            return jsonify({"error": "No file"}), 400
        p   = save_upload(f)
        jid = new_job(f.filename, "bpm")
        _thread(worker_analysis, jid, run_bpm, p)
        return jsonify({"job_id": jid})
    except Exception as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/cut", methods=["POST"])
def api_cut():
    try:
        f = request.files.get("file")
        if not f:
            return jsonify({"error": "No file"}), 400
        start    = float(request.form.get("start", 0))
        end      = float(request.form.get("end", 30))
        fade_in  = float(request.form.get("fade_in", 0))
        fade_out = float(request.form.get("fade_out", 0))
        p   = save_upload(f)
        jid = new_job(f.filename, "cut")
        _thread(worker_single, jid,
                lambda *a, out_path, progress_cb:
                    run_cut(p, out_path, start, end, fade_in, fade_out, progress_cb))
        return jsonify({"job_id": jid})
    except Exception as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/join", methods=["POST"])
def api_join():
    try:
        files = request.files.getlist("files")
        if len(files) < 2:
            return jsonify({"error": "Need at least 2 files"}), 400
        crossfade = float(request.form.get("crossfade", 2))
        paths = [save_upload(f) for f in files]
        jid   = new_job("joined", "join")
        _thread(worker_join, jid, paths, crossfade)
        return jsonify({"job_id": jid})
    except Exception as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/noise", methods=["POST"])
def api_noise():
    try:
        f = request.files.get("file")
        if not f:
            return jsonify({"error": "No file"}), 400
        strength = float(request.form.get("strength", 0.85))
        p   = save_upload(f)
        jid = new_job(f.filename, "noise")
        _thread(worker_single, jid,
                lambda *a, out_path, progress_cb:
                    run_noise_removal(p, out_path, strength, progress_cb))
        return jsonify({"job_id": jid})
    except Exception as e:
        return jsonify({"error": str(e)}), 400


# ─── ROUTES — API: JOB STATUS / DOWNLOAD ─────────────────────────────────────

@app.route("/api/status/<jid>")
def api_status(jid):
    with jobs_lock:
        j = jobs.get(jid)
    if not j:
        return jsonify({"error": "Not found"}), 404
    r = {k: v for k, v in j.items() if k != "stems"}
    r["stem_names"] = list(j.get("stems", {}).keys())
    return jsonify(r)


@app.route("/api/stream/<jid>/<stem>")
def api_stream(jid, stem):
    with jobs_lock:
        j = jobs.get(jid)
    if not j or j["status"] != "done":
        return jsonify({"error": "Not ready"}), 404
    p = j["stems"].get(stem)
    if not p or not Path(p).exists():
        return jsonify({"error": "Stem not found"}), 404
    return send_file(p, mimetype="audio/wav")


@app.route("/api/download/<jid>/<stem>")
def api_download(jid, stem):
    with jobs_lock:
        j = jobs.get(jid)
    if not j or j["status"] != "done":
        return jsonify({"error": "Not ready"}), 404
    p = j["stems"].get(stem)
    if not p or not Path(p).exists():
        return jsonify({"error": "Stem not found"}), 404
    orig = Path(j.get("filename", "audio")).stem
    return send_file(p, as_attachment=True,
                     download_name=f"{orig}_{stem}.wav",
                     mimetype="audio/wav")


@app.route("/api/cleanup/<jid>", methods=["DELETE"])
def api_cleanup(jid):
    with jobs_lock:
        j = jobs.pop(jid, None)
    if j:
        for p in j.get("stems", {}).values():
            try:
                Path(p).unlink()
            except Exception:
                pass
        try:
            (OUTPUT_DIR / jid).rmdir()
        except Exception:
            pass
    return jsonify({"ok": True})


# ─── MAIN ─────────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    print("=" * 56)
    print("  🎵  VocalForge")
    print("=" * 56)
    print(f"  Demucs (neural): {'✓ available' if demucs_available() else '✗ using DSP fallback'}")
    print(f"  YouTube import:  {'✓ available' if ytdlp_available() else '✗ yt-dlp not found'}")
    print(f"  Max file size:   {MAX_FILE_MB} MB")
    print(f"  Auto-cleanup:    every {CLEANUP_HOURS}h")
    print(f"\n  Opening at http://localhost:{PORT}")
    print("  Press Ctrl+C to stop\n")
    print("=" * 56)
    threading.Timer(1.5, lambda: webbrowser.open(f"http://localhost:{PORT}")).start()
    app.run(host="0.0.0.0", port=PORT, debug=False, threaded=True)
