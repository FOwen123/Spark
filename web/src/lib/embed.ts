// Sandboxed embed controller registry, strict untrusted message parser, and offscreen capture bridge.
import { subtreeIds } from "./animation";
import type { DocStore } from "./doc";

export type EmbedStatus = {
  mounted: boolean;
  loaded: boolean;
  scripts: string[];
  errors: string[];
};

export type EmbedInboundMessage =
  | { type: "spark:embed:ready"; scripts: string[] }
  | { type: "spark:embed:error"; message: string }
  | { type: "spark:embed:seeked"; time: number; reqId?: number }
  | {
      type: "spark:embed:captured";
      reqId: number;
      dataUrl?: string;
      error?: string;
    };

const MAX_SCRIPTS = 64;
const MAX_ERROR_LEN = 2000;
const MAX_ERRORS = 50;

/**
 * Validates raw postMessage payloads from sandboxed embed iframes.
 * Treats all input as untrusted data: only the four known embed->parent shapes pass.
 */
export function parseEmbedMessage(data: unknown): EmbedInboundMessage | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  const t = d.type;
  if (t === "spark:embed:ready") {
    const raw = Array.isArray(d.scripts) ? d.scripts : [];
    const scripts = raw.filter((s): s is string => typeof s === "string" && s.length > 0 && s.length <= 2048).slice(0, MAX_SCRIPTS);
    return { type: "spark:embed:ready", scripts };
  }
  if (t === "spark:embed:error") {
    if (typeof d.message !== "string") return null;
    return {
      type: "spark:embed:error",
      message: d.message.slice(0, MAX_ERROR_LEN),
    };
  }
  if (t === "spark:embed:seeked") {
    if (typeof d.time !== "number" || !Number.isFinite(d.time) || d.time < 0) return null;
    const reqId = typeof d.reqId === "number" && Number.isFinite(d.reqId) ? d.reqId : undefined;
    return { type: "spark:embed:seeked", time: d.time, reqId };
  }
  if (t === "spark:embed:captured") {
    if (typeof d.reqId !== "number" || !Number.isFinite(d.reqId)) return null;
    const dataUrl = typeof d.dataUrl === "string" && d.dataUrl.startsWith("data:image/png;base64,") ? d.dataUrl : undefined;
    const error = typeof d.error === "string" ? d.error.slice(0, MAX_ERROR_LEN) : undefined;
    return { type: "spark:embed:captured", reqId: d.reqId, dataUrl, error };
  }
  return null;
}

export type EmbedController = {
  play: () => void;
  pause: () => void;
  seek: (timeMs: number) => void;
  restart: () => void;
};

type LiveEntry = {
  key: string;
  iframe: HTMLIFrameElement;
  reload: (paused: boolean) => void;
  status: EmbedStatus;
  mode: "live" | "paused";
  /** Known virtual time when paused (ms), or null while running live. */
  pausedTime: number | null;
  /** Pending seek timestamp to send as soon as the reloaded iframe reports ready. */
  pendingSeek: number | null;
  controller: EmbedController;
};

class EmbedRegistry {
  private byKey = new Map<string, LiveEntry>();
  private byWindow = new Map<MessageEventSource, LiveEntry>();
  private listening = false;

  private ensureListener() {
    if (this.listening || typeof window === "undefined") return;
    this.listening = true;
    window.addEventListener("message", (ev: MessageEvent) => {
      // Sandboxed iframes without allow-same-origin always have opaque origin "null".
      if (ev.origin !== "null" || !ev.source) return;
      const entry = this.byWindow.get(ev.source);
      if (!entry || entry.iframe.contentWindow !== ev.source) return;
      const msg = parseEmbedMessage(ev.data);
      if (!msg) return;
      if (msg.type === "spark:embed:ready") {
        entry.status.loaded = true;
        entry.status.scripts = msg.scripts;
        if (entry.pendingSeek !== null) {
          const t = entry.pendingSeek;
          entry.pendingSeek = null;
          entry.iframe.contentWindow?.postMessage({ type: "spark:embed:seek", time: t }, "*");
          if (entry.mode === "live") entry.iframe.contentWindow?.postMessage({ type: "spark:embed:play" }, "*");
          else entry.pausedTime = t;
        }
      } else if (msg.type === "spark:embed:error") {
        if (entry.status.errors.length < MAX_ERRORS) {
          entry.status.errors = [...entry.status.errors, msg.message];
        }
      } else if (msg.type === "spark:embed:seeked") {
        entry.pausedTime = msg.time;
      }
    });
  }

  private key(fileId: string, nodeId: string) {
    return `${fileId}:${nodeId}`;
  }

  register(fileId: string, nodeId: string, iframe: HTMLIFrameElement, reload: (paused: boolean) => void): () => void {
    this.ensureListener();
    const k = this.key(fileId, nodeId);
    const entry: LiveEntry = {
      key: k,
      iframe,
      reload,
      status: { mounted: true, loaded: false, scripts: [], errors: [] },
      mode: "live",
      pausedTime: null,
      pendingSeek: null,
      controller: {
        play: () => {
          entry.mode = "live";
          entry.pausedTime = null;
          // A reload is on its way: it seeks to pendingSeek when ready, then plays (see the ready handler).
          if (!entry.status.loaded) return;
          entry.pendingSeek = null;
          entry.iframe.contentWindow?.postMessage({ type: "spark:embed:play" }, "*");
        },
        pause: () => {
          entry.mode = "paused";
          entry.iframe.contentWindow?.postMessage({ type: "spark:embed:pause" }, "*");
        },
        seek: (timeMs: number) => {
          const t = Math.max(0, timeMs);
          // A reload is already on its way: it steps forward to whatever target is newest.
          if (!entry.status.loaded && entry.pendingSeek !== null) {
            entry.pendingSeek = t;
            entry.mode = "paused";
            return;
          }
          if (entry.mode === "paused" && entry.pausedTime !== null && t >= entry.pausedTime && entry.status.loaded) {
            entry.pausedTime = t;
            entry.iframe.contentWindow?.postMessage({ type: "spark:embed:seek", time: t }, "*");
          } else {
            // Seeking backward or from live playback reloads paused at t=0, then steps forward.
            entry.status.loaded = false;
            entry.status.errors = [];
            entry.mode = "paused";
            entry.pausedTime = 0;
            entry.pendingSeek = t;
            entry.reload(true);
          }
        },
        restart: () => {
          entry.status.loaded = false;
          entry.status.errors = [];
          entry.mode = "live";
          entry.pausedTime = null;
          entry.pendingSeek = null;
          entry.reload(false);
        },
      },
    };
    this.byKey.set(k, entry);
    if (iframe.contentWindow) this.byWindow.set(iframe.contentWindow, entry);
    return () => {
      if (this.byKey.get(k) === entry) this.byKey.delete(k);
      for (const [win, e] of this.byWindow) {
        if (e === entry) this.byWindow.delete(win);
      }
    };
  }

  getStatus(fileId: string, nodeId: string): EmbedStatus {
    const entry = this.byKey.get(this.key(fileId, nodeId));
    if (!entry) return { mounted: false, loaded: false, scripts: [], errors: [] };
    return {
      mounted: true,
      loaded: entry.status.loaded,
      scripts: [...entry.status.scripts],
      errors: [...entry.status.errors],
    };
  }

  /** Whether any embed of this file is mounted (a cheap check before walking an artboard). */
  hasFile(fileId: string): boolean {
    for (const k of this.byKey.keys()) if (k.startsWith(`${fileId}:`)) return true;
    return false;
  }

  embedsInBoard(store: DocStore, boardId: string): EmbedController[] {
    const out: EmbedController[] = [];
    for (const id of subtreeIds(store, boardId)) {
      const n = store.nodes.get(id);
      if (n?.kind !== "embed" || n.hidden) continue;
      const entry = this.byKey.get(this.key(store.file.id, id));
      if (entry) out.push(entry.controller);
    }
    return out;
  }
}

export const embedRegistry = new EmbedRegistry();

let nextCaptureId = 1;

/**
 * Mounts a throwaway offscreen sandboxed iframe for `(fileId, nodeId)`, seeks it to `time` ms,
 * asks its inlined `modern-screenshot` runtime to capture a PNG, and returns the `data:image/png` URL.
 */
export function captureEmbed(fileId: string, nodeId: string, opts: { width: number; height: number; scale: number; time: number }): Promise<string> {
  const reqId = nextCaptureId++;
  return new Promise<string>((resolve, reject) => {
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.style.cssText = `position:fixed;left:-200000px;top:0;width:${Math.max(1, Math.round(opts.width))}px;height:${Math.max(1, Math.round(opts.height))}px;border:0;pointer-events:none;`;
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      iframe.remove();
      fn();
    };
    const timer = window.setTimeout(() => finish(() => reject(new Error("embed capture timed out"))), 10000);
    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== "null" || ev.source !== iframe.contentWindow) return;
      const msg = parseEmbedMessage(ev.data);
      if (!msg) return;
      if (msg.type === "spark:embed:ready") {
        iframe.contentWindow?.postMessage({ type: "spark:embed:seek", time: Math.max(0, opts.time), reqId }, "*");
      } else if (msg.type === "spark:embed:seeked" && msg.reqId === reqId) {
        iframe.contentWindow?.postMessage(
          {
            type: "spark:embed:capture",
            reqId,
            width: opts.width,
            height: opts.height,
            scale: opts.scale,
          },
          "*",
        );
      } else if (msg.type === "spark:embed:captured" && msg.reqId === reqId) {
        if (msg.dataUrl) finish(() => resolve(msg.dataUrl as string));
        else finish(() => reject(new Error(msg.error ?? "embed capture failed")));
      }
    };
    window.addEventListener("message", onMessage);
    iframe.src = `/embed/${encodeURIComponent(fileId)}/${encodeURIComponent(nodeId)}?paused=1&cap=${reqId}`;
    document.body.appendChild(iframe);
  });
}

/** Simple deterministic hash of a string, used to bust iframe URLs when embed HTML changes. */
export function hashString(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}
