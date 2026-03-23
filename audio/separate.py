"""
Stem separation engine.
Tries Demucs (neural, high quality) first.
Falls back to DSP (HPSS + Wiener masking) if Demucs unavailable.
"""

import os
import subprocess
import shutil
import numpy as np
import librosa
import soundfile as sf
from pathlib import Path


# ─── DEMUCS ───────────────────────────────────────────────────────────────────

def demucs_available():
    return shutil.which("demucs") is not None or _python_demucs_available()


def _python_demucs_available():
    try:
        import demucs  # noqa
        return True
    except ImportError:
        return False


def separate_demucs(audio_path: Path, out_dir: Path, stems: int, progress_cb=None):
    """
    Run Demucs separation. Returns dict of stem_name -> numpy array (stereo, shape [2, N]).
    stems=2 uses htdemucs with --two-stems vocals
    stems=4 uses htdemucs (default 4-stem)
    stems=6 uses htdemucs_6s model
    """
    if progress_cb: progress_cb(5, "Loading Demucs model...")

    model_map = {2: "htdemucs", 4: "htdemucs", 6: "htdemucs_6s"}
    model = model_map[stems]

    cmd = [
        "python", "-m", "demucs",
        "--out", str(out_dir),
        "--name", model,
        "--mp3",          # output as mp3 to save space, we re-encode to wav
    ]

    if stems == 2:
        cmd += ["--two-stems", "vocals"]

    cmd.append(str(audio_path))

    if progress_cb: progress_cb(15, f"Running {model} neural separation...")

    result = subprocess.run(cmd, capture_output=True, text=True, timeout=600)

    if result.returncode != 0:
        raise RuntimeError(f"Demucs failed: {result.stderr[-500:]}")

    if progress_cb: progress_cb(80, "Loading separated stems...")

    # Demucs writes: out_dir/<model>/<track_name>/<stem>.mp3
    track_name = audio_path.stem
    stem_dir = out_dir / model / track_name

    stem_files = list(stem_dir.glob("*.mp3")) + list(stem_dir.glob("*.wav"))
    if not stem_files:
        raise RuntimeError(f"Demucs produced no output in {stem_dir}")

    stems_data = {}
    for sf_path in stem_files:
        name = sf_path.stem.lower()
        y, sr = librosa.load(str(sf_path), sr=44100, mono=False)
        # mono fallback
        if y.ndim == 1:
            y = np.stack([y, y])
        stems_data[name] = (y, sr)

    if progress_cb: progress_cb(95, "Finalizing...")
    return stems_data


# ─── DSP FALLBACK ─────────────────────────────────────────────────────────────

def _wiener(S_target, S_total, eps=1e-8):
    return (S_target ** 2) / (S_total ** 2 + eps)


def _freq_env(freqs, ranges):
    mask = np.zeros(len(freqs))
    for lo, hi, g in ranges:
        for i, f in enumerate(freqs):
            if lo <= f <= hi:
                t = 1 - abs(f - (lo + hi) / 2) / ((hi - lo) / 2 + 1)
                mask[i] = max(mask[i], g * t)
    mx = mask.max()
    return (mask / mx if mx > 0 else mask)[:, np.newaxis]


def _sep2_dsp(y, sr, progress_cb):
    def upd(p, m):
        if progress_cb: progress_cb(p, m)
    upd(10, "Computing STFT...")
    n_fft, hop = 2048, 512
    D = librosa.stft(y, n_fft=n_fft, hop_length=hop)
    S = np.abs(D)
    upd(30, "HPSS separation...")
    H, P = librosa.decompose.hpss(S, margin=3.0)
    upd(55, "Building vocal mask...")
    freqs = librosa.fft_frequencies(sr=sr, n_fft=n_fft)
    fe = _freq_env(freqs, [(80,300,0.3),(300,4000,1.0),(4000,8000,0.65),(8000,22000,0.25)])
    vm = _wiener(H, H + P) * fe
    Dv = D * vm
    Di = D - Dv * 0.9
    n = len(y)
    upd(85, "Reconstructing...")
    return {
        "vocals":       librosa.istft(Dv, hop_length=hop)[:n],
        "instrumental": librosa.istft(Di, hop_length=hop)[:n],
    }


def _sep4_dsp(y, sr, progress_cb):
    def upd(p, m):
        if progress_cb: progress_cb(p, m)
    upd(8, "Computing STFT...")
    n_fft, hop = 2048, 512
    D = librosa.stft(y, n_fft=n_fft, hop_length=hop)
    S = np.abs(D)
    freqs = librosa.fft_frequencies(sr=sr, n_fft=n_fft)
    upd(20, "Running HPSS...")
    H, P = librosa.decompose.hpss(S, margin=(2.0, 3.0))
    upd(35, "Extracting bass...")
    bfe = _freq_env(freqs, [(20,80,1.0),(80,250,0.8),(250,350,0.3)])
    bm = _wiener(H * bfe, S); Db = D * bm
    upd(50, "Extracting drums...")
    dm = _wiener(P, S); Dd = D * dm
    upd(65, "Extracting vocals...")
    vfe = _freq_env(freqs, [(150,300,0.3),(300,3500,1.0),(3500,8000,0.6)])
    vm = _wiener(H * vfe, S + 1e-8) * (1 - bm * 0.9); Dv = D * vm
    upd(78, "Computing other...")
    om = np.maximum(0, 1.0 - (np.abs(Db)+np.abs(Dd)+np.abs(Dv)) / (S+1e-8))
    Do = D * om
    upd(90, "Reconstructing...")
    n = len(y)
    return {k: librosa.istft(v, hop_length=hop)[:n]
            for k, v in [("vocals",Dv),("drums",Dd),("bass",Db),("other",Do)]}


def _sep6_dsp(y, sr, progress_cb):
    def upd(p, m):
        if progress_cb: progress_cb(p, m)
    upd(5, "Multi-res STFT...")
    nlo, nhi, hop = 4096, 1024, 512
    Dlo = librosa.stft(y, n_fft=nlo, hop_length=hop)
    Dhi = librosa.stft(y, n_fft=nhi, hop_length=hop)
    Slo, Shi = np.abs(Dlo), np.abs(Dhi)
    flo = librosa.fft_frequencies(sr=sr, n_fft=nlo)
    fhi = librosa.fft_frequencies(sr=sr, n_fft=nhi)
    upd(15, "HPSS...")
    Hlo, Plo = librosa.decompose.hpss(Slo, margin=(2.0, 5.0))
    _,   Phi  = librosa.decompose.hpss(Shi, margin=(1.5, 4.0))
    upd(27, "Bass...")
    bm  = _wiener(Hlo * _freq_env(flo,[(20,80,1.),(80,250,.8),(250,350,.2)]), Slo)
    Db  = Dlo * bm
    upd(38, "Drums...")
    dm  = _wiener(Phi  * _freq_env(fhi,[(40,200,1.),(200,400,.7),(400,8000,.9),(8000,20000,.8)]), Shi)
    Dd  = Dhi * dm
    upd(50, "Vocals...")
    vm  = _wiener(Hlo * _freq_env(flo,[(150,500,.4),(500,3000,1.),(3000,6000,.6)]), Slo+1e-8) * (1-bm*.9)
    Dv  = Dlo * vm
    upd(62, "Guitar...")
    gm  = _wiener(Hlo * _freq_env(flo,[(80,400,.5),(400,1200,.8),(1200,5000,1.),(5000,8000,.5)]), Slo+1e-8) * (1-bm*.8) * (1-vm*.5)
    Dg  = Dlo * gm
    upd(73, "Piano...")
    pm  = _wiener(Hlo * _freq_env(flo,[(28,200,.7),(200,800,1.),(800,2500,.8),(2500,4000,.4)]), Slo+1e-8) * (1-bm*.7) * (1-vm*.4) * (1-gm*.3)
    Dp  = Dlo * pm
    upd(82, "Other...")
    Pla = Dlo * _wiener(Plo, Slo)
    total = np.abs(Db)+np.abs(Dv)+np.abs(Dg)+np.abs(Dp)+np.abs(Pla)
    Do   = Dlo * np.maximum(0, 1.0 - total / (Slo+1e-8))
    upd(91, "Reconstructing...")
    n = len(y)
    out = {nm: librosa.istft(Ds, hop_length=hop, n_fft=nlo)[:n]
           for nm, Ds in [("vocals",Dv),("bass",Db),("guitar",Dg),("piano",Dp),("other",Do)]}
    out["drums"] = librosa.istft(Dd, hop_length=hop, n_fft=nhi)[:n]
    return out


# ─── PUBLIC API ───────────────────────────────────────────────────────────────

def run_separation(audio_path: Path, out_dir: Path, mode: int, progress_cb=None):
    """
    Main entry point. Returns dict: stem_name -> (y_stereo [2,N], sr)
    Falls back to DSP if Demucs not available.
    """
    sr = 44100

    if demucs_available():
        try:
            return separate_demucs(audio_path, out_dir, mode, progress_cb)
        except Exception as e:
            print(f"[Demucs failed, falling back to DSP] {e}")

    if progress_cb: progress_cb(5, "Loading audio (DSP mode)...")
    y, sr = librosa.load(str(audio_path), sr=sr, mono=True)

    sep_fn = {2: _sep2_dsp, 4: _sep4_dsp, 6: _sep6_dsp}[mode]
    mono_stems = sep_fn(y, sr, progress_cb)

    # Convert mono → stereo dict to match Demucs output format
    stereo = {}
    for name, audio in mono_stems.items():
        stereo[name] = (np.stack([audio, audio]), sr)
    return stereo
