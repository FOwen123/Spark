# Animation in Spark

Spark supports two kinds of motion: CSS `@keyframes` stored at the document level for standard layers, and sandboxed `<spark-embed>` layers for JavaScript animation libraries.

## CSS `@keyframes`

Include a `<style>` block with `@keyframes` rules inside `write_html`, and reference them from inline `animation` styles on your elements:

```html
<style>
  @keyframes float-up {
    from { opacity: 0; transform: translateY(16px); }
    to { opacity: 1; transform: translateY(0); }
  }
</style>
<div layer-name="Hero card" style="width: 320px; padding: 24px; background: #111; color: #fff; border-radius: 12px; animation: float-up 600ms ease-out both">
  Motion that ships as real CSS.
</div>
```

- Only `@keyframes` (and `@-webkit-keyframes`, stored under the same name) are read from `<style>` blocks; all other CSS rules in `<style>` are ignored and reported in `notes`. Keep element styling inline.
- Keyframe names must be CSS identifiers (`[A-Za-z_-][A-Za-z0-9_-]*`, not starting with a digit or `--`). Writing a different body under an existing name overwrites it and notes the change.
- To create, edit, or delete a keyframe without inserting layers, call `set_keyframes({ name, css })` (pass `css: null` to remove it). `get_basic_info` lists all keyframe names defined in the file.
- **Prefer `transform` and `opacity`.** Animating layout properties (`width`, `height`, `top`, `left`, `right`, `bottom`, `margin*`, `padding*`, `inset`, `font-size`, `gap`, `flex-basis`) forces browser reflow on every frame and triggers a hint in tool notes. Use `transform: translate(...)`, `scale(...)`, `rotate(...)` and `opacity` whenever you can.
- Canvas measurements always reflect the layer's rest layout (un-animated), so alignment, snapping, and `get_node_info` stay stable while animations play.

## Inspecting motion with `get_screenshot`

`get_screenshot` (and raster `export`) accept an optional `time` parameter in milliseconds:

- **Omit `time`** to capture the **rest state** (CSS animations cancelled, embeds at `t = 0`).
- **Pass `time` (ms)** to pause all CSS animations and embeds in the target subtree at that exact timestamp before capturing. Sample several points along the timeline — for example `time: 0`, `time: 300`, and `time: 600` — to confirm entrance states, midpoints, and final resting frames.

## Sandboxed embeds (`<spark-embed>`)

When a design needs timeline choreography, physics springs, vector state machines, or 3D scenes, create an `embed` layer via `write_html` using `<spark-embed>`:

```html
<spark-embed layer-name="Spring badge" style="width: 320px; height: 180px; border-radius: 12px; overflow: hidden">
  <!-- Inner HTML (markup, <style>, <script>) is kept verbatim inside the sandbox -->
</spark-embed>
```

- Size and positioning come from the `style` attribute on `<spark-embed>` just like any other layer; its inner HTML is stored verbatim as the embed body. Scripts outside `<spark-embed>` are still stripped.
- Embeds run inside a sandboxed `<iframe>` (`sandbox="allow-scripts"`, never `allow-same-origin`) with a strict Content Security Policy that allows inline scripts, WebAssembly, and scripts/assets from `cdn.jsdelivr.net`, `unpkg.com`, `cdnjs.cloudflare.com`, and `esm.sh`. Embeds cannot access Spark's DOM, tokens, or local server.
- Spark injects a controllable clock before your scripts run, so the inspector's playback controls and `get_screenshot({ time })` can pause, scrub, and capture `requestAnimationFrame`, timers, and CSS animations inside the embed.
- Call `get_embed_status({ nodeId })` to check whether the embed loaded, which external script sources it requested, and any runtime errors or unhandled promise rejections it threw.
- Embeds you add while the file is open in Spark run right away. Embeds that were already in the file when Spark opened it, and copies of them, stay a still placeholder until the user presses Play in the Animation section; `get_embed_status` then reports `waitingForPlay: true`, and screenshots show the placeholder. Ask the user to press Play rather than recreating the embed.
- **WebGL note:** Screenshots capture `<canvas>` elements by reading back their drawing buffer. For WebGL (such as Three.js), initialize the renderer with `preserveDrawingBuffer: true` or captures may appear blank.
- Static SVG and PDF exports render embeds as neutral placeholder boxes; HTML and JSX exports emit `<iframe sandbox="allow-scripts" srcdoc="…">`.

### GSAP

```html
<spark-embed layer-name="GSAP cards" style="width: 400px; height: 220px">
  <style>
    body { display: flex; align-items: center; justify-content: center; gap: 12px; background: #0f0f10; }
    .dot { width: 32px; height: 32px; border-radius: 8px; background: #ffffff; }
  </style>
  <div class="dot"></div>
  <div class="dot"></div>
  <div class="dot"></div>
  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script>
    gsap.fromTo(".dot", { y: 24, opacity: 0.2 }, { y: -24, opacity: 1, duration: 0.8, stagger: 0.12, repeat: -1, yoyo: true, ease: "power2.inOut" });
  </script>
</spark-embed>
```

### Motion (`motion.dev`)

```html
<spark-embed layer-name="Motion pill" style="width: 360px; height: 160px">
  <style>
    body { display: grid; place-items: center; background: #fafafa; font-family: system-ui, sans-serif; }
    .pill { padding: 12px 24px; border-radius: 999px; background: #111; color: #fff; font-weight: 600; }
  </style>
  <div class="pill">Launch</div>
  <script type="module">
    import { animate } from "https://esm.sh/motion";
    animate(".pill", { scale: [0.92, 1.06, 0.92] }, { duration: 1.4, repeat: Infinity, ease: "easeInOut" });
  </script>
</spark-embed>
```

### Lottie (`dotlottie-web`)

```html
<spark-embed layer-name="Lottie icon" style="width: 240px; height: 240px">
  <canvas id="lottie" width="240" height="240" style="width: 100%; height: 100%; display: block"></canvas>
  <script type="module">
    import { DotLottie } from "https://cdn.jsdelivr.net/npm/@lottiefiles/dotlottie-web/+esm";
    new DotLottie({
      canvas: document.getElementById("lottie"),
      src: "https://cdn.jsdelivr.net/npm/@lottiefiles/dotlottie-web/dist/animation.lottie",
      loop: true,
      autoplay: true,
    });
  </script>
</spark-embed>
```

### Rive (`@rive-app/canvas`)

```html
<spark-embed layer-name="Rive canvas" style="width: 320px; height: 240px">
  <canvas id="rive" width="320" height="240" style="width: 100%; height: 100%; display: block"></canvas>
  <script src="https://unpkg.com/@rive-app/canvas@2"></script>
  <script>
    new rive.Rive({
      src: "https://cdn.jsdelivr.net/gh/rive-app/rive-examples@main/public/vehicles.riv",
      canvas: document.getElementById("rive"),
      autoplay: true,
    });
  </script>
</spark-embed>
```
