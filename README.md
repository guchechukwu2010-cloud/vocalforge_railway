# 🎵 VocalForge

A full-stack audio tools suite — 9 tools, production-ready, deployable to Railway in minutes.

## Tools

| Tool | Engine | What it does |
|------|--------|-------------|
| Vocal Remover | Demucs / DSP | Separate vocals from instrumentals |
| Stem Splitter | Demucs / DSP | 2, 4, or 6 stems |
| Pitch Changer | librosa | Shift pitch ±12 semitones |
| Tempo Changer | librosa | Change speed 50–200% |
| Key Finder | chromagram | Detect musical key & scale |
| BPM Finder | beat tracking | Beats per minute |
| Audio Cutter | numpy | Trim with fade in/out |
| Audio Joiner | numpy | Merge with crossfade |
| Noise Remover | spectral | Remove background noise |

---

## Run locally

**1. Install dependencies**
```bash
pip install -r requirements.txt
```

You also need ffmpeg:
- Windows: `winget install ffmpeg`
- Mac: `brew install ffmpeg`
- Linux: `sudo apt install ffmpeg`

**2. Run**
```bash
python app.py
```

Opens at http://localhost:5050

---

## Deploy to Railway

### Step 1 — Push to GitHub

```bash
# In the vocalforge_railway folder:
git init
git add .
git commit -m "Initial commit"

# Create a repo on github.com then:
git remote add origin https://github.com/YOUR_USERNAME/vocalforge.git
git push -u origin main
```

### Step 2 — Create Railway project

1. Go to **railway.app** and sign up (free)
2. Click **New Project → Deploy from GitHub repo**
3. Select your `vocalforge` repo
4. Railway auto-detects Python and deploys

### Step 3 — Set environment variables (optional)

In Railway dashboard → your project → Variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `MAX_FILE_MB` | 150 | Max upload size in MB |
| `CLEANUP_HOURS` | 2 | Delete temp files after N hours |
| `PORT` | auto | Set by Railway automatically |

### Step 4 — Get your URL

Railway gives you a URL like:
```
https://vocalforge-production.up.railway.app
```

That's it — your app is live.

---

## Project structure

```
vocalforge/
├── app.py                  ← Flask app + all API routes
├── audio/
│   ├── __init__.py         ← Exports all audio functions
│   ├── separate.py         ← Demucs (neural) + DSP fallback separation
│   └── tools.py            ← Pitch, tempo, key, BPM, cut, join, noise, YouTube
├── static/
│   ├── css/style.css       ← All styles
│   └── js/app.js           ← All frontend logic
├── templates/
│   └── index.html          ← Jinja2 HTML template
├── requirements.txt
├── Procfile                ← Railway/Heroku start command
├── railway.toml            ← Railway configuration
└── README.md
```

---

## Upgrading to Demucs (neural quality)

Demucs gives dramatically better separation than DSP. It's already wired up — just make sure it's installed:

```bash
pip install demucs
```

The app detects it automatically and shows "Neural Engine" in the nav bar.

---

## Adding Stripe payments (monetization)

To add a freemium model:

1. `pip install stripe`
2. Add `STRIPE_SECRET_KEY` to Railway environment variables
3. Add a `/api/create-checkout` route in `app.py`
4. Gate large file sizes or 6-stem mode behind a `user.is_pro` check

A basic Stripe integration takes about 4 hours to add.

---

## Environment variables reference

```bash
PORT=5050              # Auto-set by Railway
MAX_FILE_MB=150        # Max upload size
CLEANUP_HOURS=2        # Auto-delete temp files
FLASK_ENV=production   # Set by railway.toml
```
