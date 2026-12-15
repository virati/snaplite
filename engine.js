// Pixel pipeline for snaplite. No DOM access, so it runs in the browser and in node.
//
// Geometry (rotate, straighten, crop) is done by the caller with a canvas, using
// frame() below for the maths. Then, per pixel:
// lens blur -> structure/sharpening -> ambience -> tone (white balance, brightness, contrast,
// shadows/highlights, fade, curves) -> saturation -> filter -> vignette -> grain.
(function (root) {
'use strict';

const IDENTITY = () => [[0, 0], [1, 1]];
const isIdentity = pts => !pts || (pts.length === 2 && pts[0][0] === 0 && pts[0][1] === 0 && pts[1][0] === 1 && pts[1][1] === 1);

// Filters are a saturation factor plus per-channel curves; vig/grain are added
// on top of the user's own vignette and grain, scaled by filter strength.
const FILTERS = [
  { id: 'none', name: 'None' },
  { id: 'gold', name: 'Gold', sat: 1.1, vig: 0.15, grain: 0.12,
    r: [[0, 0.02], [0.5, 0.56], [1, 1]], g: [[0, 0.01], [0.5, 0.52], [1, 0.97]], b: [[0, 0.04], [0.5, 0.44], [1, 0.86]] },
  { id: 'instant', name: 'Instant', sat: 0.85, vig: 0.25, grain: 0.08,
    r: [[0, 0.10], [0.25, 0.30], [0.75, 0.82], [1, 0.97]], g: [[0, 0.08], [0.5, 0.53], [1, 0.95]], b: [[0, 0.14], [0.5, 0.50], [1, 0.84]] },
  { id: 'seventies', name: 'Seventies', sat: 0.8, vig: 0.3, grain: 0.2,
    r: [[0, 0.12], [0.5, 0.60], [1, 0.98]], g: [[0, 0.08], [0.5, 0.52], [1, 0.90]], b: [[0, 0.10], [0.5, 0.40], [1, 0.72]] },
  { id: 'faded', name: 'Faded Print', sat: 0.6, vig: 0.1, grain: 0.15,
    r: [[0, 0.16], [0.5, 0.55], [1, 0.92]], g: [[0, 0.15], [0.5, 0.54], [1, 0.91]], b: [[0, 0.18], [0.5, 0.53], [1, 0.88]] },
  { id: 'disposable', name: 'Disposable', sat: 1.15, vig: 0.4, grain: 0.25,
    r: [[0, 0.03], [0.3, 0.27], [0.7, 0.80], [1, 1]], g: [[0, 0.04], [0.3, 0.29], [0.7, 0.78], [1, 0.99]], b: [[0, 0.08], [0.3, 0.30], [0.7, 0.72], [1, 0.93]] },
  { id: 'super8', name: 'Super 8', sat: 0.9, vig: 0.5, grain: 0.35,
    r: [[0, 0.08], [0.5, 0.58], [1, 1]], g: [[0, 0.05], [0.5, 0.50], [1, 0.93]], b: [[0, 0.02], [0.5, 0.38], [1, 0.78]] },
  { id: 'expired', name: 'Expired', sat: 0.75, vig: 0.2, grain: 0.3,
    r: [[0, 0.06], [0.5, 0.46], [1, 0.90]], g: [[0, 0.10], [0.5, 0.53], [1, 0.95]], b: [[0, 0.14], [0.5, 0.55], [1, 0.93]] },
  { id: 'cross', name: 'Cross Process', sat: 1.25, vig: 0.2, grain: 0.1,
    r: [[0, 0], [0.25, 0.18], [0.75, 0.86], [1, 1]], g: [[0, 0], [0.25, 0.22], [0.75, 0.84], [1, 0.98]], b: [[0, 0.12], [0.5, 0.46], [1, 0.80]] },
  { id: 'sepia', name: 'Sepia', sat: 0, vig: 0.3, grain: 0.2,
    r: [[0, 0.08], [0.5, 0.60], [1, 1]], g: [[0, 0.05], [0.5, 0.50], [1, 0.94]], b: [[0, 0.03], [0.5, 0.38], [1, 0.80]] },
  { id: 'noir', name: 'Noir', sat: 0, vig: 0.35, grain: 0.3,
    r: [[0, 0], [0.25, 0.16], [0.75, 0.86], [1, 1]], g: [[0, 0], [0.25, 0.16], [0.75, 0.86], [1, 1]], b: [[0, 0], [0.25, 0.16], [0.75, 0.86], [1, 1]] },
  { id: 'cyano', name: 'Cyanotype', sat: 0, vig: 0.2, grain: 0.15,
    r: [[0, 0.04], [0.5, 0.36], [1, 0.90]], g: [[0, 0.10], [0.5, 0.50], [1, 0.96]], b: [[0, 0.20], [0.5, 0.62], [1, 1]] },
];

function defaults() {
  return {
    // rot: quarter turns clockwise. angle: straighten, in degrees. crop is
    // normalised to the straightened frame (see frame()).
    geom: { rot: 0, flip: false, angle: 0, aspect: 'free', crop: { x: 0, y: 0, w: 1, h: 1 } },
    detail: { structure: 0, sharpening: 0 },
    basic: { brightness: 0, contrast: 0, saturation: 0, ambience: 0, highlights: 0, shadows: 0,
             warmth: 0, tint: 0, fade: 0, vignette: 0 },
    curves: { rgb: IDENTITY(), lum: IDENTITY(), r: IDENTITY(), g: IDENTITY(), b: IDENTITY() },
    blur: { amount: 0, shape: 'radial', aperture: 'circle', cx: 0.5, cy: 0.5, size: 30, transition: 30, aspect: 0, angle: 0, bokeh: 30, catsEye: 0 },
    grain: { amount: 0, size: 30 },
    filter: { id: 'none', strength: 100 },
  };
}

const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v);

// Monotone cubic (Fritsch-Carlson) through sorted [x, y] points in 0..1.
// Returns 256 samples in 0..1; flat outside the first and last point.
function curveLUT(pts) {
  const n = pts.length, lut = new Float32Array(256);
  if (n < 2) { lut.fill(n ? pts[0][1] : 0); return lut; }
  const dx = [], m = [], t = new Array(n);
  for (let i = 0; i < n - 1; i++) {
    dx[i] = (pts[i + 1][0] - pts[i][0]) || 1e-6;
    m[i] = (pts[i + 1][1] - pts[i][1]) / dx[i];
  }
  t[0] = m[0]; t[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) { t[i] = 0; t[i + 1] = 0; continue; }
    const a = t[i] / m[i], b = t[i + 1] / m[i], s = a * a + b * b;
    if (s > 9) { const k = 3 / Math.sqrt(s); t[i] = k * a * m[i]; t[i + 1] = k * b * m[i]; }
  }
  let seg = 0;
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    if (x <= pts[0][0]) { lut[i] = clamp01(pts[0][1]); continue; }
    if (x >= pts[n - 1][0]) { lut[i] = clamp01(pts[n - 1][1]); continue; }
    while (x > pts[seg + 1][0]) seg++;
    const h = dx[seg], u = (x - pts[seg][0]) / h, u2 = u * u, u3 = u2 * u;
    lut[i] = clamp01((2 * u3 - 3 * u2 + 1) * pts[seg][1] + (u3 - 2 * u2 + u) * h * t[seg] +
                     (-2 * u3 + 3 * u2) * pts[seg + 1][1] + (u3 - u2) * h * t[seg + 1]);
  }
  return lut;
}

// Everything that is a pure per-channel function, folded into one table per
// channel. Output values are 0..255.
function toneLUTs(st) {
  const b = st.basic;
  const warmth = b.warmth / 100, tint = b.tint / 100;
  const gains = [(1 + 0.2 * warmth) * (1 + 0.05 * tint), 1 - 0.15 * tint, (1 - 0.2 * warmth) * (1 + 0.05 * tint)];
  const gamma = Math.pow(2, -b.brightness / 100);
  const contrast = Math.pow(2, b.contrast / 100 * 1.2);
  const sh = b.shadows / 100, hi = b.highlights / 100, fade = b.fade / 100;
  // The asymmetric scales keep the shadow/highlight bumps monotone.
  const shK = sh * (sh > 0 ? 1.5 : 0.9), hiK = hi * (hi > 0 ? 0.9 : 1.5);
  const master = curveLUT(st.curves.rgb);
  const chans = [curveLUT(st.curves.r), curveLUT(st.curves.g), curveLUT(st.curves.b)];
  return chans.map((chan, c) => {
    const lut = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      let x = clamp01(i / 255 * gains[c]);
      x = Math.pow(x, gamma);
      x = clamp01((x - 0.5) * contrast + 0.5);
      x += shK * x * (1 - x) * (1 - x);
      x += hiK * x * x * (1 - x);
      x = fade * 0.15 + x * (1 - fade * 0.25);
      x = master[Math.round(clamp01(x) * 255)];
      lut[i] = chan[Math.round(x * 255)] * 255;
    }
    return lut;
  });
}

function filterLUTs(f) {
  if (!f._lut) {
    f._lut = [f.r, f.g, f.b].map(pts => {
      const c = curveLUT(pts);
      for (let i = 0; i < 256; i++) c[i] *= 255;
      return c;
    });
  }
  return f._lut;
}

function boxH(src, dst, w, h, r) {
  const win = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = src[row] * (r + 1);
    for (let k = 1; k <= r; k++) sum += src[row + (k < w ? k : w - 1)];
    for (let x = 0; x < w; x++) {
      dst[row + x] = sum / win;
      const add = x + r + 1, sub = x - r;
      sum += src[row + (add < w ? add : w - 1)] - src[row + (sub > 0 ? sub : 0)];
    }
  }
}

function boxV(src, dst, w, h, r) {
  const win = 2 * r + 1;
  for (let x = 0; x < w; x++) {
    let sum = src[x] * (r + 1);
    for (let k = 1; k <= r; k++) sum += src[x + (k < h ? k : h - 1) * w];
    for (let y = 0; y < h; y++) {
      dst[x + y * w] = sum / win;
      const add = y + r + 1, sub = y - r;
      sum += src[x + (add < h ? add : h - 1) * w] - src[x + (sub > 0 ? sub : 0) * w];
    }
  }
}

// Repeated box blur approximates a gaussian; result ends up back in `a`.
function boxBlur(a, tmp, w, h, r, passes) {
  for (let i = 0; i < passes; i++) { boxH(a, tmp, w, h, r); boxV(tmp, a, w, h, r); }
}

// Linear-light LUTs for optical bokeh (gamma 2.2). Using sqrt before the output
// LUT gives sub-LSB precision near black so every 0..255 value round-trips cleanly.
const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) SRGB_TO_LIN[i] = Math.pow(i / 255, 2.2);
const SQRT_TO_SRGB = new Uint8Array(4096);
for (let i = 0; i < 4096; i++) SQRT_TO_SRGB[i] = Math.round(Math.pow(i / 4095, 2 / 2.2) * 255);
const linToSrgb = v => (v <= 0 ? 0 : v >= 1 ? 255 : SQRT_TO_SRGB[(Math.sqrt(v) * 4095 + 0.5) | 0]);

const BOKEH_KERNELS = Object.create(null);

function bokehKernel(aperture, rings) {
  const key = aperture + ':' + rings;
  if (BOKEH_KERNELS[key]) return BOKEH_KERNELS[key];
  const xs = [0], ys = [0], r2s = [0], ws = [aperture === 'ring' ? 0.18 : 1];
  if (aperture === 'hex' || aperture === 'oct') {
    const sides = aperture === 'hex' ? 6 : 8;
    // Match the unit circle's area so switching aperture keeps perceived blur constant.
    const areaScale = aperture === 'hex' ? 1.0996 : 1.0539;
    const rot = aperture === 'oct' ? Math.PI / 8 : 0;
    const vx = [], vy = [];
    for (let s = 0; s < sides; s++) {
      const a = rot + s * 2 * Math.PI / sides;
      vx.push(Math.cos(a) * areaScale);
      vy.push(Math.sin(a) * areaScale);
    }
    const invA2 = 1 / (areaScale * areaScale);
    for (let j = 1; j <= rings; j++) {
      const rho = j / rings;
      for (let s = 0; s < sides; s++) {
        const s1 = (s + 1) % sides;
        for (let m = 0; m < j; m++) {
          const t = m / j;
          const kx = rho * (vx[s] + (vx[s1] - vx[s]) * t);
          const ky = rho * (vy[s] + (vy[s1] - vy[s]) * t);
          xs.push(kx); ys.push(ky); r2s.push((kx * kx + ky * ky) * invA2); ws.push(1);
        }
      }
    }
  } else {
    for (let j = 1; j <= rings; j++) {
      const rho = j / rings, cnt = 6 * j, off = (j & 1) * (Math.PI / cnt);
      const w = aperture === 'soft' ? Math.pow(1 - rho * rho * 0.88, 1.5)
              : aperture === 'ring' ? 0.18 + 1.8 * Math.pow(rho, 4) : 1;
      for (let k = 0; k < cnt; k++) {
        const a = off + k * 2 * Math.PI / cnt;
        const kx = rho * Math.cos(a), ky = rho * Math.sin(a);
        xs.push(kx); ys.push(ky); r2s.push(kx * kx + ky * ky); ws.push(w);
      }
    }
  }
  return (BOKEH_KERNELS[key] = {
    x: new Float32Array(xs), y: new Float32Array(ys),
    r2: new Float32Array(r2s), w: new Float32Array(ws),
    n: xs.length, rings,
  });
}

// HDR linear mipmap pyramid for stipple-free optical bokeh at arbitrary radii.
function buildBokehMips(src, w, h, bokeh) {
  const n = w * h, m0 = new Float32Array(n * 3);
  const boost = bokeh / 100 * 16, thresh = 0.87, invSpan = 1 / (1 - thresh);
  for (let p = 0, si = 0, di = 0; p < n; p++, si += 4, di += 3) {
    const r = src[si], g = src[si + 1], bl = src[si + 2];
    let lr = SRGB_TO_LIN[r], lg = SRGB_TO_LIN[g], lb = SRGB_TO_LIN[bl];
    if (boost > 0) {
      const mx = r > g ? (r > bl ? r : bl) : (g > bl ? g : bl);
      const peak = (0.35 * (0.299 * r + 0.587 * g + 0.114 * bl) + 0.65 * mx) / 255;
      if (peak > thresh) {
        const t = (peak - thresh) * invSpan;
        const gain = 1 + boost * t * t;
        lr *= gain; lg *= gain; lb *= gain;
      }
    }
    m0[di] = lr; m0[di + 1] = lg; m0[di + 2] = lb;
  }
  const mips = [{ data: m0, w, h, scale: 1 }];
  let prev = m0, pw = w, ph = h;
  for (let lvl = 1; lvl <= 6 && (pw > 16 || ph > 16); lvl++) {
    const mw = (pw + 1) >> 1, mh = (ph + 1) >> 1;
    const cur = new Float32Array(mw * mh * 3);
    for (let y = 0; y < mh; y++) {
      const y0 = y << 1, y1 = y0 + 1 < ph ? y0 + 1 : y0;
      const r0 = y0 * pw, r1 = y1 * pw, dstRow = y * mw;
      for (let x = 0; x < mw; x++) {
        const x0 = x << 1, x1 = x0 + 1 < pw ? x0 + 1 : x0;
        const i00 = (r0 + x0) * 3, i10 = (r0 + x1) * 3, i01 = (r1 + x0) * 3, i11 = (r1 + x1) * 3;
        const di = (dstRow + x) * 3;
        cur[di]     = (prev[i00]     + prev[i10]     + prev[i01]     + prev[i11])     * 0.25;
        cur[di + 1] = (prev[i00 + 1] + prev[i10 + 1] + prev[i01 + 1] + prev[i11 + 1]) * 0.25;
        cur[di + 2] = (prev[i00 + 2] + prev[i10 + 2] + prev[i01 + 2] + prev[i11 + 2]) * 0.25;
      }
    }
    mips.push({ data: cur, w: mw, h: mh, scale: 1 << lvl });
    prev = cur; pw = mw; ph = mh;
  }
  return mips;
}

// Focus region radii (in units of the image's shorter side) and radial ellipse
// axes (ex, ey), preserving area across aspect changes.
function blurGeometry(b) {
  const inner = b.size / 100 * 0.6;
  const ex = b.shape === 'radial' ? Math.pow(2.5, (b.aspect || 0) / 200) : 1;
  return { inner, outer: inner + 0.02 + b.transition / 100 * 0.6, ex, ey: 1 / ex };
}

function bokehGather(mips, w, h, ds, kern, b, maxRad, skipAbove, catsScale) {
  const gw = Math.max(1, Math.ceil(w / ds)), gh = Math.max(1, Math.ceil(h / ds));
  const buf = new Float32Array(gw * gh * 3);
  const { inner, outer, ex, ey } = blurGeometry(b);
  const invSpan = 1 / (outer - inner), invEx = 1 / ex, invEy = 1 / ey;
  const S = Math.min(w, h), invS = 1 / S;
  const cxPx = b.cx * w, cyPx = b.cy * h;
  const ang = (b.angle || 0) * Math.PI / 180, sn = Math.sin(ang), cs = Math.cos(ang);
  const radial = b.shape === 'radial';
  const maxLvl = mips.length - 1;
  const kxA = kern.x, kyA = kern.y, kr2A = kern.r2, kwA = kern.w, kn = kern.n, rings = kern.rings;
  const halfW = w * 0.5, halfH = h * 0.5, invHalfDiag = 1 / Math.hypot(halfW, halfH);
  // Base mip used to fill skipped pixels so bilinear upsampling never reads black.
  const baseLvl = Math.min(maxLvl, ds <= 1 ? 0 : Math.floor(Math.log2(ds)));
  const bm = mips[baseLvl], bmData = bm.data, bmW = bm.w, bmW1 = bmW - 1, bmH1 = bm.h - 1, bmInvS = 1 / bm.scale;

  for (let gy = 0; gy < gh; gy++) {
    const fy = Math.min(h - 0.5, (gy + 0.5) * ds);
    const py = (fy - cyPx) * invS;
    const ny = (fy - halfH) * invHalfDiag * catsScale;
    const dstRow = gy * gw;
    for (let gx = 0; gx < gw; gx++) {
      const fx = Math.min(w - 0.5, (gx + 0.5) * ds);
      const px = (fx - cxPx) * invS;
      let d;
      if (radial) {
        const lx = (px * cs + py * sn) * invEx;
        const ly = (-px * sn + py * cs) * invEy;
        d = Math.sqrt(lx * lx + ly * ly);
      } else {
        d = Math.abs(py * cs - px * sn);
      }
      const u = clamp01((d - inner) * invSpan);
      const tP = u * u * (3 - 2 * u);
      const rP = tP * maxRad;
      const di = (dstRow + gx) * 3;

      if (rP <= 0.01 || (skipAbove > 0 && rP > skipAbove)) {
        let bx = fx * bmInvS - 0.5, by = fy * bmInvS - 0.5;
        if (bx < 0) bx = 0; else if (bx > bmW1) bx = bmW1;
        if (by < 0) by = 0; else if (by > bmH1) by = bmH1;
        const bi = ((by + 0.5 | 0) * bmW + (bx + 0.5 | 0)) * 3;
        buf[di] = bmData[bi]; buf[di + 1] = bmData[bi + 1]; buf[di + 2] = bmData[bi + 2];
        continue;
      }

      // Pick the mip level whose texel size matches the tap spacing so tiny
      // point lights (stars/speculars) integrate smoothly with zero stippling.
      const dr = rP / rings;
      const lvl = dr <= 1.35 ? 0 : Math.min(maxLvl, Math.floor(Math.log2(dr / 0.72)));
      const mip = mips[lvl], mData = mip.data, mw = mip.w, mw1 = mw - 1, mh1 = mip.h - 1, invScale = 1 / mip.scale;

      const nx = (fx - halfW) * invHalfDiag * catsScale;
      const lim = catsScale > 0 ? 1 - (nx * nx + ny * ny) : 2;

      let ar = 0, ag = 0, ab = 0, wSum = 0;
      for (let k = 0; k < kn; k++) {
        const kx = kxA[k], ky = kyA[k];
        let wt = kwA[k];
        if (catsScale > 0) {
          const dot = kx * nx + ky * ny;
          const margin = lim - kr2A[k] - (dot < 0 ? -dot : dot) * 2;
          if (margin <= 0) continue;
          if (margin < 0.14) wt *= margin / 0.14;
        }
        const sx = fx + kx * rP, sy = fy + ky * rP;

        let mx = sx * invScale - 0.5, my = sy * invScale - 0.5;
        if (mx < 0) mx = 0; else if (mx > mw1) mx = mw1;
        if (my < 0) my = 0; else if (my > mh1) my = mh1;
        const x0 = mx | 0, y0 = my | 0;
        const x1 = x0 < mw1 ? x0 + 1 : mw1, y1 = y0 < mh1 ? y0 + 1 : mh1;
        const tx = mx - x0, ty = my - y0;
        const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
        const i00 = (y0 * mw + x0) * 3, i10 = (y0 * mw + x1) * 3;
        const i01 = (y1 * mw + x0) * 3, i11 = (y1 * mw + x1) * 3;

        ar += (mData[i00]     * w00 + mData[i10]     * w10 + mData[i01]     * w01 + mData[i11]     * w11) * wt;
        ag += (mData[i00 + 1] * w00 + mData[i10 + 1] * w10 + mData[i01 + 1] * w01 + mData[i11 + 1] * w11) * wt;
        ab += (mData[i00 + 2] * w00 + mData[i10 + 2] * w10 + mData[i01 + 2] * w01 + mData[i11 + 2] * w11) * wt;
        wSum += wt;
      }
      const invW = 1 / wSum;
      buf[di] = ar * invW; buf[di + 1] = ag * invW; buf[di + 2] = ab * invW;
    }
  }
  return { data: buf, w: gw, h: gh, ds };
}

function lensBlur(src, w, h, b, cache, out) {
  const n = w * h;
  if (!out || out.length !== n * 4) out = new Uint8ClampedArray(n * 4);
  const bokeh = b.bokeh == null ? 30 : b.bokeh;
  const aperture = b.aperture || 'circle';
  const catsScale = (b.catsEye || 0) / 100 * 0.62;
  const maxRad = b.amount / 100 * 0.032 * Math.max(w, h);
  if (maxRad < 0.25) { out.set(src); return out; }

  // Cache the HDR linear mipmap pyramid so dragging focus/size/aperture stays interactive.
  const mipKey = w + 'x' + h + ':' + bokeh;
  let mips;
  if (!cache || cache.bokehMipKey !== mipKey) {
    mips = buildBokehMips(src, w, h, bokeh);
    if (cache) { cache.bokehMips = mips; cache.bokehMipKey = mipKey; }
  } else {
    mips = cache.bokehMips;
  }

  const { inner, outer, ex, ey } = blurGeometry(b);
  const invSpan = 1 / (outer - inner), invEx = 1 / ex, invEy = 1 / ey;
  const S = Math.min(w, h), invS = 1 / S;
  const cxPx = b.cx * w, cyPx = b.cy * h;
  const ang = (b.angle || 0) * Math.PI / 180, sn = Math.sin(ang), cs = Math.cos(ang);
  const radial = b.shape === 'radial';

  const dsC = n <= 200000 ? 1 : maxRad <= 14 ? 2 : Math.min(8, Math.max(2, Math.round(maxRad / 8.5)));
  const ringsC = maxRad <= 8 ? 3 : aperture === 'ring' ? 5 : 4;
  const coarse = bokehGather(mips, w, h, dsC, bokehKernel(aperture, ringsC), b, maxRad, 0, catsScale);

  // When coarse is below half-res, run a fast half-res fine tier only across the
  // narrow near-focus transition strip so small radii stay razor smooth.
  const twoTier = dsC > 2;
  const rSplit = dsC * 3.2, rMid = rSplit * 0.5;
  const fine = twoTier ? bokehGather(mips, w, h, 2, bokehKernel(aperture, 3), b, maxRad, rSplit * 1.15, catsScale) : null;

  const cData = coarse.data, cW = coarse.w, cW1 = cW - 1, cH1 = coarse.h - 1, cInv = 1 / dsC;
  const fData = fine ? fine.data : null, fW = fine ? fine.w : 0, fW1 = fW - 1, fH1 = fine ? fine.h - 1 : 0;
  const nearBlend = twoTier ? 2.5 : dsC * 1.25;

  for (let y = 0, i = 0; y < h; y++) {
    const fy = y + 0.5, py = (fy - cyPx) * invS;
    let cy = fy * cInv - 0.5;
    if (cy < 0) cy = 0; else if (cy > cH1) cy = cH1;
    const cy0 = cy | 0, cy1 = cy0 < cH1 ? cy0 + 1 : cH1, cty = cy - cy0;
    let fy2 = fy * 0.5 - 0.5;
    if (twoTier) { if (fy2 < 0) fy2 = 0; else if (fy2 > fH1) fy2 = fH1; }
    const fy0 = fy2 | 0, fy1 = fy0 < fH1 ? fy0 + 1 : fH1, fty = fy2 - fy0;

    for (let x = 0; x < w; x++, i += 4) {
      const fx = x + 0.5, px = (fx - cxPx) * invS;
      let d;
      if (radial) {
        const lx = (px * cs + py * sn) * invEx, ly = (-px * sn + py * cs) * invEy;
        d = Math.sqrt(lx * lx + ly * ly);
      } else {
        d = Math.abs(py * cs - px * sn);
      }
      const u = clamp01((d - inner) * invSpan);
      const t = u * u * (3 - 2 * u);
      const rP = t * maxRad;

      if (rP <= 0.01) {
        out[i] = src[i]; out[i + 1] = src[i + 1]; out[i + 2] = src[i + 2]; out[i + 3] = src[i + 3];
        continue;
      }

      let lr, lg, lb;
      if (twoTier && rP < rSplit) {
        let fx2 = fx * 0.5 - 0.5;
        if (fx2 < 0) fx2 = 0; else if (fx2 > fW1) fx2 = fW1;
        const fx0 = fx2 | 0, fx1 = fx0 < fW1 ? fx0 + 1 : fW1, ftx = fx2 - fx0;
        const fw00 = (1 - ftx) * (1 - fty), fw10 = ftx * (1 - fty), fw01 = (1 - ftx) * fty, fw11 = ftx * fty;
        const fi00 = (fy0 * fW + fx0) * 3, fi10 = (fy0 * fW + fx1) * 3, fi01 = (fy1 * fW + fx0) * 3, fi11 = (fy1 * fW + fx1) * 3;
        lr = fData[fi00]     * fw00 + fData[fi10]     * fw10 + fData[fi01]     * fw01 + fData[fi11]     * fw11;
        lg = fData[fi00 + 1] * fw00 + fData[fi10 + 1] * fw10 + fData[fi01 + 1] * fw01 + fData[fi11 + 1] * fw11;
        lb = fData[fi00 + 2] * fw00 + fData[fi10 + 2] * fw10 + fData[fi01 + 2] * fw01 + fData[fi11 + 2] * fw11;

        if (rP > rMid) {
          let cx = fx * cInv - 0.5;
          if (cx < 0) cx = 0; else if (cx > cW1) cx = cW1;
          const cx0 = cx | 0, cx1 = cx0 < cW1 ? cx0 + 1 : cW1, ctx = cx - cx0;
          const cw00 = (1 - ctx) * (1 - cty), cw10 = ctx * (1 - cty), cw01 = (1 - ctx) * cty, cw11 = ctx * cty;
          const ci00 = (cy0 * cW + cx0) * 3, ci10 = (cy0 * cW + cx1) * 3, ci01 = (cy1 * cW + cx0) * 3, ci11 = (cy1 * cW + cx1) * 3;
          const cr = cData[ci00]     * cw00 + cData[ci10]     * cw10 + cData[ci01]     * cw01 + cData[ci11]     * cw11;
          const cg = cData[ci00 + 1] * cw00 + cData[ci10 + 1] * cw10 + cData[ci01 + 1] * cw01 + cData[ci11 + 1] * cw11;
          const cb = cData[ci00 + 2] * cw00 + cData[ci10 + 2] * cw10 + cData[ci01 + 2] * cw01 + cData[ci11 + 2] * cw11;
          const m = (rP - rMid) / (rSplit - rMid), ms = m * m * (3 - 2 * m);
          lr += (cr - lr) * ms; lg += (cg - lg) * ms; lb += (cb - lb) * ms;
        }
      } else {
        let cx = fx * cInv - 0.5;
        if (cx < 0) cx = 0; else if (cx > cW1) cx = cW1;
        const cx0 = cx | 0, cx1 = cx0 < cW1 ? cx0 + 1 : cW1, ctx = cx - cx0;
        const cw00 = (1 - ctx) * (1 - cty), cw10 = ctx * (1 - cty), cw01 = (1 - ctx) * cty, cw11 = ctx * cty;
        const ci00 = (cy0 * cW + cx0) * 3, ci10 = (cy0 * cW + cx1) * 3, ci01 = (cy1 * cW + cx0) * 3, ci11 = (cy1 * cW + cx1) * 3;
        lr = cData[ci00]     * cw00 + cData[ci10]     * cw10 + cData[ci01]     * cw01 + cData[ci11]     * cw11;
        lg = cData[ci00 + 1] * cw00 + cData[ci10 + 1] * cw10 + cData[ci01 + 1] * cw01 + cData[ci11 + 1] * cw11;
        lb = cData[ci00 + 2] * cw00 + cData[ci10 + 2] * cw10 + cData[ci01 + 2] * cw01 + cData[ci11 + 2] * cw11;
      }

      if (rP < nearBlend) {
        const a = rP / nearBlend, as = a * a * (3 - 2 * a);
        const sr = SRGB_TO_LIN[src[i]], sg = SRGB_TO_LIN[src[i + 1]], sb = SRGB_TO_LIN[src[i + 2]];
        lr = sr + (lr - sr) * as; lg = sg + (lg - sg) * as; lb = sb + (lb - sb) * as;
      }

      out[i] = linToSrgb(lr); out[i + 1] = linToSrgb(lg); out[i + 2] = linToSrgb(lb); out[i + 3] = src[i + 3];
    }
  }
  return out;
}

// Heavily blurred luminance, used by ambience to tell bright regions from dark.
function blurredLuma(src, w, h) {
  const n = w * h, a = new Uint16Array(n), tmp = new Uint16Array(n);
  for (let p = 0, i = 0; p < n; p++, i += 4) a[p] = (0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2]) * 256;
  boxBlur(a, tmp, w, h, Math.max(1, Math.round(0.06 * Math.max(w, h))), 2);
  const out = new Uint8Array(n);
  for (let p = 0; p < n; p++) out[p] = a[p] >> 8;
  return out;
}

// Luminance minus its blur at radius r, scaled by 64: the detail at that scale.
function detailMap(base, w, h, r) {
  const n = w * h, a = new Uint16Array(n), tmp = new Uint16Array(n), out = new Int16Array(n);
  for (let p = 0, i = 0; p < n; p++, i += 4) out[p] = a[p] = (0.299 * base[i] + 0.587 * base[i + 1] + 0.114 * base[i + 2]) * 64;
  boxBlur(a, tmp, w, h, r, 2);
  for (let p = 0; p < n; p++) out[p] -= a[p];
  return out;
}

// Size of the image after quarter turns (W, H) and of the frame left after
// straightening (fw, fh): the largest upright rectangle of the same shape that
// fits inside the tilted image.
function frame(sw, sh, geom) {
  const W = geom.rot % 2 ? sh : sw, H = geom.rot % 2 ? sw : sh;
  const a = Math.abs(geom.angle) * Math.PI / 180;
  let k = 1;
  if (a > 0) {
    const c = Math.cos(a), s = Math.sin(a);
    // The last factor trims a pixel so no antialiased edge shows in the corners.
    k = Math.min(W / (W * c + H * s), H / (W * s + H * c)) * (1 - 2 / Math.min(W, H));
  }
  return { W, H, fw: W * k, fh: H * k };
}

// Grain cell size in pixels, proportional to the image so preview and export match.
function grainCell(size, w, h) {
  return Math.max(1, (0.4 + size / 100 * 2.6) * Math.max(w, h) / 1600);
}

function makeGrain(w, h, cell) {
  const out = new Int8Array(w * h);
  let s = 0x9e3779b9;
  const rnd = () => {
    s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const g = () => (rnd() + rnd() + rnd() - 1.5) * 84.6;
  if (cell <= 1.05) {
    for (let p = 0; p < out.length; p++) out[p] = g();
    return out;
  }
  const gw = Math.ceil(w / cell) + 2, gh = Math.ceil(h / cell) + 2, grid = new Float32Array(gw * gh);
  // Interpolation averages the noise down, so overdrive the grid a little.
  for (let i = 0; i < grid.length; i++) grid[i] = g() * 1.4;
  for (let y = 0, p = 0; y < h; y++) {
    const fy = y / cell, y0 = fy | 0, ty = fy - y0;
    for (let x = 0; x < w; x++, p++) {
      const fx = x / cell, x0 = fx | 0, tx = fx - x0, q = y0 * gw + x0;
      const top = grid[q] + (grid[q + 1] - grid[q]) * tx;
      const bot = grid[q + gw] + (grid[q + gw + 1] - grid[q + gw]) * tx;
      const v = top + (bot - top) * ty;
      out[p] = v < -127 ? -127 : v > 127 ? 127 : v;
    }
  }
  return out;
}

const filterById = id => FILTERS.find(f => f.id === id) || FILTERS[0];

// Renders `state` applied to src (RGBA bytes) into out. `cache` is any object
// that lives as long as src does; it holds the expensive intermediate buffers.
// out may be the same array as src.
function process(src, w, h, st, cache, out) {
  const b = st.basic;
  const fl = filterById(st.filter.id), fk = fl.id === 'none' ? 0 : st.filter.strength / 100;

  const amb = b.ambience / 100;
  if (amb !== 0 && !cache.luma) cache.luma = blurredLuma(src, w, h);
  const luma = cache.luma, ambK = amb * 0.9 * 2 / 255;

  let base = src;
  if (st.blur.amount > 0) {
    const key = JSON.stringify(st.blur);
    if (cache.blurKey !== key) { cache.blurBuf = lensBlur(src, w, h, st.blur, cache, cache.blurBuf); cache.blurKey = key; }
    base = cache.blurBuf;
  }

  const baseKey = base === src ? 'src' : cache.blurKey;
  const long = Math.max(w, h);
  let sharp = null, struct = null;
  if (st.detail.sharpening > 0) {
    if (cache.sharpKey !== baseKey) { cache.sharp = detailMap(base, w, h, Math.max(1, Math.round(long / 1600))); cache.sharpKey = baseKey; }
    sharp = cache.sharp;
  }
  if (st.detail.structure !== 0) {
    if (cache.structKey !== baseKey) { cache.struct = detailMap(base, w, h, Math.max(2, Math.round(long * 0.012))); cache.structKey = baseKey; }
    struct = cache.struct;
  }
  const sharpK = st.detail.sharpening / 100 * 1.5 / 64, structK = st.detail.structure / 100 / 64;

  const grainAmt = st.grain.amount / 100 + (fl.grain || 0) * fk;
  let noise = null;
  if (grainAmt > 0) {
    const cell = grainCell(st.grain.size, w, h), key = cell.toFixed(2);
    if (cache.grainKey !== key) { cache.grain = makeGrain(w, h, cell); cache.grainKey = key; }
    noise = cache.grain;
  }
  const grainK = grainAmt * 0.6;

  const [lr, lg, lb] = toneLUTs(st);
  const lumPts = st.curves && st.curves.lum;
  let lum = null;
  if (!isIdentity(lumPts)) {
    lum = curveLUT(lumPts);
    for (let i = 0; i < 256; i++) lum[i] *= 255;
  }
  const s = b.saturation / 100;
  const sat = Math.max(0, (1 + s) * (1 + 0.3 * amb));
  const filt = fk > 0;
  const [fr, fg, fb] = filt ? filterLUTs(fl) : [];
  const fsat = filt ? fl.sat : 1;

  const vig = b.vignette / 100 * 0.75 + (fl.vig || 0) * fk;
  const vx2 = new Float32Array(w);
  for (let x = 0; x < w; x++) { const v = (x + 0.5) / w * 2 - 1; vx2[x] = v * v; }

  for (let y = 0, p = 0, i = 0; y < h; y++) {
    const vy = (y + 0.5) / h * 2 - 1, vy2 = vy * vy;
    for (let x = 0; x < w; x++, p++, i += 4) {
      let r = base[i], g = base[i + 1], bl = base[i + 2];
      const alpha = base[i + 3];

      if (sharp || struct) {
        const d = (sharp ? sharp[p] * sharpK : 0) + (struct ? struct[p] * structK : 0);
        r += d; g += d; bl += d;
        r = r < 0 ? 0 : r > 255 ? 255 : r; g = g < 0 ? 0 : g > 255 ? 255 : g; bl = bl < 0 ? 0 : bl > 255 ? 255 : bl;
      }

      if (amb !== 0) {
        // Lift where the neighbourhood is dark, pull down where it is bright.
        const d = (127.5 - luma[p]) / 255 * ambK;
        r += d * r * (255 - r); g += d * g * (255 - g); bl += d * bl * (255 - bl);
      }

      r = lr[(r + 0.5) | 0]; g = lg[(g + 0.5) | 0]; bl = lb[(bl + 0.5) | 0];

      if (lum) {
        // Luminosity blend (SetLum + ClipColor): shift luma to the curve's target
        // and pull out-of-gamut channels back toward it, preserving hue and luma.
        const l = 0.299 * r + 0.587 * g + 0.114 * bl;
        const lc = l < 0 ? 0 : l > 255 ? 255 : l, li = lc | 0;
        const lNew = li === 255 ? lum[255] : lum[li] + (lum[li + 1] - lum[li]) * (lc - li);
        const d = lNew - l;
        r += d; g += d; bl += d;
        const mn = r < g ? (r < bl ? r : bl) : (g < bl ? g : bl);
        const mx = r > g ? (r > bl ? r : bl) : (g > bl ? g : bl);
        if (mn < 0) {
          const k = lNew / (lNew - mn);
          r = lNew + (r - lNew) * k; g = lNew + (g - lNew) * k; bl = lNew + (bl - lNew) * k;
        } else if (mx > 255) {
          const k = (255 - lNew) / (mx - lNew);
          r = lNew + (r - lNew) * k; g = lNew + (g - lNew) * k; bl = lNew + (bl - lNew) * k;
        }
      }

      if (sat !== 1) {
        const l = 0.299 * r + 0.587 * g + 0.114 * bl;
        r = l + (r - l) * sat; g = l + (g - l) * sat; bl = l + (bl - l) * sat;
      }

      if (filt) {
        let r2 = r, g2 = g, b2 = bl;
        if (fsat !== 1) {
          const l = 0.299 * r + 0.587 * g + 0.114 * bl;
          r2 = l + (r - l) * fsat; g2 = l + (g - l) * fsat; b2 = l + (bl - l) * fsat;
        }
        r2 = fr[r2 < 0 ? 0 : r2 > 255 ? 255 : (r2 + 0.5) | 0];
        g2 = fg[g2 < 0 ? 0 : g2 > 255 ? 255 : (g2 + 0.5) | 0];
        b2 = fb[b2 < 0 ? 0 : b2 > 255 ? 255 : (b2 + 0.5) | 0];
        r += (r2 - r) * fk; g += (g2 - g) * fk; bl += (b2 - bl) * fk;
      }

      if (vig !== 0) {
        const t = clamp01((vx2[x] + vy2 - 0.3) / 1.5);
        const m = 1 - vig * t * t * (3 - 2 * t);
        r *= m; g *= m; bl *= m;
      }

      if (noise) {
        // Strongest in the midtones, like film.
        const l = clamp01((0.299 * r + 0.587 * g + 0.114 * bl) / 255);
        const a = noise[p] * grainK * (0.35 + 2.6 * l * (1 - l));
        r += a; g += a; bl += a;
      }

      out[i] = r; out[i + 1] = g; out[i + 2] = bl; out[i + 3] = alpha;
    }
  }
  return out;
}

function histogram(src) {
  const lum = new Uint32Array(256);
  const hist = { rgb: lum, lum, r: new Uint32Array(256), g: new Uint32Array(256), b: new Uint32Array(256) };
  for (let i = 0; i < src.length; i += 4) {
    hist.r[src[i]]++; hist.g[src[i + 1]]++; hist.b[src[i + 2]]++;
    lum[(0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2] + 0.5) | 0]++;
  }
  return hist;
}

const Engine = { FILTERS, defaults, curveLUT, blurGeometry, frame, process, histogram };
if (typeof module !== 'undefined' && module.exports) module.exports = Engine;
else root.Engine = Engine;
})(typeof self !== 'undefined' ? self : this);
