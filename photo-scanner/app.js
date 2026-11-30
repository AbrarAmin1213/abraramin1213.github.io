/* Photo Scanner demo — camera, live outline, capture, corner adjust, flatten + enhance. */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const MAX_SIDE = 3600;        // full-res processing cap (keeps iPhone Safari well inside its memory)
  const LIVE_W = 480;           // live detection runs on a frame this wide
  const STEADY_FRAMES = 7;      // ~1 s of a stable outline before auto-capture

  let cv = null, stream = null, track = null, loopOn = false, busyDetect = false;
  let liveQuad = null, steady = 0, lastSeen = 0, autoOn = true, capturing = false;
  let full = null;              // captured image (canvas), up to MAX_SIDE
  let quad = null, autoQuad = null, adjusted = false;
  let flatMat = null, results = {}, mode = 'gentle';

  // ── OpenCV loading ───────────────────────────────────────────────────────
  const cvReady = new Promise(resolve => {
    const t0 = Date.now();
    const check = () => {
      const g = window.cv;
      if (g && typeof g.then === 'function' && !g.Mat) { g.then(m => { delete m.then; window.cv = m; }); }
      if (g && g.Mat) { cv = g; $('loadState').textContent = 'Scanner ready'; return resolve(g); }
      $('loadState').textContent = Date.now() - t0 > 8000 ? 'Loading scanner… (first load is ~10 MB)' : 'Loading scanner…';
      setTimeout(check, 150);
    };
    check();
  });

  // ── Helpers ──────────────────────────────────────────────────────────────
  function show(id) { document.querySelectorAll('.screen').forEach(s => s.classList.toggle('on', s.id === id)); }
  function busy(on, text) { $('busy').classList.toggle('on', on); if (text) $('busyText').textContent = text; }
  let toastT;
  function toast(msg, ms) { const t = $('toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(toastT); toastT = setTimeout(() => t.style.display = 'none', ms || 3500); }
  const frame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 20)));
  const scaleQuad = (q, s) => q.map(p => ({ x: p.x * s, y: p.y * s }));
  const quadDiff = (a, b, size) => Math.max(...a.map((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y))) / size;
  function defaultQuad(w, h) { const m = 0.12; return [{ x: w * m, y: h * m }, { x: w * (1 - m), y: h * m }, { x: w * (1 - m), y: h * (1 - m) }, { x: w * m, y: h * (1 - m) }]; }

  // ── Camera ───────────────────────────────────────────────────────────────
  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('This browser can’t open the camera here. Try Safari or Chrome, or upload a photo.', 6000); return;
    }
    show('live'); setStatus('', 'Starting camera…');
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } }
      });
    } catch (e) {
      show('home');
      toast(e && e.name === 'NotAllowedError' ? 'Camera permission was denied. Allow it in your browser settings, or upload a photo.' : 'Couldn’t start the camera (' + (e && e.name || 'error') + '). You can upload a photo instead.', 7000);
      return;
    }
    track = stream.getVideoTracks()[0];
    try { await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch (_) {}
    const v = $('video'); v.srcObject = stream; await v.play().catch(() => {});
    await new Promise(r => v.videoWidth ? r() : v.addEventListener('loadedmetadata', r, { once: true }));
    $('resChip').textContent = v.videoWidth + '×' + v.videoHeight;
    liveQuad = null; steady = 0; capturing = false;
    await cvReady;
    loopOn = true; liveLoop();
  }

  function stopCamera() {
    loopOn = false;
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = null; track = null;
    const ov = $('overlay'); ov.getContext('2d').clearRect(0, 0, ov.width, ov.height);
  }

  function setStatus(cls, text) { const s = $('status'); s.className = 'chip' + (cls ? ' ' + cls : ''); s.lastElementChild.textContent = text; }

  // ── Live detection loop ──────────────────────────────────────────────────
  const small = document.createElement('canvas');
  function liveLoop() {
    if (!loopOn) return;
    const v = $('video');
    if (!busyDetect && v.videoWidth && !capturing) {
      busyDetect = true;
      const s = LIVE_W / v.videoWidth;
      small.width = LIVE_W; small.height = Math.round(v.videoHeight * s);
      const ctx = small.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(v, 0, 0, small.width, small.height);
      let found = null;
      try {
        const m = cv.imread(small);
        const r = ScannerCore.detect(cv, m);
        m.delete();
        if (r) found = scaleQuad(r.quad, 1 / s);           // video pixels
      } catch (e) { console.warn(e); }
      const diag = Math.hypot(v.videoWidth, v.videoHeight);
      if (found) {
        lastSeen = performance.now();
        if (liveQuad && quadDiff(found, liveQuad, diag) < 0.035) {
          liveQuad = liveQuad.map((p, i) => ({ x: p.x * 0.55 + found[i].x * 0.45, y: p.y * 0.55 + found[i].y * 0.45 }));
          steady++;
        } else { liveQuad = found; steady = 0; }
      } else if (performance.now() - lastSeen > 600) { liveQuad = null; steady = 0; }
      drawOverlay();
      if (liveQuad && steady >= STEADY_FRAMES) setStatus('steady', autoOn ? 'Hold still…' : 'Found it — tap to capture');
      else if (liveQuad) setStatus('found', 'Photo found — hold steady');
      else setStatus('', 'Looking for a photo…');
      if (autoOn && liveQuad && steady >= STEADY_FRAMES + 3) capture();
      busyDetect = false;
    }
    setTimeout(() => requestAnimationFrame(liveLoop), 60);
  }

  // Map video pixels to the on-screen (object-fit: cover) video.
  function coverMap() {
    const v = $('video'), ov = $('overlay'), dpr = window.devicePixelRatio || 1;
    const cw = ov.clientWidth, ch = ov.clientHeight;
    if (ov.width !== Math.round(cw * dpr)) { ov.width = Math.round(cw * dpr); ov.height = Math.round(ch * dpr); }
    const sc = Math.max(cw / v.videoWidth, ch / v.videoHeight);
    const ox = (cw - v.videoWidth * sc) / 2, oy = (ch - v.videoHeight * sc) / 2;
    return p => ({ x: (p.x * sc + ox) * dpr, y: (p.y * sc + oy) * dpr });
  }

  function drawOverlay() {
    const ov = $('overlay'), ctx = ov.getContext('2d'), map = coverMap();
    ctx.clearRect(0, 0, ov.width, ov.height);
    if (!liveQuad) return;
    const q = liveQuad.map(map), ok = steady >= STEADY_FRAMES, col = ok ? '#4cc38a' : '#e9a23b';
    const dpr = window.devicePixelRatio || 1;
    ctx.beginPath(); q.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)); ctx.closePath();
    ctx.fillStyle = ok ? 'rgba(76,195,138,.18)' : 'rgba(233,162,59,.14)'; ctx.fill();
    ctx.lineWidth = 3 * dpr; ctx.strokeStyle = col; ctx.lineJoin = 'round'; ctx.stroke();
    ctx.fillStyle = col; q.forEach(p => { ctx.beginPath(); ctx.arc(p.x, p.y, 7 * dpr, 0, Math.PI * 2); ctx.fill(); });
  }

  // ── Capture ──────────────────────────────────────────────────────────────
  async function capture() {
    if (capturing) return;
    capturing = true;
    const v = $('video');
    const live = liveQuad ? liveQuad.slice() : null, vw = v.videoWidth, vh = v.videoHeight;
    if (navigator.vibrate) navigator.vibrate(30);
    busy(true, 'Capturing…');
    let src = null, how = 'video frame';
    // Highest resolution: a real still photo where the browser supports it (Chrome on Android).
    if (typeof ImageCapture !== 'undefined' && track) {
      try {
        const ic = new ImageCapture(track);
        const blob = await Promise.race([ic.takePhoto(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000))]);
        src = await createImageBitmap(blob); how = 'still photo';
      } catch (e) { console.warn('takePhoto failed, using video frame', e); }
    }
    if (!src) { src = document.createElement('canvas'); src.width = vw; src.height = vh; src.getContext('2d').drawImage(v, 0, 0); }
    stopCamera();
    const fallback = live && Math.abs(src.width / src.height - vw / vh) < 0.02 ? scaleQuad(live, src.width / vw) : null;
    await useImage(src, how, fallback);
    capturing = false;
  }

  async function fromFile(file) {
    if (!file) return;
    stopCamera();
    busy(true, 'Opening photo…');
    let bmp = null;
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch (_) {
      bmp = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = URL.createObjectURL(file); });
    }
    await useImage(bmp, 'uploaded file', null);
  }

  // Put the image in a capped canvas, find the photo again at higher detail, go to corner check.
  async function useImage(src, how, fallbackQuad) {
    await cvReady; await frame();
    const w0 = src.width || src.naturalWidth, h0 = src.height || src.naturalHeight;
    const s = Math.min(1, MAX_SIDE / Math.max(w0, h0));
    full = document.createElement('canvas');
    full.width = Math.round(w0 * s); full.height = Math.round(h0 * s);
    full.getContext('2d').drawImage(src, 0, 0, full.width, full.height);
    full.dataset.how = how; full.dataset.orig = w0 + '×' + h0;
    if (src.close) try { src.close(); } catch (_) {}

    const dw = 640, ds = dw / full.width, d = document.createElement('canvas');
    d.width = dw; d.height = Math.round(full.height * ds);
    d.getContext('2d').drawImage(full, 0, 0, d.width, d.height);
    let found = null;
    try { const m = cv.imread(d); const r = ScannerCore.detect(cv, m); m.delete(); if (r) found = scaleQuad(r.quad, 1 / ds); } catch (e) { console.warn(e); }
    autoQuad = found || (fallbackQuad ? fallbackQuad.map(p => ({ ...p })) : defaultQuad(full.width, full.height));
    quad = autoQuad.map(p => ({ ...p })); adjusted = false;
    $('adjHint').textContent = found ? 'Drag a corner if it isn’t on the photo’s edge.' : 'Couldn’t find the edges automatically — drag the four corners onto the photo.';
    busy(false); show('adjust'); drawAdjust();
  }

  // ── Corner adjust ────────────────────────────────────────────────────────
  let adjMap = null, drag = -1;
  function drawAdjust() {
    const c = $('adjCanvas'), st = $('adjStage'), dpr = window.devicePixelRatio || 1;
    const cw = st.clientWidth, ch = st.clientHeight;
    c.width = Math.round(cw * dpr); c.height = Math.round(ch * dpr);
    const sc = Math.min(cw / full.width, ch / full.height), ox = (cw - full.width * sc) / 2, oy = (ch - full.height * sc) / 2;
    adjMap = { sc, ox, oy, dpr };
    const ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(full, ox, oy, full.width * sc, full.height * sc);
    const q = quad.map(p => ({ x: p.x * sc + ox, y: p.y * sc + oy }));
    // dim outside the quad
    ctx.save(); ctx.beginPath(); ctx.rect(ox, oy, full.width * sc, full.height * sc);
    q.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)); ctx.closePath();
    ctx.fillStyle = 'rgba(0,0,0,.45)'; ctx.fill('evenodd'); ctx.restore();
    ctx.beginPath(); q.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)); ctx.closePath();
    ctx.lineWidth = 2.5; ctx.strokeStyle = '#4cc38a'; ctx.stroke();
    q.forEach((p, i) => {
      ctx.beginPath(); ctx.arc(p.x, p.y, drag === i ? 16 : 12, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(76,195,138,.25)'; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = '#4cc38a'; ctx.stroke();
    });
    if (drag >= 0) drawLoupe(ctx, q[drag], quad[drag], cw);
  }

  // Magnifier above the finger so the corner can be placed precisely.
  function drawLoupe(ctx, screenP, imgP, cw) {
    const r = 54, zoom = 3, x = Math.min(Math.max(screenP.x, r + 6), cw - r - 6), y = Math.max(screenP.y - 110, r + 6);
    const srcR = r / (adjMap.sc * zoom);
    ctx.save(); ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.clip();
    ctx.fillStyle = '#000'; ctx.fillRect(x - r, y - r, r * 2, r * 2);
    ctx.drawImage(full, imgP.x - srcR, imgP.y - srcR, srcR * 2, srcR * 2, x - r, y - r, r * 2, r * 2);
    ctx.restore();
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.lineWidth = 3; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.beginPath(); ctx.moveTo(x - 9, y); ctx.lineTo(x + 9, y); ctx.moveTo(x, y - 9); ctx.lineTo(x, y + 9); ctx.lineWidth = 2; ctx.strokeStyle = '#4cc38a'; ctx.stroke();
  }

  function stagePoint(e) { const rc = $('adjStage').getBoundingClientRect(); return { x: e.clientX - rc.left, y: e.clientY - rc.top }; }
  $('adjStage').addEventListener('pointerdown', e => {
    if (!adjMap) return;
    const p = stagePoint(e);
    let best = -1, bd = 44;
    quad.forEach((q, i) => { const d = Math.hypot(q.x * adjMap.sc + adjMap.ox - p.x, q.y * adjMap.sc + adjMap.oy - p.y); if (d < bd) { bd = d; best = i; } });
    if (best >= 0) { drag = best; $('adjStage').setPointerCapture(e.pointerId); drawAdjust(); }
  });
  $('adjStage').addEventListener('pointermove', e => {
    if (drag < 0) return;
    const p = stagePoint(e);
    quad[drag] = { x: Math.max(0, Math.min(full.width, (p.x - adjMap.ox) / adjMap.sc)), y: Math.max(0, Math.min(full.height, (p.y - adjMap.oy) / adjMap.sc)) };
    adjusted = true; drawAdjust();
  });
  const endDrag = () => { if (drag >= 0) { drag = -1; drawAdjust(); } };
  $('adjStage').addEventListener('pointerup', endDrag);
  $('adjStage').addEventListener('pointercancel', endDrag);
  window.addEventListener('resize', () => { if ($('adjust').classList.contains('on')) drawAdjust(); });

  // ── Flatten + enhance ────────────────────────────────────────────────────
  async function flatten() {
    busy(true, 'Flattening and restoring…'); await frame();
    const t0 = performance.now();
    if (flatMat) { flatMat.delete(); flatMat = null; }
    results = {};
    const src = cv.imread(full);
    flatMat = ScannerCore.warp(cv, src, ScannerCore.orderCorners(quad), MAX_SIDE);
    src.delete();
    results.original = await matToUrl(flatMat);
    const enh = ScannerCore.enhance(cv, flatMat, { mode: 'gentle' });
    results.gentle = await matToUrl(enh); enh.delete();
    const ms = Math.round(performance.now() - t0);
    mode = 'gentle'; setMode(mode);
    $('resultMeta').textContent = `${flatMat.cols} × ${flatMat.rows} px · from a ${full.dataset.orig} ${full.dataset.how} · ${adjusted ? 'corners adjusted' : 'corners found automatically'} · ${ms} ms`;
    busy(false); show('result');
  }

  async function matToUrl(mat) {
    const c = document.createElement('canvas'); cv.imshow(c, mat);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
    return URL.createObjectURL(blob);
  }

  async function setMode(m) {
    mode = m;
    document.querySelectorAll('.seg button').forEach(b => b.classList.toggle('on', b.dataset.mode === m));
    if (!results[m] && flatMat) {
      busy(true, 'Restoring colour…'); await frame();
      const e = ScannerCore.enhance(cv, flatMat, { mode: m }); results[m] = await matToUrl(e); e.delete();
      busy(false);
    }
    $('resultImg').src = results[m];
  }

  async function save() {
    const url = results[mode]; if (!url) return;
    const blob = await (await fetch(url)).blob();
    const name = 'scan-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '-' + mode + '.jpg';
    const file = new File([blob], name, { type: 'image/jpeg' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: 'Scanned photo' }); return; }
      catch (e) { if (e && e.name === 'AbortError') return; }
    }
    const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    toast('Saved ' + name);
  }

  // ── Wiring ───────────────────────────────────────────────────────────────
  $('startBtn').onclick = startCamera;
  $('fileIn').onchange = e => { const f = e.target.files[0]; e.target.value = ''; fromFile(f); };
  $('closeLive').onclick = () => { stopCamera(); show('home'); };
  $('shutter').onclick = () => { if (!cv) { toast('Scanner is still loading…'); return; } capture(); };
  $('autoTgl').onclick = () => { autoOn = !autoOn; $('autoTgl').classList.toggle('on', autoOn); $('autoTgl').setAttribute('aria-pressed', autoOn); };
  $('retakeBtn').onclick = startCamera;
  $('resetCorners').onclick = () => { quad = autoQuad.map(p => ({ ...p })); adjusted = false; drawAdjust(); };
  $('flattenBtn').onclick = flatten;
  $('backAdj').onclick = () => { show('adjust'); drawAdjust(); };
  $('againBtn').onclick = () => { show('home'); };
  $('saveBtn').onclick = save;
  document.querySelectorAll('.seg button').forEach(b => b.onclick = () => setMode(b.dataset.mode));
  document.addEventListener('visibilitychange', () => { if (document.hidden && stream) { stopCamera(); show('home'); } });
})();
