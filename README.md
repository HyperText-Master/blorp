# Blorp UI

Standalone, zero-dependency JavaScript ES module library for liquid glass UI with real-time SVG optical refraction, barrel lensing, chromatic dispersion, Fresnel glaze, and curved rim caustics.

## Quick Import (Browser ES Module)
```js
import { createBlorp, applyBlorp } from 'https://cdn.jsdelivr.net/gh/HyperText-Master/YOUR_REPO@main/index.js';
```

Or install via GitHub:
```js
npm install github:HyperText-Master/blorp
```
APIs

1.  ```createBlorp(tagName, options)``` — Creates and returns a new DOM element
    wrapped in Blorp liquid glass.
2.  ```applyBlorp(element, options)``` — Enhances an existing DOM element into a Blorp
    surface.
3.  ```<blorp-ui>``` — Registered Custom Web Component (```<blorp-ui
    curvature="999">Click me</blorp-ui>```).
4.  Element Methods:
      - ```element.updateBlorp(newOptions)``` — Updates any option smoothly in real
        time.
      - ```element.destroyBlorp()``` — Cleanly removes SVG filters, layers, observers,
        and event listeners.

Example Usage
```js
<script type="module">
  import { createBlorp, applyBlorp } from 'https://cdn.jsdelivr.net/gh/HyperText-Master/blorp@v1.0.0/index.js';

  const btn = createBlorp('button', { curvature: 999 });
  btn.textContent = 'Blorp Button';
  document.body.appendChild(btn);

  const card = document.querySelector('#my-card');
  applyBlorp(card, { blur: 14, curvature: 24 });
</script>

<blorp-ui refraction="0.85" dispersion="1.2" curvature="999">Liquid Glass</blorp-ui>
```

Options & Defaults

| Option                                        | Default                       | Range / Values                      | Description                              |
| --------------------------------------------- | ----------------------------- | ----------------------------------- | ---------------------------------------- |
| `refraction`                                  | `0.6`                         | `0` – `2`                           | Background optical displacement strength |
| `refractionPattern`                           | `'lensing'`                   | `'lensing' \| 'liquid' \| 'ripple'` | Lens distortion geometry                 |
| `chromaticDispersion` *(alias: `dispersion`)* | `2.0`                         | `0` – `2`                           | RGB prismatic edge separation            |
| `domeCurve`                                   | `0.7`                         | `0` – `2`                           | Center-to-edge barrel warp               |
| `blur`                                        | `2`                           | `0` – `64` (px)                     | Backdrop blur depth                      |
| `bezelWidth`                                  | `8`                           | `0` – `40` (px)                     | Curved glossy rim thickness              |
| `specularIntensity`                           | `0.9`                         | `0` – `1`                           | Rim highlight brightness                 |
| `causticStrength`                             | `0.85`                        | `0` – `1`                           | Inner caustic edge concentration         |
| `curvature` *(alias: `borderRadius`)*         | `24`                          | `>= 0` (px)                         | Corner radius (`999` for pills)          |
| `tint`                                        | `'rgba(255, 255, 255, 0.12)'` | CSS color                           | Glass color overlay                      |
| `fresnel`                                     | `0.78`                        | `0` – `1`                           | Glancing surface sheen                   |
| `saturation`                                  | `1.3`                         | `0.2` – `3`                         | Backdrop saturation multiplier           |
| `brightness`                                  | `1.03`                        | `0.4` – `2`                         | Backdrop brightness multiplier           |
| `elevation`                                   | `1.1`                         | `0` – `2.5`                         | Drop shadow & caustic bounce depth       |
| `lightAngle`                                  | `315`                         | `0` – `360` (deg)                   | Specular & caustic light direction       |
| `liquidScale`                                 | `1.0`                         | `0.2` – `3`                         | Frequency for `'liquid'` & `'ripple'`    |
| `interactive`                                 | `true`                        | `boolean`                           | Hover optical swell & pointer Fresnel    |

Browser Note: Real-time SVG backdrop-filter warping runs on Chromium browsers
(Chrome, Edge, Brave, Opera, Android Chrome); Safari and Firefox fall back
cleanly to frosted blur with full vector rim caustics. Ensure colorful
backgrounds, images, or text sit behind Blorp elements so refraction is visible.

