/**
 * @fileoverview Blorp — Standalone, zero-dependency Apple-inspired liquid glass & optical refraction library.
 * Dynamically generates per-element C∞ smooth SDF displacement maps (analytical gradients +
 * 4-way quadrant symmetry + C2 quartic meniscus lip), uniform edge-to-edge backdrop blur,
 * lean SVG optical filters, smooth energy-conserving spectral dispersion, Fresnel sheen, and
 * dual-arc liquid-glass rim caustics.
 *
 * Key engineering techniques:
 * - C2 quartic meniscus bezel + calm crystal center: dramatic liquid-glass edge bend while
 *   keeping interior text razor-sharp and readable
 * - Vivid smooth spectral dispersion (0.90/0.14/0, 0.10/0.72/0.10, 0/0.14/0.90): clear prism
 *   shimmer along curved rims with soft green overlap to prevent harsh RGB triple-vision
 * - Auto-collapses 3-pass dispersion → 1 single pass when dispersion is negligible or blur >= 12px
 *   (4.5× fewer GPU filter primitives with zero visible loss)
 * - Exact `inset: 0; border-radius: inherit;` refraction layer with CSS `blur()` applied BEFORE
 *   `url(#filter)` so Chromium blurs uniformly edge-to-edge with crisp subpixel rounded corners
 * - Analytical SDF gradients + quarter-symmetry bake + reusable offscreen scratch canvas
 * - C2 quintic fBm noise baked directly into `liquid` displacement maps (zero per-frame
 *   <feTurbulence> or <feConvolveMatrix> overhead, zero alpha drift)
 * - Persistent vector dual-arc caustics SVG (mutates only gradient coords — zero innerHTML thrash,
 *   zero per-element <feGaussianBlur>)
 * - Shared bounded LRU cache for identical displacement maps across sibling buttons/cards
 * - Single demand-driven delta-time damped rAF loop (60/120/240Hz consistent, 0% CPU when idle)
 *
 * @module blorp
 * @license MIT
 */

const HAS_DOM = typeof window !== 'undefined' && typeof document !== 'undefined';
const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';

/**
 * Default configuration options tuned for authentic Apple Liquid Glass:
 * clear crystal interior, sculpted curved meniscus rim bending, delicate prism
 * dispersion along curved corners, rich backdrop saturation, and dual-arc rim glints.
 *
 * @typedef {Object} BlorpOptions
 * @property {number} [refraction=0.85] Intensity of curved glass edge warping (0 to 2).
 * @property {'lensing'|'liquid'|'ripple'} [refractionPattern='lensing'] Optical distortion geometry.
 * @property {number} [chromaticDispersion=1.25] Prismatic spectral edge dispersion strength (0 to 2).
 * @property {number} [dispersion] Alias for `chromaticDispersion`.
 * @property {number} [blur=1.5] Underlying uniform backdrop blur depth in CSS pixels.
 * @property {number} [bezelWidth=10] Thickness of the curved glossy meniscus rim in CSS pixels.
 * @property {number} [specularIntensity=0.92] Dual-arc rim catchlight intensity (0 to 1).
 * @property {number} [causticStrength=0.88] Focused caustic counter-glow intensity along curved edges (0 to 1).
 * @property {number} [curvature=28] Corner roundness (`border-radius`) in CSS pixels (use `999` for pills).
 * @property {number} [borderRadius] Alias for `curvature`.
 * @property {string} [tint='rgba(255, 255, 255, 0.09)'] CSS color overlay tint.
 * @property {number} [fresnel=0.72] Glancing-angle surface reflectance & dome sheen (0 to 1).
 * @property {boolean} [interactive=true] Enables hover optical swell and pointer-tracking specular glints.
 * @property {number} [domeCurve=0.28] Subtle center-to-edge crystal dome magnification (0 to 2).
 * @property {number} [saturation=1.5] Backdrop color saturation multiplier.
 * @property {number} [brightness=1.07] Backdrop brightness multiplier.
 * @property {number} [elevation=1.15] Ambient elevation & caustic bounce shadow depth (0 to 2.5).
 * @property {number} [lightAngle=315] Specular/caustic light source angle in degrees (0 to 360).
 * @property {number} [liquidScale=1.0] Spatial frequency multiplier for `'liquid'` and `'ripple'` patterns.
 */

/** @type {Readonly<BlorpOptions>} */
export const BlorpDefaults = Object.freeze({
  refraction: 0.85,
  refractionPattern: 'lensing',
  chromaticDispersion: 1.25,
  blur: 1.5,
  bezelWidth: 10,
  specularIntensity: 0.92,
  causticStrength: 0.88,
  curvature: 28,
  tint: 'rgba(255, 255, 255, 0.09)',
  fresnel: 0.72,
  interactive: true,
  domeCurve: 0.28,
  saturation: 1.5,
  brightness: 1.07,
  elevation: 1.15,
  lightAngle: 315,
  liquidScale: 1.0
});

const VOID_TAG_RE = /^(AREA|BASE|BR|COL|EMBED|HR|IMG|INPUT|LINK|META|PARAM|SOURCE|TRACK|WBR)$/i;
const MAP_CACHE_LIMIT = 48;

const instanceRegistry = new WeakMap();
const sharedMapCache = new Map();
let globalCounter = 0;
let baseStyleInjected = false;
let scratchCanvas = null;
let scratchCtx = null;

// Detect CPU endianness once for fast Uint32Array RGBA packing
const IS_LITTLE_ENDIAN = (() => {
  const buf = new ArrayBuffer(4);
  new Uint32Array(buf)[0] = 0x0a0b0c0d;
  return new Uint8Array(buf)[0] === 0x0d;
})();

const PREFERS_REDUCED_MOTION = HAS_DOM && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-reduced-motion: reduce)')
  : null;

/**
 * Detects whether the current browser supports Chromium's SVG filter pipeline
 * inside CSS `backdrop-filter: url(#...)`.
 *
 * @returns {boolean} True when real-time SVG backdrop refraction is supported.
 */
export function supportsLiquidRefraction() {
  if (!HAS_DOM || typeof CSS === 'undefined' || !CSS.supports) return false;
  const ua = navigator.userAgent || '';
  const isIOS =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (isIOS) return false;

  const hasBlinkBrand =
    Array.isArray(navigator.userAgentData?.brands) &&
    navigator.userAgentData.brands.some((b) =>
      /Chromium|Google Chrome|Microsoft Edge|Opera|Brave/i.test(b.brand)
    );
  const isBlinkUA =
    'chrome' in window ||
    (/\b(Chrome|Chromium|Edg|OPR|SamsungBrowser)\//.test(ua) && !/\bFirefox\//.test(ua));

  return (hasBlinkBrand || isBlinkUA) && CSS.supports('backdrop-filter', 'blur(2px)');
}

const SUPPORTS_SVG_BACKDROP = HAS_DOM ? supportsLiquidRefraction() : false;

function uid(prefix = 'blorp') {
  globalCounter += 1;
  return `${prefix}-${globalCounter}-${Math.random().toString(36).slice(2, 6)}`;
}

function clamp(val, min, max) {
  return val < min ? min : val > max ? max : val;
}

function svgEl(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const k in attrs) {
      node.setAttribute(k, String(attrs[k]));
    }
  }
  return node;
}

function packRGBA(r, g) {
  return IS_LITTLE_ENDIAN
    ? (0xff800000 | (g << 8) | r) >>> 0
    : ((r << 24) | (g << 16) | 0x000080ff) >>> 0;
}

function getScratchCanvas(mw, mh) {
  if (!scratchCanvas) {
    scratchCanvas = document.createElement('canvas');
    scratchCtx = scratchCanvas.getContext('2d', { willReadFrequently: false });
  }
  if (scratchCanvas.width !== mw) scratchCanvas.width = mw;
  if (scratchCanvas.height !== mh) scratchCanvas.height = mh;
  return { canvas: scratchCanvas, ctx: scratchCtx };
}

function lruGet(key) {
  const hit = sharedMapCache.get(key);
  if (!hit) return null;
  sharedMapCache.delete(key);
  sharedMapCache.set(key, hit);
  return hit;
}

function lruSet(key, val) {
  if (sharedMapCache.has(key)) sharedMapCache.delete(key);
  sharedMapCache.set(key, val);
  if (sharedMapCache.size > MAP_CACHE_LIMIT) {
    sharedMapCache.delete(sharedMapCache.keys().next().value);
  }
}

/**
 * Smooth spectral spread curve tuned for clearly visible prism fringes
 * along curved rims without harsh triple-ghost text separation.
 *
 * @private
 */
function computeSpectralSpread(dispersion) {
  if (dispersion <= 0.02) return 0;
  return dispersion * 0.095;
}

function shouldUseSpectralPass(opts) {
  // Collapse 3-pass dispersion → 1 pass when dispersion is negligible OR heavy blur dissolves fringes
  return opts.chromaticDispersion > 0.05 && opts.blur < 12;
}

function injectBaseStyles() {
  if (!HAS_DOM || baseStyleInjected) return;
  baseStyleInjected = true;
  if (document.querySelector('style[data-blorp-base]')) return;

  const style = document.createElement('style');
  style.setAttribute('data-blorp-base', 'true');
  style.textContent = `
    :where(blorp-ui) {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.5em;
      position: relative;
      box-sizing: border-box;
      padding: 12px 22px;
      font-family: inherit;
      font-weight: 600;
      user-select: none;
    }
  `;
  (document.head || document.documentElement).appendChild(style);
}

function normalizeOptions(raw = {}) {
  const opts = { ...BlorpDefaults, ...raw };

  if (raw.dispersion !== undefined && raw.chromaticDispersion === undefined) {
    opts.chromaticDispersion = Number(raw.dispersion);
  }
  if (raw.borderRadius !== undefined && raw.curvature === undefined) {
    opts.curvature = Number(raw.borderRadius);
  }
  if (raw.radius !== undefined && raw.curvature === undefined) {
    opts.curvature = Number(raw.radius);
  }

  const numOr = (val, fallback) => {
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  };

  opts.refraction = clamp(numOr(opts.refraction, BlorpDefaults.refraction), 0, 2);
  opts.chromaticDispersion = clamp(numOr(opts.chromaticDispersion, BlorpDefaults.chromaticDispersion), 0, 2);
  opts.blur = clamp(numOr(opts.blur, BlorpDefaults.blur), 0, 64);
  opts.bezelWidth = clamp(numOr(opts.bezelWidth, BlorpDefaults.bezelWidth), 0, 40);
  opts.specularIntensity = clamp(numOr(opts.specularIntensity, BlorpDefaults.specularIntensity), 0, 1);
  opts.causticStrength = clamp(numOr(opts.causticStrength, BlorpDefaults.causticStrength), 0, 1);
  opts.curvature = Math.max(0, numOr(opts.curvature, BlorpDefaults.curvature));
  opts.fresnel = clamp(numOr(opts.fresnel, BlorpDefaults.fresnel), 0, 1);
  opts.domeCurve = clamp(numOr(opts.domeCurve, BlorpDefaults.domeCurve), 0, 2);
  opts.saturation = clamp(numOr(opts.saturation, BlorpDefaults.saturation), 0.2, 3);
  opts.brightness = clamp(numOr(opts.brightness, BlorpDefaults.brightness), 0.4, 2);
  opts.elevation = clamp(numOr(opts.elevation, BlorpDefaults.elevation), 0, 2.5);
  opts.lightAngle = ((numOr(opts.lightAngle, BlorpDefaults.lightAngle) % 360) + 360) % 360;
  opts.liquidScale = clamp(numOr(opts.liquidScale, BlorpDefaults.liquidScale), 0.2, 3);
  opts.interactive = opts.interactive !== false && opts.interactive !== 'false';
  opts.tint = typeof opts.tint === 'string' && opts.tint.trim() ? opts.tint : BlorpDefaults.tint;
  opts.refractionPattern = ['lensing', 'liquid', 'ripple'].includes(opts.refractionPattern)
    ? opts.refractionPattern
    : 'lensing';

  return opts;
}

/**
 * Evaluates a smooth rounded-rectangle SDF and its exact analytical normal
 * in the first quadrant (`ax >= 0`, `ay >= 0`), smoothly blending across the
 * corner-center transition to eliminate any normal discontinuity.
 *
 * @private
 */
function evalSmoothRoundedRect(ax, ay, hx, hy, radius, k, out) {
  const qx = ax - hx;
  const qy = ay - hy;

  const ox = qx > 0 ? qx : 0;
  const oy = qy > 0 ? qy : 0;
  const oLen = Math.hypot(ox, oy);

  const diff = qx - qy;
  const hyp = Math.hypot(diff, k);
  const inside = 0.5 * (qx + qy + hyp);
  const wx = 0.5 * (1 + diff / hyp);
  const wy = 1 - wx;

  out.sd = oLen + (inside < 0 ? inside : 0) - radius;

  if (oLen > 0) {
    const t = Math.min(1, oLen / (radius > 0 ? radius * 0.35 + 1 : 2));
    const tx = ox / oLen;
    const ty = oy / oLen;
    const nx = wx + (tx - wx) * t;
    const ny = wy + (ty - wy) * t;
    const nLen = Math.hypot(nx, ny) || 1;
    out.nx = nx / nLen;
    out.ny = ny / nLen;
  } else {
    const gLen = Math.hypot(wx, wy) || 1;
    out.nx = wx / gLen;
    out.ny = wy / gLen;
  }
}

/**
 * C2 quartic Apple-style liquid glass meniscus curve.
 * Steep, juicy lens wrap right at the curved lip (u → 1), relaxing seamlessly to
 * zero slope across the flat crystal reading zone (u → 0) with zero seam.
 *
 * @private
 */
function meniscusProfile(tRim) {
  const u = 1 - tRim;
  const u2 = u * u;
  return u2 * u * (0.55 + 0.45 * u);
}

// Fast deterministic hash + quintic C2 value noise for baked 'liquid' mode
function hash2(ix, iy, seed) {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) | 0;
  n = Math.imul(n, 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) * 2.3283064365386963e-10;
}

function valueNoise2D(x, y, seed) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);

  const a = hash2(ix, iy, seed);
  const b = hash2(ix + 1, iy, seed);
  const c = hash2(ix, iy + 1, seed);
  const d = hash2(ix + 1, iy + 1, seed);

  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

function fbm2(x, y, seedA, seedB) {
  const n1 = valueNoise2D(x, y, seedA) - 0.5;
  const n2 = valueNoise2D(x * 2.02 + 11.7, y * 2.02 - 4.3, seedB) - 0.5;
  return n1 * 1.52 + n2 * 0.54;
}

/**
 * Generates an sRGB PNG displacement map using an analytical C∞ rounded-rectangle SDF
 * and C2 quartic meniscus lip curvature.
 * Exploits 4-way mirror symmetry for `'lensing'` and bakes C2 organic fluid waves
 * directly for `'liquid'`.
 *
 * @private
 */
function buildDisplacementMap(width, height, opts, pointerState) {
  const isSymmetric = opts.refractionPattern === 'lensing';
  const isLiquid = opts.refractionPattern === 'liquid';
  const isRipple = opts.refractionPattern === 'ripple';

  // Smooth C∞ fields interpolate identically under GPU bilinear sampling
  const maxDim = isSymmetric ? 168 : 188;
  const aspectScale = Math.min(1, maxDim / Math.max(width, height, 1));
  const mw = Math.max(24, Math.round(width * aspectScale));
  const mh = Math.max(24, Math.round(height * aspectScale));

  const { canvas, ctx } = getScratchCanvas(mw, mh);
  const imgData = ctx.createImageData(mw, mh);
  const u32 = new Uint32Array(imgData.data.buffer);
  const totalPixels = mw * mh;
  const vecX = new Float32Array(totalPixels);
  const vecY = new Float32Array(totalPixels);

  const minDimCss = Math.min(width, height);
  const radiusCss = Math.min(opts.curvature, width * 0.5, height * 0.5);

  // Tight, sculpted bezel zone matching physical thick-edge Apple Liquid Glass slabs
  const bezelZoneCss = clamp(opts.bezelWidth * 2.9, 14, Math.min(minDimCss * 0.44, 52));
  const invBezel = 1 / Math.max(1, bezelZoneCss);
  const rimPeakCss = opts.refraction * (16 + opts.bezelWidth * 2.35);
  const domePeakCss = opts.refraction * opts.domeCurve * Math.min(minDimCss * 0.14, 18);

  const maxAllowedCss = Math.max(2, minDimCss * 0.42);
  const totalStrength = Math.min(maxAllowedCss, rimPeakCss + domePeakCss);

  // Account for hover swell (+10%) & max blue-channel spectral spread
  const maxSpread = computeSpectralSpread(opts.chromaticDispersion);
  const safetyMult = 1.12 * (1 + maxSpread);
  const invSafety = 1 / safetyMult;

  const halfW = width * 0.5;
  const halfH = height * 0.5;
  const invHalfW = 1 / Math.max(1, halfW);
  const invHalfH = 1 / Math.max(1, halfH);
  const hx = Math.max(0, halfW - radiusCss);
  const hy = Math.max(0, halfH - radiusCss);
  const smoothK = Math.max(4, minDimCss * 0.06);

  const liquidFreq = 0.013 * opts.liquidScale;
  const liquidAmp = opts.refraction * (8.5 + opts.bezelWidth * 0.9);

  const rippleCx = pointerState.active ? pointerState.x * halfW * 0.55 : 0;
  const rippleCy = pointerState.active ? pointerState.y * halfH * 0.55 : 0;
  const rippleFreq = 0.14 * opts.liquidScale * (140 / Math.max(80, minDimCss));
  const invRippleDecay = 1 / Math.max(1, minDimCss * 0.85);
  const rippleAmp = opts.refraction * 9;

  const sdfOut = { sd: 0, nx: 0, ny: 0 };
  let maxMag = 0.0001;

  if (isSymmetric) {
    const halfMw = (mw + 1) >> 1;
    const halfMh = (mh + 1) >> 1;

    for (let y = 0; y < halfMh; y++) {
      const py = ((y + 0.5) / mh) * height - halfH;
      const ay = Math.abs(py);
      const sy = py < 0 ? -1 : 1;
      const yCss = py + halfH;
      const minDy = (0.5 - yCss) * invSafety;
      const maxDy = (height - 0.5 - yCss) * invSafety;
      const ey = py * invHalfH;
      const rowTop = y * mw;
      const rowBot = (mh - 1 - y) * mw;

      for (let x = 0; x < halfMw; x++) {
        const px = ((x + 0.5) / mw) * width - halfW;
        const ax = Math.abs(px);
        const sx = px < 0 ? -1 : 1;
        const xCss = px + halfW;

        evalSmoothRoundedRect(ax, ay, hx, hy, radiusCss, smoothK, sdfOut);
        const distFromEdge = sdfOut.sd < 0 ? -sdfOut.sd : 0;
        const tRim = clamp(distFromEdge * invBezel, 0, 1);
        const rimFactor = meniscusProfile(tRim);

        // Gentle radial cushion dome (keeps reading interior crisp & natural)
        const ex = px * invHalfW;
        const domeFactor = Math.hypot(ex, ey);
        const d2 = domeFactor < 1 ? domeFactor * domeFactor : 1;
        const domeMag = domePeakCss * domeFactor * (1 - 0.18 * d2);
        const dnx = domeFactor > 0.0001 ? ex / domeFactor : 0;
        const dny = domeFactor > 0.0001 ? ey / domeFactor : 0;

        let dx = -(sdfOut.nx * sx * rimPeakCss * rimFactor) - dnx * domeMag;
        let dy = -(sdfOut.ny * sy * rimPeakCss * rimFactor) - dny * domeMag;

        const mag = Math.hypot(dx, dy);
        if (mag > totalStrength && totalStrength > 0) {
          const s = totalStrength / mag;
          dx *= s;
          dy *= s;
        }

        dx = clamp(dx, (0.5 - xCss) * invSafety, (width - 0.5 - xCss) * invSafety);
        dy = clamp(dy, minDy, maxDy);

        const absPeak = Math.max(Math.abs(dx), Math.abs(dy));
        if (absPeak > maxMag) maxMag = absPeak;

        const mx = mw - 1 - x;
        const idxTL = rowTop + x;
        vecX[idxTL] = dx;
        vecY[idxTL] = dy;

        if (mx !== x) {
          const idxTR = rowTop + mx;
          vecX[idxTR] = -dx;
          vecY[idxTR] = dy;
        }
        if (rowBot !== rowTop) {
          const idxBL = rowBot + x;
          vecX[idxBL] = dx;
          vecY[idxBL] = -dy;
          if (mx !== x) {
            const idxBR = rowBot + mx;
            vecX[idxBR] = -dx;
            vecY[idxBR] = -dy;
          }
        }
      }
    }
  } else {
    for (let y = 0; y < mh; y++) {
      const py = ((y + 0.5) / mh) * height - halfH;
      const ay = Math.abs(py);
      const sy = py < 0 ? -1 : 1;
      const yCss = py + halfH;
      const minDy = (0.5 - yCss) * invSafety;
      const maxDy = (height - 0.5 - yCss) * invSafety;
      const ey = py * invHalfH;
      const row = y * mw;

      for (let x = 0; x < mw; x++) {
        const px = ((x + 0.5) / mw) * width - halfW;
        const ax = Math.abs(px);
        const sx = px < 0 ? -1 : 1;
        const xCss = px + halfW;
        const idx = row + x;

        evalSmoothRoundedRect(ax, ay, hx, hy, radiusCss, smoothK, sdfOut);
        const distFromEdge = sdfOut.sd < 0 ? -sdfOut.sd : 0;
        const tRim = clamp(distFromEdge * invBezel, 0, 1);
        const rimFactor = meniscusProfile(tRim);

        const ex = px * invHalfW;
        const domeFactor = Math.hypot(ex, ey);
        const d2 = domeFactor < 1 ? domeFactor * domeFactor : 1;
        const domeMag = domePeakCss * domeFactor * (1 - 0.18 * d2);
        const dnx = domeFactor > 0.0001 ? ex / domeFactor : 0;
        const dny = domeFactor > 0.0001 ? ey / domeFactor : 0;

        let dx = -(sdfOut.nx * sx * rimPeakCss * rimFactor) - dnx * domeMag;
        let dy = -(sdfOut.ny * sy * rimPeakCss * rimFactor) - dny * domeMag;

        if (isLiquid) {
          const nu = xCss * liquidFreq;
          const nv = yCss * liquidFreq * 1.16;
          // Liquid ripples flow strongest near the curved glass bezel while staying calm in the center
          const env = 0.28 + 0.72 * (1 - tRim);
          dx += fbm2(nu, nv, 7, 19) * liquidAmp * env;
          dy += fbm2(nu + 5.2, nv + 1.3, 31, 43) * liquidAmp * env;
        } else if (isRipple) {
          const rx = px - rippleCx;
          const ry = py - rippleCy;
          const rDist = Math.hypot(rx, ry) || 1;
          const envelope = Math.exp(-rDist * invRippleDecay) * (0.4 + 0.6 * (1 - tRim));
          const wave = Math.sin(rDist * rippleFreq) * rippleAmp * envelope;
          dx += (rx / rDist) * wave;
          dy += (ry / rDist) * wave;
        }

        const mag = Math.hypot(dx, dy);
        if (mag > totalStrength && totalStrength > 0) {
          const s = totalStrength / mag;
          dx *= s;
          dy *= s;
        }

        dx = clamp(dx, (0.5 - xCss) * invSafety, (width - 0.5 - xCss) * invSafety);
        dy = clamp(dy, minDy, maxDy);

        vecX[idx] = dx;
        vecY[idx] = dy;

        const absPeak = Math.max(Math.abs(dx), Math.abs(dy));
        if (absPeak > maxMag) maxMag = absPeak;
      }
    }
  }

  const invMax = 127 / maxMag;
  for (let i = 0; i < totalPixels; i++) {
    const r = clamp((128 + vecX[i] * invMax + 0.5) | 0, 1, 255);
    const g = clamp((128 + vecY[i] * invMax + 0.5) | 0, 1, 255);
    u32[i] = packRGBA(r, g);
  }

  ctx.putImageData(imgData, 0, 0);
  return {
    dataUrl: canvas.toDataURL('image/png'),
    maxDispPx: maxMag
  };
}

/**
 * Persistent vector Apple Liquid Glass rim lighting & caustics overlay.
 * Layers:
 * 1. Gliding top-surface Fresnel dome sheen (follows damped pointer smoothly)
 * 2. Top-to-bottom subtle wet-glass specular sheen
 * 3. Subtle diagonal prismatic corner kiss (cyan/rose light leak only at bent corners)
 * 4. Recessed inner dark glass-thickness hairline for crisp 3D depth on light & dark backdrops
 * 5. Dual-arc bright caustic counter-glow (soft bloom + tight crisp core, zero blur filter)
 * 6. Razor-sharp directional outer specular rim fading transparently along side midpoints
 *
 * @private
 */
class CausticsOverlay {
  constructor(container) {
    this.container = container;
    this.svg = null;
    this.structKey = '';
    this.outerGrad = null;
    this.causticGrad = null;
    this.prismGrad = null;
    this.fresnelGrad = null;
    this.depthGrad = null;
  }

  _build(width, height, opts) {
    const rOuter = Math.min(opts.curvature, width * 0.5, height * 0.5);
    const bw = clamp(opts.bezelWidth, 0, Math.min(width, height) * 0.25);

    const spec = opts.specularIntensity;
    const caust = opts.causticStrength;
    const fres = opts.fresnel;
    const disp = opts.chromaticDispersion;

    const grooveInset = Math.max(1.4, bw * 0.22);
    const causticInset = Math.max(2.0, bw * 0.42);
    const rGroove = Math.max(0, rOuter - grooveInset);
    const rCaustic = Math.max(0, rOuter - causticInset);
    const prismAlpha = clamp(disp * caust * 0.24, 0, 0.34);

    const outerId = uid('lg-out');
    const causticId = uid('lg-cau');
    const depthId = uid('lg-dep');
    const prismId = uid('lg-pri');
    const fresnelId = uid('lg-fre');
    const domeTopId = uid('lg-top');

    const svg = svgEl('svg', {
      viewBox: `0 0 ${width} ${height}`,
      width: '100%',
      height: '100%',
      preserveAspectRatio: 'none'
    });
    svg.style.cssText = 'display:block;overflow:visible;';

    const defs = svgEl('defs');

    const makeLinear = (id, stops, extra) => {
      const g = svgEl('linearGradient', { id, ...extra });
      for (let i = 0; i < stops.length; i++) g.appendChild(svgEl('stop', stops[i]));
      defs.appendChild(g);
      return g;
    };

    // Signature Apple dual-arc rim: razor bright at diagonal corners, melts away on flat sides
    this.outerGrad = makeLinear(outerId, [
      { offset: '0%', 'stop-color': '#ffffff', 'stop-opacity': (0.98 * spec).toFixed(3) },
      { offset: '18%', 'stop-color': '#ffffff', 'stop-opacity': (0.48 * spec).toFixed(3) },
      { offset: '44%', 'stop-color': '#ffffff', 'stop-opacity': (0.04 * spec).toFixed(3) },
      { offset: '60%', 'stop-color': '#ffffff', 'stop-opacity': (0.06 * spec).toFixed(3) },
      { offset: '84%', 'stop-color': '#ffffff', 'stop-opacity': (0.44 * spec).toFixed(3) },
      { offset: '100%', 'stop-color': '#fffbf2', 'stop-opacity': (0.92 * spec).toFixed(3) }
    ]);

    // Focused inner caustic counter-glow
    this.causticGrad = makeLinear(causticId, [
      { offset: '0%', 'stop-color': '#ffffff', 'stop-opacity': (0.58 * caust).toFixed(3) },
      { offset: '26%', 'stop-color': '#ffffff', 'stop-opacity': (0.04 * caust).toFixed(3) },
      { offset: '68%', 'stop-color': '#ffffff', 'stop-opacity': (0.04 * caust).toFixed(3) },
      { offset: '100%', 'stop-color': '#fff6e0', 'stop-opacity': (0.72 * caust).toFixed(3) }
    ]);

    // Subtle glass-thickness inner bevel shadow
    this.depthGrad = makeLinear(depthId, [
      { offset: '0%', 'stop-color': '#0f172a', 'stop-opacity': (0.08 * spec).toFixed(3) },
      { offset: '45%', 'stop-color': '#0f172a', 'stop-opacity': (0.02 * spec).toFixed(3) },
      { offset: '100%', 'stop-color': '#0f172a', 'stop-opacity': (0.14 * spec).toFixed(3) }
    ]);

    // Delicate diagonal corner prism kiss (transparent in the middle!)
    this.prismGrad = makeLinear(prismId, [
      { offset: '0%', 'stop-color': '#7dd3fc', 'stop-opacity': prismAlpha.toFixed(3) },
      { offset: '22%', 'stop-color': '#c4b5fd', 'stop-opacity': (prismAlpha * 0.45).toFixed(3) },
      { offset: '48%', 'stop-color': '#ffffff', 'stop-opacity': '0' },
      { offset: '76%', 'stop-color': '#fda4af', 'stop-opacity': (prismAlpha * 0.42).toFixed(3) },
      { offset: '100%', 'stop-color': '#fde68a', 'stop-opacity': (prismAlpha * 0.85).toFixed(3) }
    ]);

    // Gliding top Fresnel dome reflection
    this.fresnelGrad = svgEl('radialGradient', { id: fresnelId, r: '62%' });
    this.fresnelGrad.append(
      svgEl('stop', { offset: '0%', 'stop-color': '#ffffff', 'stop-opacity': (0.30 * fres).toFixed(3) }),
      svgEl('stop', { offset: '34%', 'stop-color': '#ffffff', 'stop-opacity': (0.08 * fres).toFixed(3) }),
      svgEl('stop', { offset: '72%', 'stop-color': '#ffffff', 'stop-opacity': '0' })
    );
    defs.appendChild(this.fresnelGrad);

    // Subtle vertical crown sheen (makes the slab read as thick convex glass)
    makeLinear(domeTopId, [
      { offset: '0%', 'stop-color': '#ffffff', 'stop-opacity': (0.16 * fres).toFixed(3) },
      { offset: '28%', 'stop-color': '#ffffff', 'stop-opacity': (0.02 * fres).toFixed(3) },
      { offset: '82%', 'stop-color': '#0f172a', 'stop-opacity': '0' },
      { offset: '100%', 'stop-color': '#0f172a', 'stop-opacity': (0.05 * fres).toFixed(3) }
    ], { x1: '0%', y1: '0%', x2: '0%', y2: '100%' });

    svg.appendChild(defs);

    const canDrawGroove = width > grooveInset * 2 && height > grooveInset * 2;
    const canDrawCaustic = width > causticInset * 2 && height > causticInset * 2;

    if (fres > 0.01) {
      svg.appendChild(svgEl('rect', {
        x: '0.5', y: '0.5',
        width: Math.max(0, width - 1), height: Math.max(0, height - 1),
        rx: rOuter, ry: rOuter,
        fill: `url(#${domeTopId})`
      }));
      svg.appendChild(svgEl('rect', {
        x: '0.5', y: '0.5',
        width: Math.max(0, width - 1), height: Math.max(0, height - 1),
        rx: rOuter, ry: rOuter,
        fill: `url(#${fresnelId})`
      }));
    }

    if (prismAlpha > 0.01 && bw > 1 && canDrawCaustic) {
      svg.appendChild(svgEl('rect', {
        x: causticInset, y: causticInset,
        width: Math.max(0, width - causticInset * 2),
        height: Math.max(0, height - causticInset * 2),
        rx: rCaustic, ry: rCaustic,
        fill: 'none',
        stroke: `url(#${prismId})`,
        'stroke-opacity': '0.9',
        'stroke-width': Math.max(1.2, bw * 0.24)
      }));
    }

    if (bw > 1.5 && spec > 0.05 && canDrawGroove) {
      svg.appendChild(svgEl('rect', {
        x: grooveInset, y: grooveInset,
        width: Math.max(0, width - grooveInset * 2),
        height: Math.max(0, height - grooveInset * 2),
        rx: rGroove, ry: rGroove,
        fill: 'none',
        stroke: `url(#${depthId})`,
        'stroke-width': '1.2'
      }));
    }

    // Dual-stroke vector caustic halo (zero SVG <feGaussianBlur> cost!)
    if (caust > 0.02 && canDrawCaustic) {
      svg.appendChild(svgEl('rect', {
        x: causticInset, y: causticInset,
        width: Math.max(0, width - causticInset * 2),
        height: Math.max(0, height - causticInset * 2),
        rx: rCaustic, ry: rCaustic,
        fill: 'none',
        stroke: `url(#${causticId})`,
        'stroke-opacity': '0.26',
        'stroke-width': Math.max(3.2, bw * 0.72)
      }));
      svg.appendChild(svgEl('rect', {
        x: causticInset, y: causticInset,
        width: Math.max(0, width - causticInset * 2),
        height: Math.max(0, height - causticInset * 2),
        rx: rCaustic, ry: rCaustic,
        fill: 'none',
        stroke: `url(#${causticId})`,
        'stroke-opacity': '0.78',
        'stroke-width': '1.15'
      }));
    }

    // Crisp outer razor specular rim
    if (spec > 0.02) {
      svg.appendChild(svgEl('rect', {
        x: '0.65', y: '0.65',
        width: Math.max(0, width - 1.3),
        height: Math.max(0, height - 1.3),
        rx: Math.max(0, rOuter - 0.65), ry: Math.max(0, rOuter - 0.65),
        fill: 'none',
        stroke: `url(#${outerId})`,
        'stroke-width': '1.3'
      }));
    }

    this.svg = svg;
    this.container.replaceChildren(svg);
  }

  update(width, height, opts, smoothPointer) {
    if (width < 2 || height < 2) return;
    const key = `${width}x${height}:${opts.curvature}:${opts.bezelWidth}:${opts.specularIntensity}:${opts.causticStrength}:${opts.fresnel}:${opts.chromaticDispersion}`;
    if (key !== this.structKey || !this.svg) {
      this.structKey = key;
      this._build(width, height, opts);
    }

    const angleOffset = smoothPointer.x * 24;
    const rad = ((opts.lightAngle + angleOffset) * Math.PI) / 180;
    const lx = Math.cos(rad);
    const ly = Math.sin(rad);

    const x1 = `${(50 + lx * 50).toFixed(1)}%`;
    const y1 = `${(50 + ly * 50).toFixed(1)}%`;
    const x2 = `${(50 - lx * 50).toFixed(1)}%`;
    const y2 = `${(50 - ly * 50).toFixed(1)}%`;

    this.outerGrad.setAttribute('x1', x1);
    this.outerGrad.setAttribute('y1', y1);
    this.outerGrad.setAttribute('x2', x2);
    this.outerGrad.setAttribute('y2', y2);

    this.causticGrad.setAttribute('x1', x1);
    this.causticGrad.setAttribute('y1', y1);
    this.causticGrad.setAttribute('x2', x2);
    this.causticGrad.setAttribute('y2', y2);

    this.depthGrad.setAttribute('x1', x1);
    this.depthGrad.setAttribute('y1', y1);
    this.depthGrad.setAttribute('x2', x2);
    this.depthGrad.setAttribute('y2', y2);

    this.prismGrad.setAttribute('x1', x1);
    this.prismGrad.setAttribute('y1', y1);
    this.prismGrad.setAttribute('x2', x2);
    this.prismGrad.setAttribute('y2', y2);

    const sheenCx = `${(50 + lx * 24 + smoothPointer.x * 22).toFixed(1)}%`;
    const sheenCy = `${(20 + ly * 16 + smoothPointer.y * 18).toFixed(1)}%`;
    this.fresnelGrad.setAttribute('cx', sheenCx);
    this.fresnelGrad.setAttribute('cy', sheenCy);
  }
}

/**
 * Internal controller binding padded uniform backdrop blur, lean SVG optical filters,
 * cached displacement maps, persistent vector caustics, and damped pointer physics.
 *
 * @private
 */
class BlorpInstance {
  constructor(element, options = {}) {
    this.el = element;
    this.options = normalizeOptions(options);
    this.filterId = uid('blorp-filter');

    this.pointerTarget = { x: 0, y: 0, active: false };
    this.pointerSmooth = { x: 0, y: 0 };
    this.hoverTarget = 0;
    this.hoverBoost = 0;

    this.cachedWidth = 0;
    this.cachedHeight = 0;
    this.cachedRect = null;
    this.dirtyRefresh = false;
    this.dirtyForceMap = false;
    this.destroyed = false;
    this.rafId = 0;
    this.lastFrameTs = 0;

    this.mapCacheKey = '';
    this.cachedMap = null;
    this.dispNodes = {};
    this.lastRippleMapKey = '';

    this.savedStyles = {
      position: element.style.position,
      isolation: element.style.isolation,
      borderRadius: element.style.borderRadius,
      background: element.style.background,
      boxShadow: element.style.boxShadow
    };

    this._mount();
    this._bindEvents();
    this.refresh(true);
  }

  _getSvgParent() {
    const root = this.el.getRootNode();
    if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) {
      return root;
    }
    return document.body || document.documentElement;
  }

  _syncSvgHostLocation() {
    const targetParent = this._getSvgParent();
    if (targetParent && this.svgHost.parentNode !== targetParent) {
      targetParent.appendChild(this.svgHost);
    }
  }

  _ensureOpticalLayers() {
    if (this.destroyed) return;
    if (
      !this.refractionLayer.isConnected ||
      !this.tintLayer.isConnected ||
      !this.causticsLayer.isConnected ||
      this.el.firstElementChild !== this.refractionLayer
    ) {
      this.el.prepend(this.causticsLayer);
      this.el.prepend(this.tintLayer);
      this.el.prepend(this.refractionLayer);
      this._mo?.takeRecords();
    }
  }

  _mount() {
    const computed = getComputedStyle(this.el);
    if (computed.position === 'static') {
      this.el.style.position = 'relative';
    }
    this.el.style.isolation = 'isolate';
    this.el.style.background = 'transparent';

    this.svgHost = svgEl('svg', {
      'aria-hidden': 'true',
      'data-blorp-svg': this.filterId
    });
    this.svgHost.style.cssText =
      'position:fixed;width:0;height:0;overflow:hidden;pointer-events:none;opacity:0;';
    this.defsEl = svgEl('defs');
    this.svgHost.appendChild(this.defsEl);
    this._syncSvgHostLocation();

    // Exact inset:0 + border-radius:inherit so Chromium keeps crisp rounded corners while
    // CSS blur() applied BEFORE url(#filter) blurs uniformly edge-to-edge.
    this.refractionLayer = document.createElement('span');
    this.refractionLayer.setAttribute('aria-hidden', 'true');
    this.refractionLayer.setAttribute('data-blorp-layer', 'refraction');
    this.refractionLayer.style.cssText =
      'position:absolute;inset:0;pointer-events:none;z-index:-3;border-radius:inherit;';

    this.tintLayer = document.createElement('span');
    this.tintLayer.setAttribute('aria-hidden', 'true');
    this.tintLayer.setAttribute('data-blorp-layer', 'tint');
    this.tintLayer.style.cssText =
      'position:absolute;inset:0;pointer-events:none;z-index:-2;border-radius:inherit;contain:strict;transition:background 180ms ease;';

    this.causticsLayer = document.createElement('span');
    this.causticsLayer.setAttribute('aria-hidden', 'true');
    this.causticsLayer.setAttribute('data-blorp-layer', 'caustics');
    this.causticsLayer.style.cssText =
      'position:absolute;inset:0;pointer-events:none;z-index:-1;border-radius:inherit;contain:strict;';

    this.caustics = new CausticsOverlay(this.causticsLayer);
    this._ensureOpticalLayers();
  }

  _measure() {
    const rect = this.el.getBoundingClientRect();
    this.cachedRect = rect;
    this.cachedWidth = Math.max(2, Math.round(rect.width));
    this.cachedHeight = Math.max(2, Math.round(rect.height));
  }

  _bindEvents() {
    this._ro = new ResizeObserver((entries) => {
      if (this.destroyed) return;
      const entry = entries[0];
      if (entry) {
        const box = entry.borderBoxSize?.[0];
        if (box) {
          this.cachedWidth = Math.max(2, Math.round(box.inlineSize));
          this.cachedHeight = Math.max(2, Math.round(box.blockSize));
        } else {
          this.cachedWidth = Math.max(2, Math.round(entry.contentRect.width));
          this.cachedHeight = Math.max(2, Math.round(entry.contentRect.height));
        }
      }
      this.cachedRect = null;
      this._scheduleTick(true, false);
    });
    this._ro.observe(this.el);

    this._mo = new MutationObserver(() => {
      if (!this.destroyed) this._ensureOpticalLayers();
    });
    this._mo.observe(this.el, { childList: true });

    this._onEnter = () => {
      if (!this.options.interactive || this.destroyed) return;
      this.cachedRect = this.el.getBoundingClientRect();
      this.pointerTarget.active = true;
      this.hoverTarget = 1;
      this._scheduleTick(false, false);
    };

    this._onMove = (e) => {
      if (!this.options.interactive || this.destroyed) return;
      const rect = this.cachedRect || (this.cachedRect = this.el.getBoundingClientRect());
      if (rect.width <= 0 || rect.height <= 0) return;
      this.pointerTarget.x = clamp(((e.clientX - rect.left) / rect.width) * 2 - 1, -1, 1);
      this.pointerTarget.y = clamp(((e.clientY - rect.top) / rect.height) * 2 - 1, -1, 1);
      this.pointerTarget.active = true;
      this._scheduleTick(false, false);
    };

    this._onLeave = () => {
      if (!this.options.interactive || this.destroyed) return;
      this.pointerTarget.active = false;
      this.pointerTarget.x = 0;
      this.pointerTarget.y = 0;
      this.hoverTarget = 0;
      this.cachedRect = null;
      this._scheduleTick(false, false);
    };

    this.el.addEventListener('pointerenter', this._onEnter, { passive: true });
    this.el.addEventListener('pointermove', this._onMove, { passive: true });
    this.el.addEventListener('pointerleave', this._onLeave, { passive: true });
  }

  _scheduleTick(needsRefresh, forceMap) {
    if (needsRefresh) this.dirtyRefresh = true;
    if (forceMap) this.dirtyForceMap = true;
    if (this.rafId || this.destroyed) return;
    this.lastFrameTs = 0;
    this.rafId = requestAnimationFrame((ts) => this._tick(ts));
  }

  _tick(ts) {
    this.rafId = 0;
    if (this.destroyed) return;

    const dt = this.lastFrameTs ? Math.min(0.05, (ts - this.lastFrameTs) * 0.001) : 1 / 60;
    this.lastFrameTs = ts;

    const instant = Boolean(PREFERS_REDUCED_MOTION?.matches);
    const hoverEase = instant ? 1 : 1 - Math.exp(-11.0 * dt);
    const pointerEase = instant ? 1 : 1 - Math.exp(-13.5 * dt);

    const dh = this.hoverTarget - this.hoverBoost;
    const dpx = this.pointerTarget.x - this.pointerSmooth.x;
    const dpy = this.pointerTarget.y - this.pointerSmooth.y;

    let moving = false;
    if (Math.abs(dh) > 0.004) {
      this.hoverBoost += dh * hoverEase;
      moving = true;
    } else {
      this.hoverBoost = this.hoverTarget;
    }

    if (Math.abs(dpx) > 0.003 || Math.abs(dpy) > 0.003) {
      this.pointerSmooth.x += dpx * pointerEase;
      this.pointerSmooth.y += dpy * pointerEase;
      moving = true;
    } else {
      this.pointerSmooth.x = this.pointerTarget.x;
      this.pointerSmooth.y = this.pointerTarget.y;
    }

    if (this.dirtyRefresh) {
      const force = this.dirtyForceMap;
      this.dirtyRefresh = false;
      this.dirtyForceMap = false;
      this.refresh(force);
    } else {
      if (Math.abs(dh) > 0.004 || this.hoverBoost === this.hoverTarget) {
        this._applyLiveScaleAttributes();
      }
      this.caustics.update(this.cachedWidth, this.cachedHeight, this.options, this.pointerSmooth);

      if (this.options.refractionPattern === 'ripple') {
        const rk = `${this.pointerTarget.active ? 1 : 0}:${this.pointerSmooth.x.toFixed(2)}:${this.pointerSmooth.y.toFixed(2)}`;
        if (rk !== this.lastRippleMapKey) {
          this.lastRippleMapKey = rk;
          this.refresh(false);
        }
      }
    }

    if (moving) {
      this.rafId = requestAnimationFrame((nextTs) => this._tick(nextTs));
    } else {
      this.lastFrameTs = 0;
    }
  }

  _applyLiveScaleAttributes() {
    if (!this.dispNodes || !this.cachedMap) return;
    const boostFactor = 1 + this.hoverBoost * 0.1;
    const baseScale = this.cachedMap.maxDispPx * 2 * boostFactor;
    if (this.dispNodes.single) {
      this.dispNodes.single.setAttribute('scale', baseScale.toFixed(2));
    } else if (this.dispNodes.r) {
      const spread = computeSpectralSpread(this.options.chromaticDispersion);
      this.dispNodes.r.setAttribute('scale', (baseScale * Math.max(0.5, 1 - spread)).toFixed(2));
      this.dispNodes.g.setAttribute('scale', baseScale.toFixed(2));
      this.dispNodes.b.setAttribute('scale', (baseScale * (1 + spread)).toFixed(2));
    }
  }

  _buildSvgFilter(width, height, mapData) {
    const opts = this.options;

    const filter = svgEl('filter', {
      id: this.filterId,
      filterUnits: 'userSpaceOnUse',
      primitiveUnits: 'userSpaceOnUse',
      x: '0',
      y: '0',
      width,
      height,
      'color-interpolation-filters': 'sRGB'
    });

    const feImage = svgEl('feImage', {
      x: '0',
      y: '0',
      width,
      height,
      preserveAspectRatio: 'none',
      href: mapData.dataUrl,
      result: 'lensMap'
    });
    feImage.setAttributeNS(XLINK_NS, 'xlink:href', mapData.dataUrl);
    filter.appendChild(feImage);

    const boostFactor = 1 + this.hoverBoost * 0.1;
    const baseScale = mapData.maxDispPx * 2 * boostFactor;
    this.dispNodes = {};

    if (opts.refraction > 0.005 && baseScale > 0.1) {
      if (shouldUseSpectralPass(opts)) {
        const spread = computeSpectralSpread(opts.chromaticDispersion);
        const makeDisp = (scaleVal, resName) =>
          svgEl('feDisplacementMap', {
            in: 'SourceGraphic',
            in2: 'lensMap',
            scale: scaleVal.toFixed(2),
            xChannelSelector: 'R',
            yChannelSelector: 'G',
            result: resName
          });

        const makeMask = (inName, matrixVals, resName) =>
          svgEl('feColorMatrix', {
            in: inName,
            type: 'matrix',
            values: matrixVals,
            result: resName
          });

        // Vivid yet smooth energy-conserving spectral bands (each channel sums to 1.00):
        // R: 0.90 + 0.10 = 1.00 | G: 0.14 + 0.72 + 0.14 = 1.00 | B: 0.10 + 0.90 = 1.00
        // Strong amber/cyan prism shimmer on curved bezels with soft green overlap to avoid harsh RGB splits.
        const dR = makeDisp(baseScale * Math.max(0.5, 1 - spread), 'dispR');
        const mR = makeMask('dispR', '0.90 0 0 0 0  0 0.14 0 0 0  0 0 0 0 0  0 0 0 1 0', 'chanR');

        const dG = makeDisp(baseScale, 'dispG');
        const mG = makeMask('dispG', '0.10 0 0 0 0  0 0.72 0 0 0  0 0 0.10 0 0  0 0 0 1 0', 'chanG');

        const dB = makeDisp(baseScale * (1 + spread), 'dispB');
        const mB = makeMask('dispB', '0 0 0 0 0  0 0.14 0 0 0  0 0 0.90 0 0  0 0 0 1 0', 'chanB');

        const c1 = svgEl('feComposite', {
          in: 'chanR',
          in2: 'chanG',
          operator: 'arithmetic',
          k1: '0',
          k2: '1',
          k3: '1',
          k4: '0',
          result: 'rgSum'
        });

        const c2 = svgEl('feComposite', {
          in: 'rgSum',
          in2: 'chanB',
          operator: 'arithmetic',
          k1: '0',
          k2: '1',
          k3: '1',
          k4: '0',
          result: 'dispersed'
        });

        filter.append(dR, mR, dG, mG, dB, mB, c1, c2);
        this.dispNodes = { r: dR, g: dG, b: dB };
      } else {
        // Fast single-pass displacement (used when dispersion is negligible OR heavy blur >= 12px)
        const dSingle = svgEl('feDisplacementMap', {
          in: 'SourceGraphic',
          in2: 'lensMap',
          scale: baseScale.toFixed(2),
          xChannelSelector: 'R',
          yChannelSelector: 'G',
          result: 'displaced'
        });
        filter.appendChild(dSingle);
        this.dispNodes = { single: dSingle };
      }
    }

    this.defsEl.replaceChildren(filter);
  }

  refresh(forceMap = false, forceFilter = false) {
    if (this.destroyed) return;
    this._syncSvgHostLocation();
    this._ensureOpticalLayers();

    if (this.cachedWidth < 2 || this.cachedHeight < 2 || forceMap) {
      this._measure();
    }

    const opts = this.options;
    const width = Math.max(2, this.cachedWidth);
    const height = Math.max(2, this.cachedHeight);

    this.el.style.borderRadius = `${opts.curvature}px`;
    const elev = opts.elevation;
    const rad = (opts.lightAngle * Math.PI) / 180;
    const sx = Math.round(-Math.cos(rad) * 4 * elev);
    const sy = Math.round(Math.max(4, -Math.sin(rad) * 8 + 10) * elev);

    const causticBounce =
      opts.causticStrength > 0.1
        ? `, 0 ${Math.round(5 * elev)}px ${Math.round(16 * elev)}px -4px rgba(255, 255, 255, ${(
            0.22 * opts.causticStrength
          ).toFixed(3)})`
        : '';
    const insetDepth = `, inset 0 1px 0.5px rgba(255, 255, 255, ${(
      0.52 * opts.specularIntensity
    ).toFixed(3)}), inset 0 -1px 4px rgba(15, 23, 42, ${(
      0.10 * opts.specularIntensity
    ).toFixed(3)})`;

    this.el.style.boxShadow =
      elev > 0.01
        ? `${sx}px ${sy}px ${Math.round(32 * elev)}px -8px rgba(12, 20, 38, ${(
            0.28 * clamp(elev, 0, 1.5)
          ).toFixed(3)}), 0 2px 10px rgba(12, 20, 38, ${(0.09 * elev).toFixed(3)})${causticBounce}${insetDepth}`
        : `none${insetDepth}`;

    this.tintLayer.style.background = opts.tint;

    const isDynamicRipple = opts.refractionPattern === 'ripple' && this.pointerTarget.active;
    const rippleKey = opts.refractionPattern === 'ripple'
      ? `${this.pointerTarget.active ? 1 : 0}:${this.pointerSmooth.x.toFixed(2)}:${this.pointerSmooth.y.toFixed(2)}`
      : '';
    const cacheKey = `${width}x${height}:${opts.refraction.toFixed(3)}:${opts.refractionPattern}:${opts.bezelWidth}:${opts.curvature}:${opts.domeCurve.toFixed(3)}:${opts.chromaticDispersion.toFixed(2)}:${opts.liquidScale.toFixed(2)}:${rippleKey}`;

    if (forceMap || !this.cachedMap || cacheKey !== this.mapCacheKey) {
      let mapData = !forceMap && !isDynamicRipple ? lruGet(cacheKey) : null;
      if (!mapData) {
        mapData = buildDisplacementMap(width, height, opts, {
          active: this.pointerTarget.active,
          x: this.pointerSmooth.x,
          y: this.pointerSmooth.y
        });
        if (!isDynamicRipple) lruSet(cacheKey, mapData);
      }
      this.cachedMap = mapData;
      this.mapCacheKey = cacheKey;
      this._buildSvgFilter(width, height, this.cachedMap);
    } else if (forceFilter && this.cachedMap) {
      this._buildSvgFilter(width, height, this.cachedMap);
    }

    // Apply CSS blur() + color boost FIRST on inset:0 border-radius:inherit layer:
    // Skia natively pads its blur input AND clips output cleanly to rounded corners.
    const blurPart = opts.blur > 0.05 ? `blur(${opts.blur}px) ` : '';
    const preFilters = `${blurPart}saturate(${(opts.saturation * 100).toFixed(0)}%) brightness(${(opts.brightness * 100).toFixed(0)}%)`;

    if (SUPPORTS_SVG_BACKDROP && opts.refraction > 0.005) {
      const fullFilter = `${preFilters} url(#${this.filterId})`;
      this.refractionLayer.style.backdropFilter = fullFilter;
      this.refractionLayer.style.webkitBackdropFilter = fullFilter;
    } else {
      this.refractionLayer.style.backdropFilter = preFilters;
      this.refractionLayer.style.webkitBackdropFilter = preFilters;
    }

    this.caustics.update(width, height, opts, this.pointerSmooth);
  }

  update(newOptions = {}) {
    if (this.destroyed) return;
    const prevOpts = this.options;
    this.options = normalizeOptions({ ...this.options, ...newOptions });

    const needFilterRebuild =
      prevOpts.refractionPattern !== this.options.refractionPattern ||
      prevOpts.chromaticDispersion !== this.options.chromaticDispersion ||
      shouldUseSpectralPass(prevOpts) !== shouldUseSpectralPass(this.options) ||
      prevOpts.liquidScale !== this.options.liquidScale;

    this.refresh(false, needFilterRebuild);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    cancelAnimationFrame(this.rafId);
    this._ro?.disconnect();
    this._mo?.disconnect();

    this.el.removeEventListener('pointerenter', this._onEnter);
    this.el.removeEventListener('pointermove', this._onMove);
    this.el.removeEventListener('pointerleave', this._onLeave);

    this.refractionLayer?.remove();
    this.tintLayer?.remove();
    this.causticsLayer?.remove();
    this.svgHost?.remove();

    Object.entries(this.savedStyles).forEach(([k, v]) => {
      this.el.style[k] = v;
    });

    delete this.el.updateBlorp;
    delete this.el.destroyBlorp;
    instanceRegistry.delete(this.el);
  }
}

/**
 * Enhances an existing DOM element with Apple-inspired Blorp liquid glass refraction,
 * uniform edge-to-edge backdrop blur, spectral rim dispersion, and dual-arc caustics.
 * Attaches `.updateBlorp(newOptions)` and `.destroyBlorp()` directly onto the element.
 *
 * @template {HTMLElement} T
 * @param {T} element - Target DOM element (must not be a void element like `<img>` or `<input>`).
 * @param {BlorpOptions} [options={}] - Optical configuration overrides.
 * @returns {T & { updateBlorp: (opts: BlorpOptions) => T, destroyBlorp: () => void }}
 */
export function applyBlorp(element, options = {}) {
  if (!HAS_DOM) {
    throw new Error('applyBlorp() requires a browser DOM environment.');
  }
  if (!(element instanceof Element)) {
    throw new TypeError('applyBlorp(element, options) requires a valid DOM Element.');
  }
  if (VOID_TAG_RE.test(element.tagName)) {
    throw new TypeError(`applyBlorp() cannot attach optical layers to void element <${element.tagName.toLowerCase()}>.`);
  }

  if (instanceRegistry.has(element)) {
    instanceRegistry.get(element).update(options);
    return element;
  }

  const inst = new BlorpInstance(element, options);
  instanceRegistry.set(element, inst);

  element.updateBlorp = (newOptions = {}) => {
    inst.update(newOptions);
    return element;
  };

  element.destroyBlorp = () => {
    inst.destroy();
  };

  return element;
}

/**
 * Factory function that creates a new DOM element wrapped in Blorp liquid glass.
 *
 * @param {string} [tagName='div'] - HTML tag name to create (e.g. `'button'`, `'div'`, `'nav'`).
 * @param {BlorpOptions} [options={}] - Optical configuration overrides.
 * @returns {HTMLElement & { updateBlorp: (opts: BlorpOptions) => HTMLElement, destroyBlorp: () => void }}
 */
export function createBlorp(tagName = 'div', options = {}) {
  if (!HAS_DOM) {
    throw new Error('createBlorp() requires a browser DOM environment.');
  }
  const el = document.createElement(tagName);
  return applyBlorp(el, options);
}

const BaseHTMLElement = typeof HTMLElement !== 'undefined' ? HTMLElement : class {};

/**
 * Custom Web Component `<blorp-ui>` enabling declarative HTML usage:
 * `<blorp-ui refraction="0.85" dispersion="1.25">Click me</blorp-ui>`
 *
 * @extends HTMLElement
 */
export class BlorpElement extends BaseHTMLElement {
  static get observedAttributes() {
    return [
      'refraction',
      'refraction-pattern',
      'chromatic-dispersion',
      'dispersion',
      'blur',
      'bezel-width',
      'specular-intensity',
      'caustic-strength',
      'curvature',
      'border-radius',
      'tint',
      'fresnel',
      'interactive',
      'dome-curve',
      'saturation',
      'brightness',
      'elevation',
      'light-angle',
      'liquid-scale'
    ];
  }

  _parseAttributes() {
    const opts = {};
    const parseNum = (attr, key) => {
      if (this.hasAttribute(attr)) {
        const val = parseFloat(this.getAttribute(attr));
        if (Number.isFinite(val)) opts[key] = val;
      }
    };

    parseNum('refraction', 'refraction');
    if (this.hasAttribute('refraction-pattern')) {
      opts.refractionPattern = this.getAttribute('refraction-pattern');
    }
    parseNum('chromatic-dispersion', 'chromaticDispersion');
    parseNum('dispersion', 'chromaticDispersion');
    parseNum('blur', 'blur');
    parseNum('bezel-width', 'bezelWidth');
    parseNum('specular-intensity', 'specularIntensity');
    parseNum('caustic-strength', 'causticStrength');
    parseNum('curvature', 'curvature');
    parseNum('border-radius', 'curvature');
    parseNum('fresnel', 'fresnel');
    parseNum('dome-curve', 'domeCurve');
    parseNum('saturation', 'saturation');
    parseNum('brightness', 'brightness');
    parseNum('elevation', 'elevation');
    parseNum('light-angle', 'lightAngle');
    parseNum('liquid-scale', 'liquidScale');

    if (this.hasAttribute('tint')) {
      opts.tint = this.getAttribute('tint');
    }
    if (this.hasAttribute('interactive')) {
      opts.interactive = this.getAttribute('interactive') !== 'false';
    }
    return opts;
  }

  connectedCallback() {
    injectBaseStyles();
    applyBlorp(this, this._parseAttributes());
  }

  disconnectedCallback() {
    this.destroyBlorp?.();
  }

  attributeChangedCallback() {
    if (this.isConnected && this.updateBlorp) {
      this.updateBlorp(this._parseAttributes());
    }
  }
}

if (HAS_DOM && typeof customElements !== 'undefined' && !customElements.get('blorp-ui')) {
  customElements.define('blorp-ui', BlorpElement);
}

export default {
  createBlorp,
  applyBlorp,
  BlorpElement,
  BlorpDefaults,
  supportsLiquidRefraction
};
