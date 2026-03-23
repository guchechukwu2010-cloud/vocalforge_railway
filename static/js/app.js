/* ── VocalForge Frontend ─────────────────────────────────── */

// ── CONSTANTS ──────────────────────────────────────────────
const TOOL_INFO = {
  vocal:    { title:'Vocal Remover',  sub:'Separate vocals from the instrumental of any song.',            submit:'Remove Vocals',   multi:false },
  splitter: { title:'Stem Splitter',  sub:'Split a song into individual instrument tracks.',               submit:'Split Stems',     multi:false },
  pitch:    { title:'Pitch Changer',  sub:'Shift the pitch of any audio without changing speed.',          submit:'Change Pitch',    multi:false },
  tempo:    { title:'Tempo Changer',  sub:'Speed up or slow down audio without affecting pitch.',          submit:'Change Tempo',    multi:false },
  key:      { title:'Key Finder',     sub:'Detect the musical key and scale of any song.',                 submit:'Find Key',        multi:false },
  bpm:      { title:'BPM Finder',     sub:'Analyze the beats per minute of any audio track.',             submit:'Find BPM',        multi:false },
  cutter:   { title:'Audio Cutter',   sub:'Trim audio with precise start/end points and fade effects.',   submit:'Cut Audio',       multi:false },
  joiner:   { title:'Audio Joiner',   sub:'Merge multiple audio files with smooth crossfade transitions.',submit:'Join Audio',      multi:true  },
  noise:    { title:'Noise Remover',  sub:'Remove background hiss and noise using spectral subtraction.', submit:'Remove Noise',    multi:false },
};

const STEM_META = {
  vocals:       { l:'Vocals',       e:'🎤', c:'#6366f1' },
  instrumental: { l:'Instrumental', e:'🎵', c:'#818cf8' },
  drums:        { l:'Drums',        e:'🥁', c:'#f59e0b' },
  bass:         { l:'Bass',         e:'🎸', c:'#a78bfa' },
  guitar:       { l:'Guitar',       e:'🎸', c:'#10b981' },
  piano:        { l:'Piano',        e:'🎹', c:'#ec4899' },
  other:        { l:'Other',        e:'🎼', c:'#94a3b8' },
  output:       { l:'Output',       e:'🎵', c:'#06b6d4' },
};

const STEM_ORDERS = {
  vocal:    { 2:['vocals','instrumental'] },
  splitter: { 2:['vocals','instrumental'], 4:['vocals','drums','bass','other'], 6:['vocals','drums','bass','guitar','piano','other'] },
};

// ── STATE ──────────────────────────────────────────────────
let currentTool   = 'vocal';
let currentFile   = null;
let multiFiles    = [];
let currentJid    = null;
let pollTimer     = null;
let lastProg      = 0;
let sepMode       = 2;
let cutDur        = 0;

// Playback
let actx=null, mgain=null, playSrcs=[], gainMap={};
let playing=false, startedAt=0, pausedAt=0, playDur=0, raf=null;
let stemOrder=[], stemBufs={}, mutedSet=new Set(), soloStem=null;

// ── INIT ──────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  // Nav clicks
  document.getElementById('navTools').addEventListener('click', e => {
    const btn = e.target.closest('.nt');
    if (btn) openTool(btn.dataset.tool);
  });

  // Mode selector
  document.getElementById('modeCtrl').addEventListener('click', e => {
    const b = e.target.closest('.seg-btn');
    if (!b) return;
    document.querySelectorAll('#modeCtrl .seg-btn').forEach(x => x.classList.remove('on'));
    b.classList.add('on');
    sepMode = parseInt(b.dataset.m);
  });

  // Single file upload
  const dz = document.getElementById('dropZone');
  const fi = document.getElementById('fi');
  if (dz) {
    dz.addEventListener('click',     () => fi.click());
    dz.addEventListener('dragover',  e => { e.preventDefault(); dz.classList.add('drag'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
    dz.addEventListener('drop',      e => { e.preventDefault(); dz.classList.remove('drag'); if (e.dataTransfer.files[0]) setFile(e.dataTransfer.files[0]); });
    fi.addEventListener('change',    () => { if (fi.files[0]) setFile(fi.files[0]); });
  }

  // Multi file upload (joiner)
  const fiMulti = document.getElementById('fiMulti');
  if (fiMulti) fiMulti.addEventListener('change', () => {
    Array.from(fiMulti.files).forEach(f => multiFiles.push(f));
    fiMulti.value = '';
    renderFileList();
  });

  // Cut waveform canvas click
  const cv = document.getElementById('cutCanvas');
  if (cv) cv.addEventListener('click', e => {
    if (!cutDur) return;
    const r = cv.getBoundingClientRect();
    const t = (e.clientX - r.left) / r.width * cutDur;
    const s = parseFloat(document.getElementById('cutStart').value) || 0;
    const en = parseFloat(document.getElementById('cutEnd').value) || cutDur;
    Math.abs(t - s) < Math.abs(t - en)
      ? (document.getElementById('cutStart').value = t.toFixed(1))
      : (document.getElementById('cutEnd').value   = t.toFixed(1));
    updateCutOverlay();
  });

  // YouTube submit
  const ytBtn = document.getElementById('ytBtn');
  if (ytBtn) ytBtn.addEventListener('click', submitYoutube);
});

// ── NAVIGATION ────────────────────────────────────────────
function goHome() {
  resetWorkspace();
  document.getElementById('homePage').style.display  = 'block';
  document.getElementById('workspace').style.display = 'none';
  document.querySelectorAll('.nt').forEach(n => n.classList.remove('active'));
}

function openTool(tool) {
  currentTool = tool;
  resetWorkspace();
  const info = TOOL_INFO[tool];
  document.getElementById('homePage').style.display  = 'none';
  document.getElementById('workspace').style.display = 'block';
  document.getElementById('wsTitle').textContent     = info.title;
  document.getElementById('wsSub').textContent       = info.sub;
  document.getElementById('submitLabel').textContent = info.submit;

  document.querySelectorAll('.nt').forEach(n => n.classList.toggle('active', n.dataset.tool === tool));
  document.querySelectorAll('.tool-card').forEach(c => c.classList.toggle('selected', c.dataset.tool === tool));

  // Show correct upload area
  const isJoiner = tool === 'joiner';
  document.getElementById('uploadArea').style.display      = isJoiner ? 'none' : 'block';
  document.getElementById('multiUploadArea').style.display = isJoiner ? 'block' : 'none';

  if (isJoiner) renderFileList();

  // Show correct controls
  showCtrl(tool);
}

function showCtrl(tool) {
  ['ctrlSep','ctrlPitch','ctrlTempo','ctrlCutter','ctrlJoiner','ctrlNoise'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  });
  const map = { splitter:'ctrlSep', pitch:'ctrlPitch', tempo:'ctrlTempo', cutter:'ctrlCutter', joiner:'ctrlJoiner', noise:'ctrlNoise' };
  if (map[tool]) document.getElementById(map[tool]).style.display = 'block';
  // vocal uses 2-stem forced, no extra control needed
}

// ── FILE HANDLING ─────────────────────────────────────────
function setFile(f) {
  currentFile = f;
  hideErr();
  const dz = document.getElementById('dropZone');
  dz.querySelector('.uz-title').textContent = f.name;
  dz.querySelector('.uz-sub').textContent   = `${(f.size/1048576).toFixed(1)} MB · ${f.name.split('.').pop().toUpperCase()}`;
  document.getElementById('ctrlArea').style.display = 'block';
  if (currentTool === 'cutter') loadCutPreview(f);
}

function renderFileList() {
  const c = document.getElementById('fileList');
  c.innerHTML = multiFiles.map((f, i) => `
    <div class="mfi">
      <div class="mfi-num">${i + 1}</div>
      <span class="mfi-name">${f.name}</span>
      <span class="mfi-size">${(f.size/1048576).toFixed(1)} MB</span>
      <button class="mfi-rm" onclick="removeFile(${i})">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    </div>`).join('');
  if (multiFiles.length >= 2) document.getElementById('ctrlArea').style.display = 'block';
}

function removeFile(i) { multiFiles.splice(i, 1); renderFileList(); }

// ── CUT WAVEFORM PREVIEW ──────────────────────────────────
function loadCutPreview(f) {
  const reader = new FileReader();
  reader.onload = e => {
    const tmp = new (window.AudioContext || window.webkitAudioContext)();
    tmp.decodeAudioData(e.target.result.slice(0)).then(buf => {
      cutDur = buf.duration;
      document.getElementById('cutEnd').value = cutDur.toFixed(1);
      drawCutWave(buf); updateCutOverlay();
    }).catch(() => {});
  };
  reader.readAsArrayBuffer(f);
}

function drawCutWave(buf) {
  const cv = document.getElementById('cutCanvas');
  const wr = document.getElementById('cutWrap');
  cv.width = wr.clientWidth; cv.height = 90;
  const ctx = cv.getContext('2d'), W = cv.width, H = cv.height, mid = H / 2;
  const data = buf.getChannelData(0), step = Math.ceil(data.length / W);
  ctx.clearRect(0, 0, W, H);
  for (let x = 0; x < W; x++) {
    let mx = 0;
    for (let i = 0; i < step; i++) { const v = Math.abs(data[Math.min(x*step+i, data.length-1)]); if (v>mx) mx=v; }
    const h = Math.max(1, mx * mid * 1.7);
    ctx.fillStyle = '#6366f1'; ctx.globalAlpha = 0.7;
    ctx.fillRect(x, mid - h, 1, h * 2);
  }
  ctx.globalAlpha = 1;
  document.getElementById('wfStartTime').textContent = fmt(0);
  document.getElementById('wfEndTime').textContent   = fmt(cutDur);
}

function updateCutOverlay() {
  if (!cutDur) return;
  const s  = parseFloat(document.getElementById('cutStart').value) || 0;
  const e  = parseFloat(document.getElementById('cutEnd').value)   || cutDur;
  const W  = document.getElementById('cutCanvas').width || document.getElementById('cutWrap').clientWidth;
  const ol = document.getElementById('cutSel');
  ol.style.left  = (s / cutDur * W) + 'px';
  ol.style.width = ((e - s) / cutDur * W) + 'px';
  ol.style.display = 'block';
}

// ── SUBMIT ────────────────────────────────────────────────
async function submitJob() {
  if (currentTool === 'joiner' && multiFiles.length < 2) { showErr('Please add at least 2 files.'); return; }
  if (currentTool !== 'joiner' && !currentFile) { showErr('Please choose a file first.'); return; }

  hideErr();
  showSection('proc');

  const fname = currentFile ? currentFile.name : 'audio';
  document.getElementById('procFN').textContent = fname;
  document.getElementById('procFM').textContent = currentFile
    ? `${(currentFile.size/1048576).toFixed(1)} MB · ${fname.split('.').pop().toUpperCase()}`
    : `${multiFiles.length} files`;

  const order = getStemOrder();
  buildStemProg(order);

  try {
    let jid;
    const fd = new FormData();

    if (currentTool === 'vocal') {
      fd.append('file', currentFile); fd.append('mode', 2);
      jid = (await post('/api/separate', fd)).job_id;
    } else if (currentTool === 'splitter') {
      fd.append('file', currentFile); fd.append('mode', sepMode);
      jid = (await post('/api/separate', fd)).job_id;
    } else if (currentTool === 'pitch') {
      fd.append('file', currentFile); fd.append('semitones', document.getElementById('pitchSlider').value);
      jid = (await post('/api/pitch', fd)).job_id;
    } else if (currentTool === 'tempo') {
      fd.append('file', currentFile); fd.append('rate', document.getElementById('tempoSlider').value);
      jid = (await post('/api/tempo', fd)).job_id;
    } else if (currentTool === 'key') {
      fd.append('file', currentFile);
      jid = (await post('/api/key', fd)).job_id;
    } else if (currentTool === 'bpm') {
      fd.append('file', currentFile);
      jid = (await post('/api/bpm', fd)).job_id;
    } else if (currentTool === 'cutter') {
      fd.append('file', currentFile);
      fd.append('start',    document.getElementById('cutStart').value || 0);
      fd.append('end',      document.getElementById('cutEnd').value   || cutDur);
      fd.append('fade_in',  document.getElementById('fadeIn').value   || 0);
      fd.append('fade_out', document.getElementById('fadeOut').value  || 0);
      jid = (await post('/api/cut', fd)).job_id;
    } else if (currentTool === 'joiner') {
      multiFiles.forEach(f => fd.append('files', f));
      fd.append('crossfade', document.getElementById('cfSlider').value || 2);
      jid = (await post('/api/join', fd)).job_id;
    } else if (currentTool === 'noise') {
      fd.append('file', currentFile);
      fd.append('strength', document.getElementById('noiseStrength').value || 0.85);
      jid = (await post('/api/noise', fd)).job_id;
    }

    currentJid = jid;
    startPoll();
  } catch (e) {
    showErr('Upload failed: ' + e.message);
    showSection('upload');
  }
}

async function submitYoutube() {
  const url = document.getElementById('ytUrl').value.trim();
  if (!url) return;
  hideErr();
  showSection('proc');
  document.getElementById('procFN').textContent = 'YouTube audio';
  document.getElementById('procFM').textContent = url.slice(0, 50);
  buildStemProg(getStemOrder());
  try {
    const d = await postJSON('/api/youtube', { url, mode: sepMode });
    currentJid = d.job_id;
    startPoll();
  } catch (e) {
    showErr('YouTube download failed: ' + e.message);
    showSection('upload');
  }
}

// ── POLLING ───────────────────────────────────────────────
function startPoll() {
  lastProg = 0;
  pollTimer = setInterval(async () => {
    try {
      const d = await (await fetch('/api/status/' + currentJid)).json();
      updateProcUI(d);
      if (d.status === 'done')  { clearInterval(pollTimer); setTimeout(() => showResult(d), 400); }
      if (d.status === 'error') { clearInterval(pollTimer); showErr('Error: ' + (d.message || 'Unknown')); showSection('upload'); }
    } catch (e) { console.warn(e); }
  }, 600);
}

function updateProcUI(d) {
  const p = Math.max(lastProg, d.progress || 0); lastProg = p;
  document.getElementById('procBar').style.width = p + '%';
  document.getElementById('procPct').textContent = Math.floor(p) + '%';
  document.getElementById('procMsg').textContent = d.message || '...';
  document.getElementById('procStage').textContent = (d.message || 'PROCESSING').toUpperCase();

  const done = d.stem_names || [];
  done.forEach(s => {
    const el = document.getElementById('sp-' + s);
    const st = document.getElementById('spst-' + s);
    if (el) { el.classList.add('done', 'on'); if (st) st.textContent = '✓ Done'; }
  });
  document.querySelectorAll('.sp-item').forEach((el, i, arr) => {
    if (!el.classList.contains('done') && p >= (i / arr.length) * 85) el.classList.add('on');
  });
}

// ── RESULTS ───────────────────────────────────────────────
async function showResult(d) {
  showSection('result');
  if (d.tool === 'key') { renderKey(d.result, d.filename); return; }
  if (d.tool === 'bpm') { renderBpm(d.result, d.filename); return; }

  const isMulti = (d.stem_names || []).length > 1;
  if (isMulti) await renderMixer(d);
  else         await renderSingle(d);
}

async function renderMixer(d) {
  const ra = document.getElementById('resultArea');
  stemOrder = d.stem_names || [];
  stemBufs = {}; gainMap = {};

  ra.innerHTML = `
    <div class="res-top">
      <div><div class="res-title">${d.filename || 'audio'}</div><div class="res-meta">${stemOrder.length} stems · ${fmt(d.duration||0)}</div></div>
      <div class="res-acts">
        <button class="btn-sm btn-ghost" onclick="newJob()">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 .49-4.89"/></svg>New
        </button>
        <button class="btn-sm btn-solid" onclick="dlAll()">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>Download All
        </button>
      </div>
    </div>
    <div class="tracks" id="trackList"></div>
    <div class="transport">
      <div class="t-btns">
        <button class="t-btn" onclick="skipBack()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="19 20 9 12 19 4 19 20"/><line x1="5" y1="19" x2="5" y2="5"/></svg></button>
        <button class="t-btn play" id="playBtn" onclick="togglePlay()"><svg id="playIco" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg></button>
        <button class="t-btn" onclick="skip10()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 4 15 12 5 20 5 4"/><line x1="19" y1="5" x2="19" y2="19"/></svg></button>
      </div>
      <div class="t-time" id="tTime">0:00</div>
      <div class="t-prog" id="tProg" onclick="masterSeek(event)"><div class="t-fill" id="tFill"></div></div>
      <div class="t-end" id="tEnd">${fmt(d.duration||0)}</div>
    </div>`;

  actx = new (window.AudioContext || window.webkitAudioContext)();
  mgain = actx.createGain(); mgain.connect(actx.destination);
  playDur = d.duration || 0;

  await Promise.all(stemOrder.map(async s => {
    try {
      const buf = await actx.decodeAudioData(await (await fetch(`/api/stream/${currentJid}/${s}`)).arrayBuffer());
      stemBufs[s] = buf;
      if (!playDur) playDur = buf.duration;
      const g = actx.createGain(); g.connect(mgain); gainMap[s] = g;
    } catch(e) { console.warn(s, e); }
  }));

  document.getElementById('tEnd').textContent = fmt(playDur);
  buildTracks();
}

function buildTracks() {
  const c = document.getElementById('trackList');
  c.innerHTML = ''; mutedSet.clear(); soloStem = null;
  stemOrder.forEach(s => {
    const m = STEM_META[s] || { l:s, e:'🎵', c:'#6366f1' };
    const div = document.createElement('div');
    div.className = 'track'; div.id = 'trk-' + s;
    div.innerHTML = `
      <div class="trk-info">
        <div class="trk-color" style="background:${m.c}"></div>
        <div>
          <div class="trk-name">${m.e} ${m.l}</div>
          <div class="trk-btns">
            <button class="trk-btn" id="mb-${s}" onclick="togMute('${s}')" title="Mute">M</button>
            <button class="trk-btn" id="sb-${s}" onclick="togSolo('${s}')" title="Solo">S</button>
          </div>
        </div>
      </div>
      <div class="wf-wrap" id="wfw-${s}" onclick="stemSeek(event,'${s}')">
        <canvas class="wf-cv" id="wfc-${s}"></canvas>
        <div class="ph" id="ph-${s}"></div>
      </div>
      <div class="trk-ctrl">
        <div class="vol-row">
          <span class="vi"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg></span>
          <input type="range" class="vs" min="0" max="1" step="0.01" value="1" oninput="setVol('${s}',this.value)">
        </div>
        <a class="dl-btn" href="/api/download/${currentJid}/${s}" download="${(currentFile?.name||'audio').replace(/\.[^.]+$/,'')}_${s}.wav" onclick="toast('Downloading ${m.l}...')">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          DOWNLOAD
        </a>
      </div>`;
    c.appendChild(div);
    requestAnimationFrame(() => drawWf(s, m.c));
  });
}

function drawWf(s, col) {
  const cv = document.getElementById('wfc-' + s); if (!cv) return;
  const wr = cv.parentElement; cv.width = wr.clientWidth; cv.height = wr.clientHeight;
  const ctx = cv.getContext('2d'), W = cv.width, H = cv.height, mid = H / 2;
  ctx.clearRect(0, 0, W, H);
  ctx.strokeStyle = 'rgba(255,255,255,.04)'; ctx.beginPath(); ctx.moveTo(0,mid); ctx.lineTo(W,mid); ctx.stroke();
  const buf = stemBufs[s];
  if (!buf) { drawFallbackWf(ctx, W, H, mid, col, s.charCodeAt(0)); return; }
  const data = buf.getChannelData(0), step = Math.ceil(data.length / W);
  for (let x = 0; x < W; x++) {
    let mx = 0;
    for (let i = 0; i < step; i++) { const v = Math.abs(data[Math.min(x*step+i, data.length-1)]); if (v>mx) mx=v; }
    const h = Math.max(1, mx * mid * 1.65);
    const g = ctx.createLinearGradient(0, mid-h, 0, mid+h);
    g.addColorStop(0, col+'99'); g.addColorStop(.5, col+'ff'); g.addColorStop(1, col+'99');
    ctx.fillStyle = g; ctx.fillRect(x, mid-h, 1, h*2);
  }
}

function drawFallbackWf(ctx, W, H, mid, col, seed) {
  for (let x = 0; x < W; x++) {
    const h = Math.abs(Math.sin(x/W*55+seed)*.5 + Math.sin(x/W*13+seed*3)*.3) * mid * .8;
    ctx.fillStyle = col; ctx.fillRect(x, mid-h, 1, h*2);
  }
}

async function renderSingle(d) {
  const ra = document.getElementById('resultArea');
  const stem = d.stem_names?.[0] || 'output';
  const fname = (currentFile?.name || 'audio').replace(/\.[^.]+$/, '');
  ra.innerHTML = `
    <div class="single-result">
      <div class="sr-wf" id="srWf" onclick="srSeek(event)">
        <canvas id="srCv"></canvas><div class="sr-ph" id="srPh"></div>
      </div>
      <div class="transport" style="margin-top:12px">
        <div class="t-btns">
          <button class="t-btn" onclick="skipBack()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="19 20 9 12 19 4 19 20"/><line x1="5" y1="19" x2="5" y2="5"/></svg></button>
          <button class="t-btn play" id="playBtn" onclick="togglePlay()"><svg id="playIco" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg></button>
        </div>
        <div class="t-time" id="tTime">0:00</div>
        <div class="t-prog" id="tProg" onclick="masterSeek(event)"><div class="t-fill" id="tFill"></div></div>
        <div class="t-end" id="tEnd">${fmt(d.duration||0)}</div>
      </div>
      <a class="dl-big" href="/api/download/${currentJid}/${stem}" download="${fname}_${stem}.wav" onclick="toast('Downloading...')">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
        Download ${fname}_${stem}.wav
      </a>
      <div style="text-align:center;margin-top:12px">
        <button class="btn-sm btn-ghost" onclick="newJob()">Process Another File</button>
      </div>
    </div>`;

  actx = new (window.AudioContext || window.webkitAudioContext)();
  mgain = actx.createGain(); mgain.connect(actx.destination);
  try {
    const buf = await actx.decodeAudioData(await (await fetch(`/api/stream/${currentJid}/${stem}`)).arrayBuffer());
    stemBufs = { _s: buf }; stemOrder = ['_s']; playDur = buf.duration;
    const g = actx.createGain(); g.connect(mgain); gainMap = { _s: g };
    document.getElementById('tEnd').textContent = fmt(playDur);
    // draw
    const cv = document.getElementById('srCv');
    const wr = document.getElementById('srWf');
    cv.width = wr.clientWidth; cv.height = wr.clientHeight;
    const ctx = cv.getContext('2d'), W = cv.width, H = cv.height, mid = H/2;
    const data = buf.getChannelData(0), step = Math.ceil(data.length/W);
    ctx.clearRect(0,0,W,H);
    for (let x=0;x<W;x++) {
      let mx=0; for (let i=0;i<step;i++){const v=Math.abs(data[Math.min(x*step+i,data.length-1)]);if(v>mx)mx=v;}
      const h=Math.max(1,mx*mid*1.65);
      ctx.fillStyle='#6366f1'; ctx.globalAlpha=.8; ctx.fillRect(x,mid-h,1,h*2);
    }
    ctx.globalAlpha=1;
  } catch(e) { console.warn(e); }
}

function renderKey(r, fname) {
  document.getElementById('resultArea').innerHTML = `
    <div class="analysis-result">
      <div class="ar-main">${r.key} ${r.mode==='major'?'♩':'♪'}</div>
      <div class="ar-label">${r.display} · ${fname||''}</div>
      <div class="ar-grid">
        <div class="ar-stat"><div class="ar-stat-val">${r.key}</div><div class="ar-stat-lbl">Root Note</div></div>
        <div class="ar-stat"><div class="ar-stat-val" style="text-transform:capitalize">${r.mode}</div><div class="ar-stat-lbl">Scale</div></div>
        <div class="ar-stat"><div class="ar-stat-val">${r.confidence}%</div><div class="ar-stat-lbl">Confidence</div></div>
      </div>
      <div class="conf-wrap">
        <div class="conf-lbl">Confidence</div>
        <div class="conf-bar-bg"><div class="conf-bar" id="confBar" style="width:0%"></div></div>
      </div>
      <div style="margin:20px 0 10px;font-size:.78rem;color:var(--tx2)">Other likely keys:</div>
      <div class="ar-alts">${r.alternatives.map(a=>`<div class="ar-alt">${a.key} ${a.mode} <span>${(a.score*100).toFixed(0)}%</span></div>`).join('')}</div>
      <div style="margin-top:24px"><button class="btn-sm btn-ghost" onclick="newJob()">Analyze Another</button></div>
    </div>`;
  setTimeout(() => { const b=document.getElementById('confBar'); if(b) b.style.width=r.confidence+'%'; }, 100);
}

function renderBpm(r, fname) {
  document.getElementById('resultArea').innerHTML = `
    <div class="analysis-result">
      <div class="ar-main">${r.bpm}</div>
      <div class="ar-label">BPM · ${fname||''}</div>
      <div class="ar-grid">
        <div class="ar-stat"><div class="ar-stat-val">${r.bpm}</div><div class="ar-stat-lbl">Primary BPM</div></div>
        <div class="ar-stat"><div class="ar-stat-val">${r.half_bpm}</div><div class="ar-stat-lbl">Half Time</div></div>
        <div class="ar-stat"><div class="ar-stat-val">${r.double_bpm}</div><div class="ar-stat-lbl">Double Time</div></div>
        <div class="ar-stat"><div class="ar-stat-val">${r.beat_count}</div><div class="ar-stat-lbl">Total Beats</div></div>
        <div class="ar-stat"><div class="ar-stat-val">${fmt(r.duration)}</div><div class="ar-stat-lbl">Duration</div></div>
      </div>
      <div style="margin-top:24px"><button class="btn-sm btn-ghost" onclick="newJob()">Analyze Another</button></div>
    </div>`;
}

// ── PLAYBACK ──────────────────────────────────────────────
function togglePlay() {
  if (!actx) return;
  if (actx.state === 'suspended') actx.resume();
  playing ? pauseAudio() : playAudio();
}
function playAudio() {
  playSrcs.forEach(s => { try { s.stop(); } catch(e){} });
  playSrcs = [];
  const srcs = [];
  stemOrder.forEach(s => {
    if (!stemBufs[s] || !gainMap[s]) return;
    const n = actx.createBufferSource(); n.buffer = stemBufs[s];
    gainMap[s].gain.value = mutedSet.has(s) ? 0 : (soloStem && soloStem!==s) ? 0 : getVol(s);
    n.connect(gainMap[s]); n.start(0, pausedAt); srcs.push(n);
  });
  playSrcs = srcs;
  startedAt = actx.currentTime - pausedAt; playing = true;
  const pi = document.getElementById('playIco');
  if (pi) pi.innerHTML = '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>';
  if (srcs[0]) srcs[0].onended = () => {
    if (playing && actx.currentTime - startedAt >= playDur - .15) {
      playing = false; pausedAt = 0;
      const pi2 = document.getElementById('playIco');
      if (pi2) pi2.innerHTML = '<polygon points="5 3 19 12 5 21 5 3"/>';
    }
  };
  cancelAnimationFrame(raf); raf = requestAnimationFrame(tick);
}
function pauseAudio() {
  pausedAt = actx.currentTime - startedAt;
  playSrcs.forEach(s => { try { s.stop(); } catch(e){} }); playSrcs = [];
  playing = false; cancelAnimationFrame(raf);
  const pi = document.getElementById('playIco');
  if (pi) pi.innerHTML = '<polygon points="5 3 19 12 5 21 5 3"/>';
}
function skipBack()  { if (playing) pauseAudio(); pausedAt = 0; tick(); }
function skip10()    { const w=playing; if(playing) pauseAudio(); pausedAt=Math.min(pausedAt+10,playDur-.1); if(w) playAudio(); else tick(); }
function masterSeek(e) { const r=e.currentTarget.getBoundingClientRect(),w=playing; if(playing) pauseAudio(); pausedAt=(e.clientX-r.left)/r.width*playDur; if(w) playAudio(); else tick(); }
function srSeek(e)   { const wr=document.getElementById('srWf'),r=wr.getBoundingClientRect(),w=playing; if(playing) pauseAudio(); pausedAt=(e.clientX-r.left)/r.width*playDur; if(w) playAudio(); else tick(); }
function stemSeek(e,s){ const wr=document.getElementById('wfw-'+s),r=wr.getBoundingClientRect(),w=playing; if(playing) pauseAudio(); pausedAt=(e.clientX-r.left)/r.width*playDur; if(w) playAudio(); else tick(); }

function tick() {
  const t = playing ? (actx.currentTime - startedAt) : pausedAt;
  const ratio = playDur ? Math.min(t/playDur, 1) : 0;
  const tt = document.getElementById('tTime'), tf = document.getElementById('tFill');
  if (tt) tt.textContent = fmt(t);
  if (tf) tf.style.width = (ratio * 100) + '%';
  const srPh = document.getElementById('srPh'), srWf = document.getElementById('srWf');
  if (srPh && srWf) srPh.style.left = (ratio * srWf.clientWidth) + 'px';
  stemOrder.forEach(s => {
    const ph = document.getElementById('ph-'+s), wr = document.getElementById('wfw-'+s);
    if (ph && wr) ph.style.left = (ratio * wr.clientWidth) + 'px';
  });
  if (playing) raf = requestAnimationFrame(tick);
}

// ── MIXER CONTROLS ────────────────────────────────────────
function getVol(s) { return parseFloat(document.querySelector('#trk-' + s + ' input.vs')?.value || 1); }
function setVol(s,v) { if (gainMap[s] && !mutedSet.has(s) && !(soloStem && soloStem!==s)) gainMap[s].gain.value = parseFloat(v); }
function togMute(s) {
  const b=document.getElementById('mb-'+s), t=document.getElementById('trk-'+s);
  if (mutedSet.has(s)) { mutedSet.delete(s); b.classList.remove('mon'); t.classList.remove('muted'); if(gainMap[s]) gainMap[s].gain.value=getVol(s); }
  else { mutedSet.add(s); b.classList.add('mon'); t.classList.add('muted'); if(gainMap[s]) gainMap[s].gain.value=0; }
}
function togSolo(s) {
  const b = document.getElementById('sb-'+s);
  if (soloStem === s) {
    soloStem=null; b.classList.remove('son');
    stemOrder.forEach(k => { document.getElementById('trk-'+k).style.opacity=''; if(gainMap[k]) gainMap[k].gain.value=getVol(k); });
  } else {
    if (soloStem) document.getElementById('sb-'+soloStem)?.classList.remove('son');
    soloStem=s; b.classList.add('son');
    stemOrder.forEach(k => { document.getElementById('trk-'+k).style.opacity=k===s?'1':'0.3'; if(gainMap[k]) gainMap[k].gain.value=k===s?getVol(k):0; });
  }
}
async function dlAll() {
  for (const s of stemOrder) {
    if (s === '_s') continue;
    const a = document.createElement('a');
    a.href = `/api/download/${currentJid}/${s}`;
    a.download = `${(currentFile?.name||'audio').replace(/\.[^.]+$/,'')}_${s}.wav`;
    a.click();
    await new Promise(r => setTimeout(r, 380));
  }
  toast('Downloading all stems...');
}

// ── HELPERS ───────────────────────────────────────────────
function getStemOrder() {
  if (currentTool === 'vocal') return ['vocals','instrumental'];
  if (currentTool === 'splitter') return (STEM_ORDERS.splitter[sepMode] || []);
  if (['key','bpm'].includes(currentTool)) return [];
  return ['output'];
}
function buildStemProg(names) {
  const c = document.getElementById('stemProg'); c.innerHTML = '';
  names.forEach(s => {
    const m = STEM_META[s] || { l:s, e:'🎵', c:'#6366f1' };
    const d = document.createElement('div'); d.className='sp-item'; d.id='sp-'+s;
    d.innerHTML=`<span class="sp-dot" style="background:${m.c}"></span><span>${m.e} ${m.l}</span><span class="sp-st" id="spst-${s}">Waiting...</span>`;
    c.appendChild(d);
  });
}
function showSection(s) {
  document.getElementById('uploadArea').style.display      = s==='upload'&&currentTool!=='joiner' ? 'block' : 'none';
  document.getElementById('multiUploadArea').style.display = s==='upload'&&currentTool==='joiner' ? 'block' : 'none';
  document.getElementById('ctrlArea').style.display        = s==='upload' ? 'block' : 'none';
  document.getElementById('procArea').style.display        = s==='proc'   ? 'block' : 'none';
  document.getElementById('resultArea').style.display      = s==='result' ? 'block' : 'none';
  if (s !== 'upload') hideErr();
}
function resetWorkspace() {
  if (playing) pauseAudio();
  if (pollTimer) clearInterval(pollTimer);
  if (currentJid) fetch('/api/cleanup/' + currentJid, { method:'DELETE' }).catch(()=>{});
  currentJid=null; currentFile=null; cutDur=0; lastProg=0; sepMode=2;
  stemBufs={}; gainMap={}; stemOrder=[]; mutedSet.clear(); soloStem=null; pausedAt=0;
  multiFiles=[];
  const fi=document.getElementById('fi'); if(fi) fi.value='';
  document.getElementById('ctrlArea').style.display   = 'none';
  document.getElementById('procArea').style.display   = 'none';
  document.getElementById('resultArea').style.display = 'none';
  hideErr();
  const dz=document.getElementById('dropZone');
  if(dz){dz.querySelector('.uz-title').textContent='Drop your audio file here';dz.querySelector('.uz-sub').textContent='or click to browse';}
}
function newJob() { resetWorkspace(); showSection('upload'); openTool(currentTool); }
function showErr(m) { const e=document.getElementById('errBox'); if(e){e.style.display='block';e.textContent=m;} }
function hideErr()  { const e=document.getElementById('errBox'); if(e) e.style.display='none'; }
function fmt(s) { s=Math.max(0,s||0); return Math.floor(s/60)+':'+Math.floor(s%60).toString().padStart(2,'0'); }
function toast(m) { const t=document.getElementById('toast'); t.textContent=m; t.classList.add('show'); setTimeout(()=>t.classList.remove('show'),2600); }
function setTempo(v) { document.getElementById('tempoSlider').value=v; document.getElementById('tempoVal').textContent=v+'%'; }

async function post(url, fd) {
  const r = await fetch(url, { method:'POST', body: fd });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || 'Request failed');
  return d;
}
async function postJSON(url, body) {
  const r = await fetch(url, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || 'Request failed');
  return d;
}
