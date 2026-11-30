/* Photo scanner core: find a printed photo's four corners, flatten it, enhance it.
 * Works on OpenCV.js Mats. Used by the page (window.ScannerCore) and by Node tests. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ScannerCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Corners in order: top-left, top-right, bottom-right, bottom-left.
  function orderCorners(pts) {
    const c = pts.reduce((a, p) => ({ x: a.x + p.x / pts.length, y: a.y + p.y / pts.length }), { x: 0, y: 0 });
    const sorted = pts.slice().sort((a, b) => Math.atan2(a.y - c.y, a.x - c.x) - Math.atan2(b.y - c.y, b.x - c.x));
    // sorted runs clockwise in image space starting from the most "left-up" angle; rotate so TL is first
    let tl = 0, best = Infinity;
    sorted.forEach((p, i) => { const s = p.x + p.y; if (s < best) { best = s; tl = i; } });
    return [0, 1, 2, 3].map(i => sorted[(tl + i) % 4]);
  }

  function polyArea(q) {
    let a = 0;
    for (let i = 0; i < q.length; i++) { const p = q[i], n = q[(i + 1) % q.length]; a += p.x * n.y - n.x * p.y; }
    return Math.abs(a) / 2;
  }

  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

  // Interior angles between 50 and 130 degrees: a photo seen at a slant, not a sliver.
  function sensibleQuad(q) {
    for (let i = 0; i < 4; i++) {
      const p = q[(i + 3) % 4], c = q[i], n = q[(i + 1) % 4];
      const v1 = { x: p.x - c.x, y: p.y - c.y }, v2 = { x: n.x - c.x, y: n.y - c.y };
      const cos = (v1.x * v2.x + v1.y * v2.y) / (Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y) + 1e-9);
      const ang = Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
      if (ang < 50 || ang > 130) return false;
    }
    return true;
  }

  function median(cv, gray) {
    const hist = new Array(256).fill(0), d = gray.data;
    for (let i = 0; i < d.length; i += 7) hist[d[i]]++;
    const total = hist.reduce((a, b) => a + b, 0);
    let acc = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= total / 2) return v; }
    return 128;
  }

  // Quads from one edge map: big contours approximated to 4 points.
  function quadsFromEdges(cv, edges, W, H, out) {
    const contours = new cv.MatVector(), hier = new cv.Mat();
    cv.findContours(edges, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    const minArea = W * H * 0.08, maxArea = W * H * 0.985;
    const list = [];
    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i);
      const a = cv.contourArea(c);
      if (a >= minArea * 0.5) list.push({ c, a }); else c.delete();
    }
    list.sort((x, y) => y.a - x.a);
    for (const { c } of list.slice(0, 8)) {
      const hull = new cv.Mat();
      cv.convexHull(c, hull, false, true);
      const peri = cv.arcLength(hull, true);
      for (const k of [0.02, 0.035, 0.05, 0.07]) {
        const approx = new cv.Mat();
        cv.approxPolyDP(hull, approx, k * peri, true);
        if (approx.rows === 4) {
          const q = [];
          for (let j = 0; j < 4; j++) q.push({ x: approx.data32S[j * 2], y: approx.data32S[j * 2 + 1] });
          const oq = orderCorners(q), area = polyArea(oq);
          if (area >= minArea && area <= maxArea && sensibleQuad(oq)) {
            // How well the hull fills the quad: a real rectangle fills ~100%.
            const fill = cv.contourArea(hull) / area;
            out.push({ quad: oq, area, fill });
          }
          approx.delete();
          break;
        }
        approx.delete();
      }
      hull.delete();
    }
    list.forEach(({ c }) => c.delete());
    contours.delete(); hier.delete();
  }

  /** Find the photo in a small RGBA Mat. Returns {quad, score} in that Mat's pixels, or null. */
  function detect(cv, rgba) {
    const W = rgba.cols, H = rgba.rows, cands = [];
    const gray = new cv.Mat(), blur = new cv.Mat(), edges = new cv.Mat();
    const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
    cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);

    const rgb = new cv.Mat(), lab = new cv.Mat();
    cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
    cv.GaussianBlur(rgb, rgb, new cv.Size(5, 5), 0);
    cv.cvtColor(rgb, lab, cv.COLOR_RGB2Lab);

    // Pass 1 — album page model: the page fills the frame's edges, so learn its colour there and
    // keep whatever differs from it. Catches prints whose edge is faint in brightness alone.
    {
      const d = lab.data, strip = Math.max(2, Math.round(Math.min(W, H) * 0.04)), samples = [[], [], []];
      for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) {
        if (x >= strip && x < W - strip && y >= strip && y < H - strip) continue;
        const i = (y * W + x) * 3; samples[0].push(d[i]); samples[1].push(d[i + 1]); samples[2].push(d[i + 2]);
      }
      const med = samples.map(s => { s.sort((a, b) => a - b); return s[s.length >> 1]; });
      const diff = new cv.Mat(H, W, cv.CV_8UC1), o = diff.data;
      for (let p = 0, i = 0; p < W * H; p++, i += 3) {
        const dl = (d[i] - med[0]) * 0.6, da = d[i + 1] - med[1], db = d[i + 2] - med[2];
        o[p] = Math.min(255, Math.sqrt(dl * dl + da * da + db * db) * 3);
      }
      const mask = new cv.Mat(), k5 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
      cv.threshold(diff, mask, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      cv.morphologyEx(mask, mask, cv.MORPH_CLOSE, k5);
      cv.morphologyEx(mask, mask, cv.MORPH_OPEN, k5);
      quadsFromEdges(cv, mask, W, H, cands);
      diff.delete(); mask.delete(); k5.delete();
    }

    // Pass 2 — edges in brightness AND colour (Lab channels).
    {
      const ch = new cv.MatVector(), acc = new cv.Mat(H, W, cv.CV_8UC1, new cv.Scalar(0)), e = new cv.Mat();
      cv.split(lab, ch);
      for (let c = 0; c < 3; c++) {
        const m = ch.get(c);
        if (c === 0) cv.Canny(m, e, 25, 75);   // fixed: low enough for faint print edges, high enough to skip paper texture
        else cv.Canny(m, e, 12, 36);
        cv.bitwise_or(acc, e, acc);
        m.delete();
      }
      cv.dilate(acc, edges, kernel);
      quadsFromEdges(cv, edges, W, H, cands);
      ch.delete(); acc.delete(); e.delete();
    }
    rgb.delete(); lab.delete();

    // Pass 3: low-contrast prints — a softer Canny.
    if (!cands.length) {
      cv.Canny(blur, edges, 8, 30);
      cv.dilate(edges, edges, kernel); cv.dilate(edges, edges, kernel);
      quadsFromEdges(cv, edges, W, H, cands);
    }

    gray.delete(); blur.delete(); edges.delete(); kernel.delete();
    if (!cands.length) return null;
    // Prefer big quads that match their outline exactly. fill < 1: the outline doesn't fill the quad;
    // fill > 1: the outline sticks out past it (the quad cut a corner off the photo). Both lose.
    cands.forEach(c => { c.score = (c.area / (W * H)) * Math.exp(-6 * Math.abs(1 - c.fill)); });
    cands.sort((a, b) => b.score - a.score);
    return { quad: cands[0].quad, score: cands[0].score, candidates: cands };
  }

  /** Flatten the quad (in src pixels) out of src. Output keeps the photo's own proportions. */
  function warp(cv, src, quad, maxSide) {
    const [tl, tr, br, bl] = quad;
    let w = Math.max(dist(tl, tr), dist(bl, br)), h = Math.max(dist(tl, bl), dist(tr, br));
    const cap = maxSide || 4000, s = Math.min(1, cap / Math.max(w, h));
    w = Math.round(w * s); h = Math.round(h * s);
    const from = cv.matFromArray(4, 1, cv.CV_32FC2, [tl.x, tl.y, tr.x, tr.y, br.x, br.y, bl.x, bl.y]);
    const to = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, w - 1, 0, w - 1, h - 1, 0, h - 1]);
    const M = cv.getPerspectiveTransform(from, to);
    const out = new cv.Mat();
    cv.warpPerspective(src, out, M, new cv.Size(w, h), cv.INTER_CUBIC, cv.BORDER_REPLICATE);
    from.delete(); to.delete(); M.delete();
    return out;
  }

  /** Enhancement for old prints. mode 'gentle' keeps the print's own tone (sepia stays sepia);
   *  'restore' neutralises colour casts and lifts contrast harder. Returns a new RGBA Mat. */
  function enhance(cv, rgba, opts) {
    const o = Object.assign({ mode: 'gentle', whiteBalance: true, contrast: true, denoise: true, sharpen: true }, opts || {});
    const strong = o.mode === 'restore';
    const wbAmount = strong ? 0.8 : 0.3, wbLo = strong ? 0.8 : 0.92, wbHi = strong ? 1.25 : 1.1;
    const claheClip = strong ? 1.8 : 1.3, claheMix = strong ? 1 : 0.5, sharpAmt = strong ? 0.55 : 0.4;
    let rgb = new cv.Mat();
    cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);

    // 1. Colour: gentle grey-world white balance (fixes yellowed / colour-cast prints), gains capped.
    if (o.whiteBalance) {
      const mean = cv.mean(rgb), avg = (mean[0] + mean[1] + mean[2]) / 3;
      const gain = [0, 1, 2].map(i => Math.max(wbLo, Math.min(wbHi, 1 + wbAmount * (avg / Math.max(1, mean[i]) - 1))));
      const ch = new cv.MatVector();
      cv.split(rgb, ch);
      for (let i = 0; i < 3; i++) { const c = ch.get(i); c.convertTo(c, -1, gain[i], 0); ch.set(i, c); c.delete(); }
      cv.merge(ch, rgb);
      ch.delete();
    }

    // 2. Denoise while keeping edges: bilateral on a capped size (it is the slow step).
    if (o.denoise) {
      const tmp = new cv.Mat();
      cv.bilateralFilter(rgb, tmp, 5, strong ? 30 : 22, 5, cv.BORDER_DEFAULT);
      rgb.delete(); rgb = tmp;
    }

    // 3. Exposure / contrast: CLAHE on lightness only, then a 0.5%/99.5% stretch.
    if (o.contrast) {
      const lab = new cv.Mat(), ch = new cv.MatVector();
      cv.cvtColor(rgb, lab, cv.COLOR_RGB2Lab);
      cv.split(lab, ch);
      const L = ch.get(0);
      const clahe = new cv.CLAHE(claheClip, new cv.Size(8, 8)), Lc = new cv.Mat();
      clahe.apply(L, Lc);
      clahe.delete();
      cv.addWeighted(Lc, claheMix, L, 1 - claheMix, 0, L);
      Lc.delete();
      // percentile stretch on L
      const hist = new Array(256).fill(0), d = L.data;
      for (let i = 0; i < d.length; i += 3) hist[d[i]]++;
      const total = hist.reduce((a, b) => a + b, 0);
      let acc = 0, lo = 0, hi = 255;
      for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > total * 0.005) { lo = v; break; } }
      acc = 0;
      for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > total * 0.005) { hi = v; break; } }
      if (hi - lo > 40) { const a = 255 / (hi - lo); L.convertTo(L, -1, a, -lo * a); }
      ch.set(0, L);
      cv.merge(ch, lab);
      cv.cvtColor(lab, rgb, cv.COLOR_Lab2RGB);
      L.delete(); ch.delete(); lab.delete();
    }

    // 4. Sharpen: unsharp mask.
    if (o.sharpen) {
      const blur = new cv.Mat();
      const sigma = Math.max(1, Math.min(rgb.cols, rgb.rows) / 900);
      cv.GaussianBlur(rgb, blur, new cv.Size(0, 0), sigma);
      cv.addWeighted(rgb, 1 + sharpAmt, blur, -sharpAmt, 0, rgb);
      blur.delete();
    }

    const out = new cv.Mat();
    cv.cvtColor(rgb, out, cv.COLOR_RGB2RGBA);
    rgb.delete();
    return out;
  }

  return { detect, warp, enhance, orderCorners, polyArea };
});
