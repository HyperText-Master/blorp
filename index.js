/**
 * @fileoverview Blorp — Standalone, zero-dependency liquid glass & optical refraction library.
 * Dynamically generates per-element C∞ smooth SDF displacement maps, SVG filters
 * (<feDisplacementMap>, <feTurbulence>, <feConvolveMatrix>, <feColorMatrix>, <feBlend>),
 * chromatic RGB dispersion, Fresnel highlights, and multi-layered rim caustics.
 *
 * @module blorp
 * @license MIT
 */

const HAS_DOM = typeof window !== 'undefined' && typeof document !== 'undefined';
const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';

/**
 * Default configuration options for all Blorp liquid glass elements.
 * Tuned for crystal-clear barrel lensing, pronounced prismatic dispersion,
 * subtle inner dome curvature, and crisp caustic edge highlights.
 *
 * @typedef {Object} BlorpOptions
 * @property {number} [refraction=0.6] Intensity of background optical warping (0 to 2).
 * @property {'lensing'|'liquid'|'ripple'} [refractionPattern='lensing'] Optical distortion geometry.
 * @property {number} [chromaticDispersion=2.0] RGB prismatic color separation strength (0 to 2).
 * @property {number} [dispersion] Alias for `chromaticDispersion`.
 * @property {number} [blur=2] Underlying backdrop blur depth in CSS pixels.
 * @property {number} [bezelWidth=8] Thickness of the curved glossy glass rim in CSS pixels.
 * @property {number} [specularIntensity=0.9] Glossy rim catchlight intensity (0 to 1).
 * @property {number} [causticStrength=0.85] Optical caustic concentration along curved edges (0 to 1).
 * @property {number} [curvature=24] Corner roundness (`border-radius`) in CSS pixels (use `999` for pills).
 * @property {number} [borderRadius] Alias for `curvature`.
 * @property {string} [tint='rgba(255, 255, 255, 0.12)'] CSS color overlay tint.
 * @property {number} [fresnel=0.78] Glancing-angle surface reflectance & dome sheen (0 to 1).
 * @property {boolean} [interactive=true] Enables hover optical swell and pointer-tracking Fresnel highlights.
 * @property {number} [domeCurve=0.7] Center-to-edge barrel dome magnification warp (0 to 2).
 * @property {number} [saturation=1.3] Backdrop color saturation multiplier.
 * @property {number} [brightness=1.03] Backdrop brightness multiplier.
 * @property {number} [elevation=1.1] Ambient elevation & caustic bounce shadow depth (0 to 2.5).
 * @property {number} [lightAngle=315] Specular/caustic light source angle in degrees (0 to 360).
 * @property {number} [liquidScale=1.0] Spatial frequency multiplier for `'liquid'` and `'ripple'` patterns.
 */

/** @type {Readonly<BlorpOptions>} */
export const BlorpDefaults = Object.freeze({
  refraction: 0.6,
  refractionPattern: 'lensing',
  chromaticDispersion: 2.0,
  blur: 2,
  bezelWidth: 8,
  specularIntensity: 0.9,
  causticStrength: 0.85,
  curvature: 24,
  tint: 'rgba(255, 255, 255, 0.12)',
  fresnel: 0.78,
  interactive: true,
  domeCurve: 0.7,
  saturation: 1.3,
  brightness: 1.03,
  elevation: 1.1,
  lightAngle: 315,
  liquidScale: 1.0
});

const instanceRegistry = new WeakMap();
let globalCounter = 0;
let baseStyleInjected = false;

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
  const rand = Math.random().toString(36).slice(2, 7);
  return `${prefix}-${globalCounter}-${rand}`;
}

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function smoothMax(a, b, k) {
  if (k <= 0) return Math.max(a, b);
  return 0.5 * (a + b + Math.hypot(a - b, k));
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
 * Generates an sRGB PNG displacement map from a C∞ smooth rounded-rectangle SDF
 * and Snell's law inward refraction vectors.
 * Neutral (0 displacement) is encoded at RGB(128, 128, 128).
 *
 * @private
 */
function buildDisplacementMap(width, height, opts, pointerState) {
  const MAX_DIM = 300;
  const aspectScale = Math.min(1, MAX_DIM / Math.max(width, height, 1));
  const mw = Math.max(24, Math.round(width * aspectScale));
  const mh = Math.max(24, Math.round(height * aspectScale));

  const canvas = document.createElement('canvas');
  canvas.width = mw;
  canvas.height = mh;
  const ctx = canvas.getContext('2d');
  const imgData = ctx.createImageData(mw, mh);
  const data = imgData.data;

  const minDimCss = Math.min(width, height);
  const radiusCss = Math.min(opts.curvature, width * 0.5, height * 0.5);

  const bezelZoneCss = Math.max(opts.bezelWidth * 3.4, Math.min(minDimCss * 0.34, 62));
  const rimPeakCss = opts.refraction * (14 + opts.bezelWidth * 2.7);
  const domePeakCss = opts.refraction * opts.domeCurve * Math.min(minDimCss * 0.17, 26);

  const maxAllowedCss = Math.max(2, minDimCss * 0.44);
  const totalStrength = Math.min(maxAllowedCss, rimPeakCss + domePeakCss);

  // Account for hover swell (+12%) & max blue-channel dispersion spread when clamping bounds
  const safetyMult = 1.14 * (1 + opts.chromaticDispersion * 0.14);

  const vecX = new Float32Array(mw * mh);
  const vecY = new Float32Array(mw * mh);

  const halfW = width * 0.5;
  const halfH = height * 0.5;
  const hx = Math.max(0, halfW - radiusCss);
  const hy = Math.max(0, halfH - radiusCss);
  const smoothK = Math.max(4, minDimCss * 0.06);

  const evalSDF = (px, py) => {
    const qx = Math.abs(px) - hx;
    const qy = Math.abs(py) - hy;
    const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
    const inside = Math.min(smoothMax(qx, qy, smoothK), 0);
    return outside + inside - radiusCss;
  };

  const eps = 0.75;
  const rippleCx = pointerState.active ? pointerState.x * halfW * 0.55 : 0;
  const rippleCy = pointerState.active ? pointerState.y * halfH * 0.55 : 0;
  let maxMag = 0.0001;

  for (let y = 0; y < mh; y++) {
    const py = ((y + 0.5) / mh) * height - halfH;
    const yCss = py + halfH;

    for (let x = 0; x < mw; x++) {
      const px = ((x + 0.5) / mw) * width - halfW;
      const xCss = px + halfW;
      const idx = y * mw + x;

      const sd = evalSDF(px, py);
      const distFromEdge = Math.max(0, -sd);

      const gx = evalSDF(px + eps, py) - evalSDF(px - eps, py);
      const gy = evalSDF(px, py + eps) - evalSDF(px, py - eps);
      const gLen = Math.hypot(gx, gy) || 1;
      const nx = gx / gLen;
      const ny = gy / gLen;

      // Curved outer bezel refraction profile
      const tRim = clamp(distFromEdge / Math.max(1, bezelZoneCss), 0, 1);
      const rimFactor = Math.pow(1 - tRim, 2.35);

      // Smooth elliptical dome barrel lensing across the lens interior
      const ex = px / Math.max(1, halfW);
      const ey = py / Math.max(1, halfH);
      const domeFactor = Math.hypot(ex, ey);
      const domeLen = domeFactor || 1;
      const dnx = ex / domeLen;
      const dny = ey / domeLen;

      let dx = -(nx * rimPeakCss * rimFactor) - (dnx * domePeakCss * Math.pow(domeFactor, 1.15));
      let dy = -(ny * rimPeakCss * rimFactor) - (dny * domePeakCss * Math.pow(domeFactor, 1.15));

      if (opts.refractionPattern === 'ripple') {
        const rx = px - rippleCx;
        const ry = py - rippleCy;
        const rDist = Math.hypot(rx, ry) || 1;
        const freq = 0.14 * opts.liquidScale * (140 / Math.max(80, minDimCss));
        const envelope = Math.exp(-rDist / (minDimCss * 0.85)) * (0.45 + 0.55 * (1 - tRim));
        const wave = Math.sin(rDist * freq) * opts.refraction * 10 * envelope;
        dx += (rx / rDist) * wave;
        dy += (ry / rDist) * wave;
      }

      const mag = Math.hypot(dx, dy);
      if (mag > totalStrength && totalStrength > 0) {
        const s = totalStrength / mag;
        dx *= s;
        dy *= s;
      }

      // Guarantee displaced sampling coordinate remains inside [0.5, W - 0.5] x [0.5, H - 0.5]
      const minDx = (0.5 - xCss) / safetyMult;
      const maxDx = (width - 0.5 - xCss) / safetyMult;
      const minDy = (0.5 - yCss) / safetyMult;
      const maxDy = (height - 0.5 - yCss) / safetyMult;
      dx = clamp(dx, minDx, maxDx);
      dy = clamp(dy, minDy, maxDy);

      vecX[idx] = dx;
      vecY[idx] = dy;

      const absPeak = Math.max(Math.abs(dx), Math.abs(dy));
      if (absPeak > maxMag) maxMag = absPeak;
    }
  }

  for (let i = 0; i < mw * mh; i++) {
    const p = i * 4;
    data[p] = clamp(Math.round(128 + (vecX[i] / maxMag) * 127), 1, 255);
    data[p + 1] = clamp(Math.round(128 + (vecY[i] / maxMag) * 127), 1, 255);
    data[p + 2] = 128;
    data[p + 3] = 255;
  }

  ctx.putImageData(imgData, 0, 0);
  return {
    dataUrl: canvas.toDataURL('image/png'),
    maxDispPx: maxMag
  };
}

/**
 * Generates vector SVG highlights: outer specular rim, recessed dark glass groove,
 * concentrated inner caustic ring, chromatic edge hint, and Fresnel dome sheen.
 *
 * @private
 */
function buildCausticsSVG(width, height, opts, pointerState) {
  const rOuter = Math.min(opts.curvature, width * 0.5, height * 0.5);
  const bw = clamp(opts.bezelWidth, 0, Math.min(width, height) * 0.25);

  const angleOffset = pointerState.active ? pointerState.x * 26 : 0;
  const rad = ((opts.lightAngle + angleOffset) * Math.PI) / 180;
  const lx = Math.cos(rad);
  const ly = Math.sin(rad);

  const x1 = `${(50 + lx * 50).toFixed(1)}%`;
  const y1 = `${(50 + ly * 50).toFixed(1)}%`;
  const x2 = `${(50 - lx * 50).toFixed(1)}%`;
  const y2 = `${(50 - ly * 50).toFixed(1)}%`;

  const spec = opts.specularIntensity;
  const caust = opts.causticStrength;
  const fres = opts.fresnel;
  const disp = opts.chromaticDispersion;

  const outerId = uid('rim-out');
  const grooveId = uid('rim-grv');
  const innerCausticId = uid('rim-cau');
  const fresnelId = uid('fresnel');
  const glowFilterId = uid('cau-glow');

  const grooveInset = Math.max(1.5, bw * 0.42);
  const causticInset = Math.max(2.5, bw * 0.92);
  const rGroove = Math.max(0, rOuter - grooveInset);
  const rCaustic = Math.max(0, rOuter - causticInset);

  const sheenCx = (50 + lx * 26 + (pointerState.active ? pointerState.x * 16 : 0)).toFixed(1);
  const sheenCy = (22 + ly * 18 + (pointerState.active ? pointerState.y * 14 : 0)).toFixed(1);

  const prismAlpha = clamp(disp * caust * 0.14, 0, 0.28);

  return `
    <svg viewBox="0 0 ${width} ${height}" width="100%" height="100%" preserveAspectRatio="none" xmlns="${SVG_NS}" style="display:block;overflow:visible;">
      <defs>
        <linearGradient id="${outerId}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">
          <stop offset="0%" stop-color="#ffffff" stop-opacity="${(0.95 * spec).toFixed(3)}" />
          <stop offset="28%" stop-color="#ffffff" stop-opacity="${(0.32 * spec).toFixed(3)}" />
          <stop offset="52%" stop-color="#ffffff" stop-opacity="${(0.14 * spec).toFixed(3)}" />
          <stop offset="78%" stop-color="#ffffff" stop-opacity="${(0.35 * spec).toFixed(3)}" />
          <stop offset="100%" stop-color="#ffffff" stop-opacity="${(0.75 * spec).toFixed(3)}" />
        </linearGradient>

        <linearGradient id="${grooveId}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">
          <stop offset="0%" stop-color="#0f172a" stop-opacity="${(0.16 * spec).toFixed(3)}" />
          <stop offset="50%" stop-color="#0f172a" stop-opacity="${(0.06 * spec).toFixed(3)}" />
          <stop offset="100%" stop-color="#0f172a" stop-opacity="${(0.22 * spec).toFixed(3)}" />
        </linearGradient>

        <linearGradient id="${innerCausticId}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">
          <stop offset="0%" stop-color="#ffffff" stop-opacity="${(0.88 * caust).toFixed(3)}" />
          <stop offset="38%" stop-color="#ffffff" stop-opacity="${(0.18 * caust).toFixed(3)}" />
          <stop offset="68%" stop-color="#ffffff" stop-opacity="${(0.26 * caust).toFixed(3)}" />
          <stop offset="100%" stop-color="#fff8e8" stop-opacity="${(0.95 * caust).toFixed(3)}" />
        </linearGradient>

        <radialGradient id="${fresnelId}" cx="${sheenCx}%" cy="${sheenCy}%" r="68%">
          <stop offset="0%" stop-color="#ffffff" stop-opacity="${(0.42 * fres).toFixed(3)}" />
          <stop offset="36%" stop-color="#ffffff" stop-opacity="${(0.14 * fres).toFixed(3)}" />
          <stop offset="75%" stop-color="#ffffff" stop-opacity="0" />
        </radialGradient>

        <filter id="${glowFilterId}" x="-15%" y="-15%" width="130%" height="130%">
          <feGaussianBlur stdDeviation="${Math.max(0.8, bw * 0.22).toFixed(2)}" />
        </filter>
      </defs>

      ${fres > 0.01 ? `<rect x="0.5" y="0.5" width="${Math.max(0, width - 1)}" height="${Math.max(0, height - 1)}" rx="${rOuter}" ry="${rOuter}" fill="url(#${fresnelId})" />` : ''}

      ${prismAlpha > 0.01 && bw > 1 && width > causticInset * 2 && height > causticInset * 2 ? `
        <rect x="${causticInset - 0.8}" y="${causticInset - 0.8}" width="${Math.max(0, width - (causticInset - 0.8) * 2)}" height="${Math.max(0, height - (causticInset - 0.8) * 2)}"
              rx="${rCaustic}" ry="${rCaustic}" fill="none" stroke="rgba(64, 210, 255, ${prismAlpha.toFixed(3)})" stroke-width="${Math.max(1, bw * 0.24)}" />
        <rect x="${causticInset + 0.8}" y="${causticInset + 0.8}" width="${Math.max(0, width - (causticInset + 0.8) * 2)}" height="${Math.max(0, height - (causticInset + 0.8) * 2)}"
              rx="${rCaustic}" ry="${rCaustic}" fill="none" stroke="rgba(255, 110, 145, ${(prismAlpha * 0.85).toFixed(3)})" stroke-width="${Math.max(1, bw * 0.22)}" />
      ` : ''}

      ${bw > 1.5 && spec > 0.05 && width > grooveInset * 2 && height > grooveInset * 2 ? `
        <rect x="${grooveInset}" y="${grooveInset}" width="${Math.max(0, width - grooveInset * 2)}" height="${Math.max(0, height - grooveInset * 2)}"
              rx="${rGroove}" ry="${rGroove}" fill="none" stroke="url(#${grooveId})" stroke-width="${Math.max(1, bw * 0.36)}" />
      ` : ''}

      ${caust > 0.02 && width > causticInset * 2 && height > causticInset * 2 ? `
        <rect x="${causticInset}" y="${causticInset}" width="${Math.max(0, width - causticInset * 2)}" height="${Math.max(0, height - causticInset * 2)}"
              rx="${rCaustic}" ry="${rCaustic}" fill="none" stroke="url(#${innerCausticId})" stroke-width="${Math.max(1, bw * 0.32)}" filter="url(#${glowFilterId})" />
      ` : ''}

      ${spec > 0.02 ? `
        <rect x="0.75" y="0.75" width="${Math.max(0, width - 1.5)}" height="${Math.max(0, height - 1.5)}"
              rx="${Math.max(0, rOuter - 0.75)}" ry="${Math.max(0, rOuter - 0.75)}" fill="none" stroke="url(#${outerId})" stroke-width="1.5" />
      ` : ''}
    </svg>
  `;
}

/**
 * Internal controller binding SVG optical filters, displacement maps,
 * caustic layers, resize tracking, and pointer physics to a DOM Element.
 *
 * @private
 */
class BlorpInstance {
  constructor(element, options = {}) {
    this.el = element;
    this.options = normalizeOptions(options);
    this.filterId = uid('blorp-filter');
    this.pointer = { x: 0, y: 0, active: false };
    this.hoverBoost = 0;
    this.destroyed = false;
    this.rafId = 0;
    this._hoverRaf = 0;
    this.mapCacheKey = '';
    this.cachedMap = null;
    this.dispNodes = {};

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

    this.svgHost = document.createElementNS(SVG_NS, 'svg');
    this.svgHost.setAttribute('aria-hidden', 'true');
    this.svgHost.setAttribute('data-blorp-svg', this.filterId);
    this.svgHost.style.cssText =
      'position:fixed;width:0;height:0;overflow:hidden;pointer-events:none;opacity:0;';
    this.defsEl = document.createElementNS(SVG_NS, 'defs');
    this.svgHost.appendChild(this.defsEl);
    this._syncSvgHostLocation();

    this.refractionLayer = document.createElement('span');
    this.refractionLayer.setAttribute('aria-hidden', 'true');
    this.refractionLayer.setAttribute('data-blorp-layer', 'refraction');
    this.refractionLayer.style.cssText =
      'position:absolute;inset:0;pointer-events:none;z-index:-3;border-radius:inherit;';

    this.tintLayer = document.createElement('span');
    this.tintLayer.setAttribute('aria-hidden', 'true');
    this.tintLayer.setAttribute('data-blorp-layer', 'tint');
    this.tintLayer.style.cssText =
      'position:absolute;inset:0;pointer-events:none;z-index:-2;border-radius:inherit;transition:background 180ms ease;';

    this.causticsLayer = document.createElement('span');
    this.causticsLayer.setAttribute('aria-hidden', 'true');
    this.causticsLayer.setAttribute('data-blorp-layer', 'caustics');
    this.causticsLayer.style.cssText =
      'position:absolute;inset:0;pointer-events:none;z-index:-1;border-radius:inherit;';

    this._ensureOpticalLayers();
  }

  _bindEvents() {
    this._ro = new ResizeObserver(() => {
      if (!this.destroyed) this._scheduleRefresh(false);
    });
    this._ro.observe(this.el);

    // Protect glass layers if caller overwrites el.textContent or el.innerHTML
    this._mo = new MutationObserver(() => {
      if (!this.destroyed) this._ensureOpticalLayers();
    });
    this._mo.observe(this.el, { childList: true });

    this._onEnter = () => {
      if (!this.options.interactive || this.destroyed) return;
      this.pointer.active = true;
      this._animateHover(1);
    };

    this._onMove = (e) => {
      if (!this.options.interactive || this.destroyed) return;
      const rect = this.el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      this.pointer.x = clamp(((e.clientX - rect.left) / rect.width) * 2 - 1, -1, 1);
      this.pointer.y = clamp(((e.clientY - rect.top) / rect.height) * 2 - 1, -1, 1);
      this.pointer.active = true;
      this._updateCausticsOnly(rect.width, rect.height);
      if (this.options.refractionPattern === 'ripple') {
        this._scheduleRefresh(false);
      }
    };

    this._onLeave = () => {
      if (!this.options.interactive || this.destroyed) return;
      this.pointer.active = false;
      this.pointer.x = 0;
      this.pointer.y = 0;
      this._animateHover(0);
      const rect = this.el.getBoundingClientRect();
      this._updateCausticsOnly(rect.width, rect.height);
      if (this.options.refractionPattern === 'ripple') {
        this._scheduleRefresh(false);
      }
    };

    this.el.addEventListener('pointerenter', this._onEnter);
    this.el.addEventListener('pointermove', this._onMove);
    this.el.addEventListener('pointerleave', this._onLeave);
  }

  _animateHover(target) {
    cancelAnimationFrame(this._hoverRaf);
    const step = () => {
      if (this.destroyed) return;
      this.hoverBoost += (target - this.hoverBoost) * 0.16;
      this._applyLiveScaleAttributes();
      if (Math.abs(target - this.hoverBoost) > 0.008) {
        this._hoverRaf = requestAnimationFrame(step);
      } else {
        this.hoverBoost = target;
        this._applyLiveScaleAttributes();
      }
    };
    this._hoverRaf = requestAnimationFrame(step);
  }

  _applyLiveScaleAttributes() {
    if (!this.dispNodes || !this.cachedMap) return;
    const boostFactor = 1 + this.hoverBoost * 0.12;
    const baseScale = this.cachedMap.maxDispPx * 2 * boostFactor;
    if (this.dispNodes.single) {
      this.dispNodes.single.setAttribute('scale', baseScale.toFixed(2));
    } else if (this.dispNodes.r) {
      const spread = this.options.chromaticDispersion * 0.14;
      this.dispNodes.r.setAttribute('scale', (baseScale * Math.max(0.1, 1 - spread)).toFixed(2));
      this.dispNodes.g.setAttribute('scale', baseScale.toFixed(2));
      this.dispNodes.b.setAttribute('scale', (baseScale * (1 + spread)).toFixed(2));
    }
  }

  _scheduleRefresh(forceMap = false) {
    if (this.rafId) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      if (!this.destroyed) this.refresh(forceMap);
    });
  }

  _updateCausticsOnly(w, h) {
    if (w < 2 || h < 2) return;
    this.causticsLayer.innerHTML = buildCausticsSVG(w, h, this.options, this.pointer);
  }

  _buildSvgFilter(width, height, mapData) {
    const opts = this.options;
    const filter = document.createElementNS(SVG_NS, 'filter');
    filter.setAttribute('id', this.filterId);
    filter.setAttribute('filterUnits', 'userSpaceOnUse');
    filter.setAttribute('primitiveUnits', 'userSpaceOnUse');
    filter.setAttribute('x', '0');
    filter.setAttribute('y', '0');
    filter.setAttribute('width', String(width));
    filter.setAttribute('height', String(height));
    filter.setAttribute('color-interpolation-filters', 'sRGB');

    const flood = document.createElementNS(SVG_NS, 'feFlood');
    flood.setAttribute('flood-color', 'rgb(128, 128, 128)');
    flood.setAttribute('flood-opacity', '1');
    flood.setAttribute('result', 'neutralBase');
    filter.appendChild(flood);

    const feImage = document.createElementNS(SVG_NS, 'feImage');
    feImage.setAttribute('x', '0');
    feImage.setAttribute('y', '0');
    feImage.setAttribute('width', String(width));
    feImage.setAttribute('height', String(height));
    feImage.setAttribute('preserveAspectRatio', 'none');
    feImage.setAttribute('href', mapData.dataUrl);
    feImage.setAttributeNS(XLINK_NS, 'xlink:href', mapData.dataUrl);
    feImage.setAttribute('result', 'sdfImg');
    filter.appendChild(feImage);

    const mergeMap = document.createElementNS(SVG_NS, 'feMerge');
    mergeMap.setAttribute('result', 'lensMap');
    const mn1 = document.createElementNS(SVG_NS, 'feMergeNode');
    mn1.setAttribute('in', 'neutralBase');
    const mn2 = document.createElementNS(SVG_NS, 'feMergeNode');
    mn2.setAttribute('in', 'sdfImg');
    mergeMap.append(mn1, mn2);
    filter.appendChild(mergeMap);

    let finalMapName = 'lensMap';

    if (opts.refractionPattern === 'liquid') {
      const baseFreq = (0.011 * opts.liquidScale).toFixed(4);
      const turb = document.createElementNS(SVG_NS, 'feTurbulence');
      turb.setAttribute('type', 'fractalNoise');
      turb.setAttribute('baseFrequency', `${baseFreq} ${(Number(baseFreq) * 1.25).toFixed(4)}`);
      turb.setAttribute('numOctaves', '2');
      turb.setAttribute('seed', '7');
      turb.setAttribute('result', 'rawNoise');
      filter.appendChild(turb);

      const conv = document.createElementNS(SVG_NS, 'feConvolveMatrix');
      conv.setAttribute('in', 'rawNoise');
      conv.setAttribute('order', '3');
      conv.setAttribute('kernelMatrix', '1 2 1 2 4 2 1 2 1');
      conv.setAttribute('divisor', '16');
      conv.setAttribute('edgeMode', 'duplicate');
      conv.setAttribute('result', 'smoothNoise');
      filter.appendChild(conv);

      const comp = document.createElementNS(SVG_NS, 'feComposite');
      comp.setAttribute('in', 'lensMap');
      comp.setAttribute('in2', 'smoothNoise');
      comp.setAttribute('operator', 'arithmetic');
      comp.setAttribute('k1', '0');
      comp.setAttribute('k2', '0.68');
      comp.setAttribute('k3', '0.32');
      comp.setAttribute('k4', '0');
      comp.setAttribute('result', 'liquidMap');
      filter.appendChild(comp);
      finalMapName = 'liquidMap';
    }

    const boostFactor = 1 + this.hoverBoost * 0.12;
    const baseScale = mapData.maxDispPx * 2 * boostFactor;
    this.dispNodes = {};
    let refractedResult = 'SourceGraphic';

    if (opts.refraction > 0.005 && baseScale > 0.1) {
      if (opts.chromaticDispersion > 0.02) {
        const spread = opts.chromaticDispersion * 0.14;
        const makeDisp = (scaleVal, resName) => {
          const d = document.createElementNS(SVG_NS, 'feDisplacementMap');
          d.setAttribute('in', 'SourceGraphic');
          d.setAttribute('in2', finalMapName);
          d.setAttribute('scale', scaleVal.toFixed(2));
          d.setAttribute('xChannelSelector', 'R');
          d.setAttribute('yChannelSelector', 'G');
          d.setAttribute('result', resName);
          return d;
        };
        const makeMask = (inName, matrixVals, resName) => {
          const cm = document.createElementNS(SVG_NS, 'feColorMatrix');
          cm.setAttribute('in', inName);
          cm.setAttribute('type', 'matrix');
          cm.setAttribute('values', matrixVals);
          cm.setAttribute('result', resName);
          return cm;
        };

        const dR = makeDisp(baseScale * Math.max(0.1, 1 - spread), 'dispR');
        const mR = makeMask('dispR', '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0', 'chanR');
        const dG = makeDisp(baseScale, 'dispG');
        const mG = makeMask('dispG', '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0', 'chanG');
        const dB = makeDisp(baseScale * (1 + spread), 'dispB');
        const mB = makeMask('dispB', '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0', 'chanB');

        const b1 = document.createElementNS(SVG_NS, 'feBlend');
        b1.setAttribute('in', 'chanR');
        b1.setAttribute('in2', 'chanG');
        b1.setAttribute('mode', 'screen');
        b1.setAttribute('result', 'rgBlend');

        const b2 = document.createElementNS(SVG_NS, 'feBlend');
        b2.setAttribute('in', 'rgBlend');
        b2.setAttribute('in2', 'chanB');
        b2.setAttribute('mode', 'screen');
        b2.setAttribute('result', 'dispersed');

        filter.append(dR, mR, dG, mG, dB, mB, b1, b2);
        this.dispNodes = { r: dR, g: dG, b: dB };
        refractedResult = 'dispersed';
      } else {
        const dSingle = document.createElementNS(SVG_NS, 'feDisplacementMap');
        dSingle.setAttribute('in', 'SourceGraphic');
        dSingle.setAttribute('in2', finalMapName);
        dSingle.setAttribute('scale', baseScale.toFixed(2));
        dSingle.setAttribute('xChannelSelector', 'R');
        dSingle.setAttribute('yChannelSelector', 'G');
        dSingle.setAttribute('result', 'displaced');
        filter.appendChild(dSingle);
        this.dispNodes = { single: dSingle };
        refractedResult = 'displaced';
      }
    }

    if (opts.causticStrength > 0.25 && opts.blur < 4 && refractedResult !== 'SourceGraphic') {
      const sharpness = 0.03 * opts.causticStrength;
      const center = (1 + sharpness * 4).toFixed(4);
      const edge = (-sharpness).toFixed(4);
      const acutance = document.createElementNS(SVG_NS, 'feConvolveMatrix');
      acutance.setAttribute('in', refractedResult);
      acutance.setAttribute('order', '3');
      acutance.setAttribute('kernelMatrix', `0 ${edge} 0 ${edge} ${center} ${edge} 0 ${edge} 0`);
      acutance.setAttribute('divisor', '1');
      acutance.setAttribute('preserveAlpha', 'true');
      acutance.setAttribute('edgeMode', 'duplicate');
      acutance.setAttribute('result', 'polished');
      filter.appendChild(acutance);
    }

    this.defsEl.replaceChildren(filter);
  }

  refresh(forceMap = false) {
    if (this.destroyed) return;
    this._syncSvgHostLocation();
    this._ensureOpticalLayers();

    const opts = this.options;
    const rect = this.el.getBoundingClientRect();
    const width = Math.max(2, Math.round(rect.width));
    const height = Math.max(2, Math.round(rect.height));

    this.el.style.borderRadius = `${opts.curvature}px`;
    const elev = opts.elevation;
    const rad = (opts.lightAngle * Math.PI) / 180;
    const sx = Math.round(-Math.cos(rad) * 4 * elev);
    const sy = Math.round(Math.max(4, -Math.sin(rad) * 8 + 10) * elev);

    const causticBounce =
      opts.causticStrength > 0.1
        ? `, 0 ${Math.round(6 * elev)}px ${Math.round(18 * elev)}px -4px rgba(255, 255, 255, ${(
            0.28 * opts.causticStrength
          ).toFixed(3)})`
        : '';
    const insetDepth = `, inset 0 1px 1px rgba(255, 255, 255, ${(
      0.45 * opts.specularIntensity
    ).toFixed(3)}), inset 0 -2px 6px rgba(15, 23, 42, ${(
      0.08 * opts.specularIntensity
    ).toFixed(3)})`;

    this.el.style.boxShadow =
      elev > 0.01
        ? `${sx}px ${sy}px ${Math.round(34 * elev)}px -8px rgba(12, 20, 38, ${(
            0.24 * clamp(elev, 0, 1.5)
          ).toFixed(3)}), 0 2px 8px rgba(12, 20, 38, ${(0.08 * elev).toFixed(3)})${causticBounce}${insetDepth}`
        : `none${insetDepth}`;

    this.tintLayer.style.background = opts.tint;

    const rippleKey =
      opts.refractionPattern === 'ripple'
        ? `${this.pointer.active ? 1 : 0}:${this.pointer.x.toFixed(2)}:${this.pointer.y.toFixed(2)}:${opts.liquidScale}`
        : '';
    const cacheKey = `${width}x${height}:${opts.refraction}:${opts.refractionPattern}:${opts.bezelWidth}:${opts.curvature}:${opts.domeCurve}:${opts.chromaticDispersion}:${rippleKey}`;

    if (forceMap || !this.cachedMap || cacheKey !== this.mapCacheKey) {
      this.cachedMap = buildDisplacementMap(width, height, opts, this.pointer);
      this.mapCacheKey = cacheKey;
      this._buildSvgFilter(width, height, this.cachedMap);
    }

    const postFilters = `blur(${opts.blur}px) saturate(${(opts.saturation * 100).toFixed(
      0
    )}%) brightness(${(opts.brightness * 100).toFixed(0)}%)`;

    if (SUPPORTS_SVG_BACKDROP && opts.refraction > 0.005) {
      const fullFilter = `url(#${this.filterId}) ${postFilters}`;
      this.refractionLayer.style.backdropFilter = fullFilter;
      this.refractionLayer.style.webkitBackdropFilter = fullFilter;
    } else {
      this.refractionLayer.style.backdropFilter = postFilters;
      this.refractionLayer.style.webkitBackdropFilter = postFilters;
    }

    this._updateCausticsOnly(width, height);
  }

  update(newOptions = {}) {
    if (this.destroyed) return;
    const prevPattern = this.options.refractionPattern;
    this.options = normalizeOptions({ ...this.options, ...newOptions });

    const needFilterRebuild =
      prevPattern !== this.options.refractionPattern ||
      newOptions.chromaticDispersion !== undefined ||
      newOptions.dispersion !== undefined ||
      newOptions.causticStrength !== undefined ||
      newOptions.blur !== undefined ||
      newOptions.liquidScale !== undefined;

    if (needFilterRebuild && this.cachedMap) {
      const rect = this.el.getBoundingClientRect();
      this._buildSvgFilter(
        Math.max(2, Math.round(rect.width)),
        Math.max(2, Math.round(rect.height)),
        this.cachedMap
      );
    }
    this.refresh(false);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    cancelAnimationFrame(this.rafId);
    cancelAnimationFrame(this._hoverRaf);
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
 * Enhances an existing DOM element with physical Blorp liquid glass refraction,
 * chromatic dispersion, and curved optical rim caustics.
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
  if (/^(AREA|BASE|BR|COL|EMBED|HR|IMG|INPUT|LINK|META|PARAM|SOURCE|TRACK|WBR)$/i.test(element.tagName)) {
    throw new TypeError(`applyBlorp() cannot attach optical layers to void element <${element.tagName.toLowerCase()}>.`);
  }

  if (instanceRegistry.has(element)) {
    instanceRegistry.get(element).update(options);
    return element;
  }

  const inst = new BlorpInstance(element, options);
  instanceRegistry.set(element, inst);

  /**
   * Smoothly updates any optical parameter on this element in real time.
   * @param {BlorpOptions} [newOptions={}]
   */
  element.updateBlorp = (newOptions = {}) => {
    inst.update(newOptions);
    return element;
  };

  /**
   * Cleanly removes SVG filters, injected optical layers, observers, and event listeners.
   */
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
 * `<blorp-ui refraction="0.6" dispersion="2.0">Click me</blorp-ui>`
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
