//! Sandboxed embed iframe endpoint (`/embed/{file}/{node}`) and its virtual-clock/capture runtime.
//!
//! Spark's own pages enforce `Content-Security-Policy: script-src 'self'`, which `about:srcdoc`
//! iframes inherit under CSP3. Serving the Spark-built embed wrapper from `/embed/{file}/{node}`
//! with `Content-Security-Policy: sandbox allow-scripts; <EMBED_CSP>` keeps the iframe in a unique
//! opaque origin (`null`) while letting its own strict CSP govern inline and CDN scripts.

use std::{path::Path, sync::OnceLock};

use axum::{
    extract::{Path as AxumPath, Query, State},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use spark_core::{NodeId, NodeKind, codegen::EMBED_CSP};

use crate::AppState;

#[derive(Deserialize)]
pub struct EmbedQuery {
    /// `1` starts the virtual clock paused at t=0 (used for offscreen capture and backward seek).
    pub paused: Option<u8>,
}

/// Runtime injected before any user script inside the sandboxed embed iframe.
/// Provides a controllable clock (rAF, performance.now, Date.now, timers, Web Animations),
/// forwards load/script info and errors to the parent, and captures screenshots via the inlined
/// `modern-screenshot` bundle.
const EMBED_RUNTIME_JS: &str = r##"(function() {
  "use strict";
  const startPaused = Boolean(window.__SPARK_EMBED_PAUSED__);
  try { delete window.__SPARK_EMBED_PAUSED__; } catch (_) {}

  const origRAF = window.requestAnimationFrame.bind(window);
  const origCAF = window.cancelAnimationFrame.bind(window);
  const origPerfNow = performance.now.bind(performance);
  const origDateNow = Date.now.bind(Date);
  const origST = window.setTimeout.bind(window);
  const origCT = window.clearTimeout.bind(window);
  const origSI = window.setInterval.bind(window);
  const origCI = window.clearInterval.bind(window);

  const liveBasePerf = origPerfNow();
  const liveBaseDate = origDateNow();
  let mode = startPaused ? "paused" : "live";
  let virtualTime = 0;
  let pauseOffset = 0;
  let hasStepped = false;

  function post(msg) {
    try { window.parent.postMessage(msg, "*"); } catch (_) {}
  }

  function reportError(err) {
    const message = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
    post({ type: "spark:embed:error", message });
  }

  function nowMs() {
    return mode === "live" ? (origPerfNow() - liveBasePerf - pauseOffset) : virtualTime;
  }

  try {
    Object.defineProperty(performance, "now", { configurable: true, writable: true, value: () => nowMs() });
  } catch (_) {
    try { performance.now = () => nowMs(); } catch (_) {}
  }
  Date.now = () => Math.floor(liveBaseDate + nowMs());

  // ---- rAF queue -----------------------------------------------------------
  let nextRafId = 1;
  const rafQueue = new Map();
  let nativeRafId = null;

  function flushLiveRaf() {
    nativeRafId = null;
    if (mode !== "live") return;
    const t = nowMs();
    virtualTime = t;
    const batch = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of batch) {
      try { cb(t); } catch (e) { reportError(e); }
    }
    if (rafQueue.size > 0 && mode === "live" && nativeRafId === null) {
      nativeRafId = origRAF(flushLiveRaf);
    }
  }

  window.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    if (mode === "live" && nativeRafId === null) {
      nativeRafId = origRAF(flushLiveRaf);
    }
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    rafQueue.delete(id);
  };

  // ---- Timers --------------------------------------------------------------
  let nextTimerId = 1;
  const timers = new Map();

  function runTimer(entry) {
    try {
      if (typeof entry.fn === "function") entry.fn(...entry.args);
    } catch (e) {
      reportError(e);
    }
  }

  function scheduleNativeTimer(entry) {
    if (mode !== "live") return;
    const delay = Math.max(0, entry.fireAt - nowMs());
    entry.nativeId = origST(() => {
      entry.nativeId = null;
      if (!timers.has(entry.id) || mode !== "live") return;
      const cur = nowMs();
      virtualTime = cur;
      if (entry.interval !== null) {
        entry.fireAt = cur + entry.interval;
        scheduleNativeTimer(entry);
      } else {
        timers.delete(entry.id);
      }
      runTimer(entry);
    }, delay);
  }

  window.setTimeout = (fn, delay = 0, ...args) => {
    const id = nextTimerId++;
    const d = Math.max(0, Number(delay) || 0);
    const entry = { id, fn, args, fireAt: nowMs() + d, interval: null, nativeId: null };
    timers.set(id, entry);
    if (mode === "live") scheduleNativeTimer(entry);
    return id;
  };
  window.clearTimeout = (id) => {
    const e = timers.get(id);
    if (e) {
      if (e.nativeId !== null) origCT(e.nativeId);
      timers.delete(id);
    }
  };
  window.setInterval = (fn, delay = 0, ...args) => {
    const id = nextTimerId++;
    const d = Math.max(4, Number(delay) || 0);
    const entry = { id, fn, args, fireAt: nowMs() + d, interval: d, nativeId: null };
    timers.set(id, entry);
    if (mode === "live") scheduleNativeTimer(entry);
    return id;
  };
  window.clearInterval = window.clearTimeout;

  // ---- Playback & seek -----------------------------------------------------
  function cssAnims() {
    return typeof document.getAnimations === "function" ? document.getAnimations() : [];
  }

  function pauseAll() {
    if (mode === "live") {
      virtualTime = nowMs();
      mode = "paused";
    }
    if (nativeRafId !== null) {
      origCAF(nativeRafId);
      nativeRafId = null;
    }
    for (const e of timers.values()) {
      if (e.nativeId !== null) {
        origCT(e.nativeId);
        e.nativeId = null;
      }
    }
    for (const a of cssAnims()) {
      try { a.pause(); } catch (_) {}
    }
  }

  function playAll() {
    if (mode !== "live") {
      pauseOffset = (origPerfNow() - liveBasePerf) - virtualTime;
      mode = "live";
    }
    for (const e of timers.values()) {
      if (e.nativeId === null) scheduleNativeTimer(e);
    }
    if (rafQueue.size > 0 && nativeRafId === null) {
      nativeRafId = origRAF(flushLiveRaf);
    }
    for (const a of cssAnims()) {
      try { a.play(); } catch (_) {}
    }
  }

  function fireDueTimers(upTo) {
    let guard = 0;
    while (guard++ < 5000) {
      let earliest = null;
      for (const e of timers.values()) {
        if (e.fireAt <= upTo && (!earliest || e.fireAt < earliest.fireAt)) earliest = e;
      }
      if (!earliest) break;
      virtualTime = earliest.fireAt;
      if (earliest.interval !== null) {
        earliest.fireAt += earliest.interval;
      } else {
        timers.delete(earliest.id);
      }
      runTimer(earliest);
    }
  }

  function flushOneRaf(at) {
    virtualTime = at;
    const batch = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of batch) {
      try { cb(at); } catch (e) { reportError(e); }
    }
  }

  // Virtual time each animation first showed up, so ones made later by timers seek relative to it.
  const animStart = new WeakMap();
  function noteAnims() {
    for (const a of cssAnims()) if (!animStart.has(a)) animStart.set(a, virtualTime);
  }

  function seekTo(target) {
    const t = Math.max(0, Number(target) || 0);
    pauseAll();
    const STEP = 1000 / 60;
    if (t <= virtualTime) {
      if (!hasStepped) {
        hasStepped = true;
        fireDueTimers(virtualTime);
        flushOneRaf(virtualTime);
      }
    } else {
      noteAnims();
      let guard = 0;
      while (virtualTime < t && guard++ < 6000) {
        hasStepped = true;
        const next = Math.min(t, virtualTime + STEP);
        fireDueTimers(next);
        flushOneRaf(next);
        noteAnims();
        if (next >= t) break;
      }
    }
    virtualTime = t;
    for (const a of cssAnims()) {
      try {
        a.pause();
        a.currentTime = Math.max(0, t - (animStart.get(a) ?? 0));
      } catch (_) {}
    }
  }

  // ---- Error & ready reporting ---------------------------------------------
  window.addEventListener("error", (ev) => {
    const target = ev.target;
    if (target && target !== window && target.tagName === "SCRIPT" && target.src) {
      post({ type: "spark:embed:error", message: "Failed to load script: " + target.src });
      return;
    }
    const errMsg = ev.error && typeof ev.error === "object" && "message" in ev.error ? ev.error.message : ev.message;
    post({ type: "spark:embed:error", message: String(errMsg || "Script error") });
  }, true);

  window.addEventListener("unhandledrejection", (ev) => {
    reportError(ev.reason);
  });

  function collectScripts() {
    const out = [];
    for (const s of document.querySelectorAll("script")) {
      if (s.hasAttribute("data-spark-runtime")) continue;
      const src = s.getAttribute("src");
      if (src) out.push(src);
      if (s.type === "module" && s.textContent) {
        const re = /\bfrom\s*["'](https?:\/\/[^"']+)["']/g;
        let m;
        while ((m = re.exec(s.textContent)) !== null) out.push(m[1]);
      }
    }
    return out;
  }

  function onReady() {
    if (startPaused) {
      for (const a of cssAnims()) {
        try {
          a.pause();
          a.currentTime = 0;
        } catch (_) {}
      }
    }
    post({ type: "spark:embed:ready", scripts: collectScripts() });
  }

  if (document.readyState === "complete") {
    onReady();
  } else {
    window.addEventListener("load", onReady, { once: true });
  }

  // ---- Capture -------------------------------------------------------------
  async function capture(reqId, width, height, scale) {
    const ms = window.modernScreenshot;
    if (!ms || typeof ms.createContext !== "function" || typeof ms.domToPng !== "function") {
      post({ type: "spark:embed:captured", reqId, error: "modern-screenshot bundle unavailable" });
      return;
    }
    try {
      const w = Number(width) || document.documentElement.clientWidth || window.innerWidth || 1;
      const h = Number(height) || document.documentElement.clientHeight || window.innerHeight || 1;
      const s = Number(scale) || 1;
      const ctx = await ms.createContext(document.documentElement, {
        width: w,
        height: h,
        scale: s,
        onCloneEachNode: (cloned) => {
          if (cloned && cloned.style) cloned.style.animation = "none";
        },
      });
      // Opaque-origin iframes with frame-src 'none' cannot access a nested sandbox iframe.
      ctx.sandbox = { contentWindow: null, remove() {} };
      let dataUrl;
      try {
        dataUrl = await ms.domToPng(ctx);
      } finally {
        ms.destroyContext(ctx);
      }
      post({ type: "spark:embed:captured", reqId, dataUrl });
    } catch (err) {
      post({ type: "spark:embed:captured", reqId, error: String(err) });
    }
  }

  // ---- Parent message listener ---------------------------------------------
  window.addEventListener("message", (ev) => {
    if (ev.source !== window.parent) return;
    const d = ev.data;
    if (!d || typeof d !== "object") return;
    if (d.type === "spark:embed:play") {
      playAll();
    } else if (d.type === "spark:embed:pause") {
      pauseAll();
    } else if (d.type === "spark:embed:seek") {
      seekTo(d.time);
      post({ type: "spark:embed:seeked", time: virtualTime, reqId: d.reqId });
    } else if (d.type === "spark:embed:capture") {
      capture(d.reqId, d.width, d.height, d.scale);
    }
  });
})();"##;

fn escape_script_close(js: &str) -> String {
    let mut out = String::with_capacity(js.len());
    let lower = js.to_ascii_lowercase();
    let mut i = 0;
    while let Some(pos) = lower[i..].find("</script") {
        let abs = i + pos;
        out.push_str(&js[i..abs]);
        out.push_str("<\\/");
        out.push_str(&js[abs + 2..abs + 8]);
        i = abs + 8;
    }
    out.push_str(&js[i..]);
    out
}

fn load_modern_screenshot(web_dir: Option<&Path>) -> Option<String> {
    static CACHE: OnceLock<Option<String>> = OnceLock::new();
    if let Some(cached) = CACHE.get() {
        return cached.clone();
    }
    let mut candidates = Vec::new();
    if let Some(dir) = web_dir {
        candidates.push(dir.join("static/modern-screenshot.js"));
        candidates.push(dir.join("../node_modules/modern-screenshot/dist/index.js"));
    }
    candidates
        .push(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/node_modules/modern-screenshot/dist/index.js"));
    let found = candidates.into_iter().find_map(|p| std::fs::read_to_string(p).ok()).map(|s| escape_script_close(&s));
    if found.is_some() {
        let _ = CACHE.set(found.clone());
    }
    found
}

/// Builds the full sandboxed wrapper HTML for an embed node's inner HTML.
pub fn build_wrapper(body_html: &str, paused: bool, modern_screenshot: Option<&str>) -> String {
    let ms_tag = modern_screenshot.map(|js| format!("<script data-spark-runtime>{js}</script>")).unwrap_or_default();
    let paused_flag = if paused { "true" } else { "false" };
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"{EMBED_CSP}\"><style>html,body{{margin:0;padding:0;width:100%;height:100%;overflow:hidden;}}</style>{ms_tag}<script data-spark-runtime>window.__SPARK_EMBED_PAUSED__={paused_flag};</script><script data-spark-runtime>{EMBED_RUNTIME_JS}</script></head><body>{body_html}</body></html>"
    )
}

/// Serves an embed node's sandboxed iframe document.
pub async fn frame(
    State(app): State<AppState>,
    AxumPath((file, node)): AxumPath<(String, String)>,
    Query(q): Query<EmbedQuery>,
) -> Response {
    let Some(doc) = app.hub.get(&file) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(id) = node.parse::<NodeId>() else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let html = {
        let d = doc.lock().unwrap();
        let Some(n) = d.editor.doc.node(id).filter(|n| n.kind == NodeKind::Embed) else {
            return StatusCode::NOT_FOUND.into_response();
        };
        n.html.clone().unwrap_or_default()
    };
    let ms = load_modern_screenshot(app.web_dir.as_deref());
    let body = build_wrapper(&html, q.paused == Some(1), ms.as_deref());
    let csp = format!("sandbox allow-scripts; {EMBED_CSP}");
    let mut res = (
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8")),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        body,
    )
        .into_response();
    if let Ok(v) = HeaderValue::from_str(&csp) {
        res.headers_mut().insert(header::CONTENT_SECURITY_POLICY, v);
    }
    res
}
