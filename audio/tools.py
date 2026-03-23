"""
Individual audio tools: pitch, tempo, key, BPM, cut, join, noise removal, YouTube.
"""

import os
import subprocess
import shutil
import tempfile
import traceback
from pathlib import Path

import numpy as np
import librosa
import soundfile as sf
from scipy.signal import butter, sosfilt


SR = 44100
KEYS = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B']


# ─── SAVE HELPER ──────────────────────────────────────────────────────────────

def save_wav(y: np.ndarray, sr: int, path: Path):
    """Normalize and save. y can be mono (N,) or stereo (2, N)."""
    if y.ndim == 2:
        y = y.T          # soundfile expects (N, channels)
    peak = np.max(np.abs(y))
    if peak > 0:
        y = y / peak * 0.92
    sf.write(str(path), y.astype(np.float32), sr, subtype='PCM_16')


def load_audio(path: Path, mono=True):
    return librosa.load(str(path), sr=SR, mono=mono)


# ─── PITCH CHANGER ────────────────────────────────────────────────────────────

def run_pitch(audio_path: Path, out_path: Path, semitones: float, progress_cb=None):
    if progress_cb: progress_cb(10, "Loading audio...")
    y, sr = load_audio(audio_path)
    if progress_cb: progress_cb(35, f"Shifting pitch {semitones:+.1f} semitones...")
    y_out = librosa.effects.pitch_shift(y, sr=sr, n_steps=semitones)
    if progress_cb: progress_cb(90, "Saving...")
    save_wav(y_out, sr, out_path)
    return len(y_out) / sr


# ─── TEMPO CHANGER ────────────────────────────────────────────────────────────

def run_tempo(audio_path: Path, out_path: Path, rate: float, progress_cb=None):
    if progress_cb: progress_cb(10, "Loading audio...")
    y, sr = load_audio(audio_path)
    if progress_cb: progress_cb(35, f"Changing tempo to {rate:.0f}%...")
    y_out = librosa.effects.time_stretch(y, rate=rate / 100.0)
    if progress_cb: progress_cb(90, "Saving...")
    save_wav(y_out, sr, out_path)
    return len(y_out) / sr


# ─── KEY FINDER ───────────────────────────────────────────────────────────────

def run_key(audio_path: Path, progress_cb=None):
    if progress_cb: progress_cb(15, "Loading audio...")
    y, sr = load_audio(audio_path)
    if progress_cb: progress_cb(45, "Analyzing tonal content...")

    chroma = librosa.feature.chroma_cqt(y=y, sr=sr)
    chroma_mean = chroma.mean(axis=1)

    maj = np.array([6.35,2.23,3.48,2.33,4.38,4.09,2.52,5.19,2.39,3.66,2.29,2.88])
    mnr = np.array([6.33,2.68,3.52,5.38,2.60,3.53,2.54,4.75,3.98,2.69,3.34,3.17])

    scores = []
    for i in range(12):
        maj_r = float(np.corrcoef(np.roll(maj, i), chroma_mean)[0, 1])
        min_r = float(np.corrcoef(np.roll(mnr, i), chroma_mean)[0, 1])
        scores.append((maj_r, i, 'major'))
        scores.append((min_r, i, 'minor'))

    scores.sort(key=lambda x: x[0], reverse=True)
    best = scores[0]
    key_name = KEYS[best[1]]
    mode     = best[2]
    confidence = min(99, max(40, int(best[0] * 100)))
    alts = [{"key": KEYS[s[1]], "mode": s[2], "score": float(round(s[0], 3))}
            for s in scores[1:4]]

    if progress_cb: progress_cb(100, "Done!")
    return {
        "key": key_name, "mode": mode,
        "display": f"{key_name} {mode}",
        "confidence": confidence,
        "alternatives": alts,
    }


# ─── BPM FINDER ───────────────────────────────────────────────────────────────

def run_bpm(audio_path: Path, progress_cb=None):
    if progress_cb: progress_cb(15, "Loading audio...")
    y, sr = load_audio(audio_path)
    if progress_cb: progress_cb(45, "Detecting beats...")

    tempo, beats = librosa.beat.beat_track(y=y, sr=sr)
    tempo_val = float(round(float(np.atleast_1d(tempo)[0]), 1))

    if progress_cb: progress_cb(100, "Done!")
    return {
        "bpm":        tempo_val,
        "half_bpm":   round(tempo_val / 2, 1),
        "double_bpm": round(tempo_val * 2, 1),
        "beat_count": int(len(beats)),
        "duration":   round(len(y) / sr, 2),
    }


# ─── AUDIO CUTTER ─────────────────────────────────────────────────────────────

def run_cut(audio_path: Path, out_path: Path,
            start_s: float, end_s: float,
            fade_in: float, fade_out: float,
            progress_cb=None):
    if progress_cb: progress_cb(15, "Loading audio...")
    y, sr = load_audio(audio_path)
    dur = len(y) / sr

    start_s = max(0.0, min(start_s, dur))
    end_s   = max(start_s + 0.1, min(end_s, dur))

    y_cut = y[int(start_s * sr): int(end_s * sr)].copy()

    if progress_cb: progress_cb(60, "Applying fades...")
    fi = int(fade_in  * sr)
    fo = int(fade_out * sr)
    if fi > 0 and fi < len(y_cut):
        y_cut[:fi] *= np.linspace(0, 1, fi)
    if fo > 0 and fo < len(y_cut):
        y_cut[-fo:] *= np.linspace(1, 0, fo)

    if progress_cb: progress_cb(90, "Saving...")
    save_wav(y_cut, sr, out_path)
    return len(y_cut) / sr


# ─── AUDIO JOINER ─────────────────────────────────────────────────────────────

def run_join(audio_paths: list, out_path: Path, crossfade_s: float, progress_cb=None):
    if progress_cb: progress_cb(10, "Loading files...")
    arrays = []
    for i, p in enumerate(audio_paths):
        y, _ = load_audio(p)
        arrays.append(y)
        if progress_cb: progress_cb(10 + int(50 * i / len(audio_paths)),
                                    f"Loaded {i+1}/{len(audio_paths)}")

    if progress_cb: progress_cb(65, "Joining with crossfade...")
    cf = int(crossfade_s * SR)
    result = arrays[0]
    for nxt in arrays[1:]:
        if cf > 0 and cf < len(result) and cf < len(nxt):
            cross = (result[-cf:] * np.linspace(1, 0, cf) +
                     nxt[:cf]    * np.linspace(0, 1, cf))
            result = np.concatenate([result[:-cf], cross, nxt[cf:]])
        else:
            result = np.concatenate([result, nxt])

    if progress_cb: progress_cb(90, "Saving...")
    save_wav(result, SR, out_path)
    return len(result) / SR


# ─── NOISE REMOVER ────────────────────────────────────────────────────────────

def run_noise_removal(audio_path: Path, out_path: Path,
                      strength: float = 0.85, progress_cb=None):
    """
    Spectral subtraction noise removal.
    Uses the first 0.5s as a noise profile (assumes silence/noise at start).
    strength: 0.0 = subtle, 1.0 = aggressive
    """
    if progress_cb: progress_cb(10, "Loading audio...")
    y, sr = load_audio(audio_path)

    if progress_cb: progress_cb(30, "Estimating noise profile...")
    n_fft, hop = 2048, 512
    D = librosa.stft(y, n_fft=n_fft, hop_length=hop)
    S, phase = np.abs(D), np.angle(D)

    # Noise profile from first 0.5 seconds
    noise_frames = max(1, int(0.5 * sr / hop))
    noise_profile = S[:, :noise_frames].mean(axis=1, keepdims=True)

    if progress_cb: progress_cb(55, "Applying spectral subtraction...")
    alpha = 1.0 + strength * 3.0   # over-subtraction factor
    S_clean = np.maximum(S - alpha * noise_profile, 0.05 * S)

    # Wiener post-filter for musical noise reduction
    gain = (S_clean ** 2) / (S_clean ** 2 + (noise_profile * strength) ** 2 + 1e-8)
    S_out = S * gain

    if progress_cb: progress_cb(80, "Reconstructing audio...")
    D_out = S_out * np.exp(1j * phase)
    y_out = librosa.istft(D_out, hop_length=hop)[:len(y)]

    if progress_cb: progress_cb(95, "Saving...")
    save_wav(y_out, sr, out_path)
    return len(y_out) / sr


# ─── YOUTUBE IMPORTER ─────────────────────────────────────────────────────────

def ytdlp_available():
    return shutil.which("yt-dlp") is not None


def download_youtube(url: str, out_dir: Path, progress_cb=None) -> Path:
    """
    Download audio from a YouTube URL using yt-dlp.
    Returns path to downloaded audio file.
    """
    if not ytdlp_available():
        # Try Python import
        try:
            import yt_dlp  # noqa
        except ImportError:
            raise RuntimeError(
                "yt-dlp is not installed. Run: pip install yt-dlp"
            )

    if progress_cb: progress_cb(10, "Fetching video info...")

    out_template = str(out_dir / "%(title).50s.%(ext)s")

    cmd = [
        "yt-dlp",
        "--extract-audio",
        "--audio-format", "mp3",
        "--audio-quality", "0",
        "--output", out_template,
        "--no-playlist",
        "--max-filesize", "150m",
        url,
    ]

    if progress_cb: progress_cb(20, "Downloading audio...")
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=300)

    if result.returncode != 0:
        err = result.stderr[-400:] if result.stderr else "Unknown error"
        raise RuntimeError(f"yt-dlp failed: {err}")

    # Find the downloaded file
    mp3_files = list(out_dir.glob("*.mp3"))
    if not mp3_files:
        raise RuntimeError("yt-dlp ran but no audio file was created.")

    if progress_cb: progress_cb(90, "Download complete!")
    return max(mp3_files, key=lambda p: p.stat().st_mtime)
