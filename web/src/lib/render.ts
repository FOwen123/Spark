// Rasterizes a node for agents (get_screenshot) and exports: the node's artboard renders off
// screen, independent of the camera and culling, and the node is drawn to a PNG.
import { domToPng } from "modern-screenshot";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { ElementRegistry, NodeEl, OffscreenEmbed } from "../components/NodeTree";
import { restartBoardAnimations } from "./animation";
import { type DocStore, keyframesCss, themeCss, tokenVars } from "./doc";
import { captureEmbed } from "./embed";
import { loadFonts } from "./fonts";

const MAX_SIDE = 4096;

const frames = (n: number) => new Promise<void>((r) => {
  const step = (k: number) => (k <= 0 ? r() : requestAnimationFrame(() => step(k - 1)));
  step(n);
});

async function imagesReady(root: HTMLElement) {
  const urls = new Set<string>();
  for (const el of root.querySelectorAll<HTMLElement>("*")) {
    const bg = getComputedStyle(el).backgroundImage;
    for (const m of bg.matchAll(/url\("?([^")]+)"?\)/g)) urls.add(m[1]);
  }
  await Promise.all([...urls].map((u) => new Promise<void>((r) => {
    const img = new Image();
    img.onload = img.onerror = () => r();
    img.src = u;
  })));
}

/** Renders `nodeId`'s artboard off screen with its fonts loaded, runs `use` on the registered elements, then cleans up. */
async function offscreen<T>(store: DocStore, nodeId: string, use: (reg: Map<string, HTMLElement | SVGElement>, boardId: string) => Promise<T>): Promise<T> {
  const board = store.artboardOf(nodeId);
  if (!board) throw new Error(`node ${nodeId} is not on a page`);
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;left:-200000px;top:0;pointer-events:none;contain:layout style;";
  for (const [name, value] of Object.entries(tokenVars(store.tokens))) host.style.setProperty(name, value);
  host.dataset.tokens = store.file.id;
  // React owns the host's children, so theme and keyframe rules go in the head.
  const themes = document.createElement("style");
  themes.textContent = themeCss(store.file.id, store.tokens);
  const kfs = document.createElement("style");
  kfs.textContent = keyframesCss(store.keyframes);
  document.head.appendChild(themes);
  document.head.appendChild(kfs);
  document.body.appendChild(host);
  const reg = new Map<string, HTMLElement | SVGElement>();
  const root = createRoot(host);
  try {
    await loadFonts(store);
    root.render(
      createElement(
        OffscreenEmbed.Provider,
        { value: true },
        createElement(ElementRegistry.Provider, { value: reg }, createElement(NodeEl, { store, id: board })),
      ),
    );
    await frames(2);
    await document.fonts.ready;
    return await use(reg, board);
  } finally {
    root.unmount();
    host.remove();
    themes.remove();
    kfs.remove();
  }
}

/** Renders `nodeId` to a base64 PNG at `scale` (capped at 4096 px per side). Omit `time` for rest state. */
export function renderToPng(store: DocStore, nodeId: string, scale: number, time?: number): Promise<string> {
  return offscreen(store, nodeId, async (reg, boardId) => {
    const boardEl = reg.get(boardId) as HTMLElement | undefined;
    const el = reg.get(nodeId) as HTMLElement | undefined;
    if (!el) throw new Error(`node ${nodeId} did not render`);
    await imagesReady(el);
    // Short animations can finish while fonts and images load, which drops them from getAnimations().
    if (time !== undefined) restartBoardAnimations(store, boardId, boardEl);

    const anims = boardEl && typeof boardEl.getAnimations === "function" ? boardEl.getAnimations({ subtree: true }) : [];
    if (time === undefined) {
      // Rest state: cancel all animations in the throwaway offscreen copy.
      for (const a of anims) a.cancel();
      for (const node of [el, ...el.querySelectorAll<HTMLElement>("*")]) {
        if (node.style.animation || node.style.animationName) node.style.animation = "none";
      }
      await frames(1);
    } else {
      for (const a of anims) {
        a.pause();
        try {
          a.currentTime = time;
        } catch {
          // ignore unseekable animations
        }
      }
      await frames(1);
    }

    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) throw new Error("the node has no visible size");
    const s = Math.min(scale, MAX_SIDE / Math.max(r.width, r.height));

    // Capture sandboxed embed layers via their inlined modern-screenshot runtime and place as <img>.
    const embedEls = [...(el.dataset.kind === "embed" ? [el] : []), ...el.querySelectorAll<HTMLElement>('[data-kind="embed"]')];
    await Promise.all(
      embedEls.map(async (embedEl) => {
        const embedId = embedEl.getAttribute("data-node");
        const er = embedEl.getBoundingClientRect();
        if (!embedId || store.embedBlocked(embedId) || er.width < 1 || er.height < 1) return;
        try {
          const dataUrl = await captureEmbed(store.file.id, embedId, {
            width: er.width,
            height: er.height,
            scale: s,
            time: time ?? 0,
          });
          const img = document.createElement("img");
          img.style.cssText = "width:100%;height:100%;display:block;border:0;object-fit:fill;";
          await new Promise<void>((resolve) => {
            img.onload = img.onerror = () => resolve();
            img.src = dataUrl;
          });
          embedEl.replaceChildren(img);
        } catch {
          embedEl.replaceChildren();
        }
      }),
    );

    const url = await domToPng(el, {
      scale: s,
      width: r.width,
      height: r.height,
      style: {
        left: "0px",
        top: "0px",
        right: "auto",
        bottom: "auto",
        margin: "0",
        position: "relative",
        rotate: "none",
        ...(time === undefined ? { transform: "none" } : {}),
      },
      onCloneEachNode: (cloned) => {
        if (cloned instanceof HTMLElement || cloned instanceof SVGElement) {
          cloned.style.animation = "none";
        }
      },
    });
    return url.slice(url.indexOf(",") + 1);
  });
}

/** Lays out an artboard off screen at rest and returns each layer's box relative to it. */
export function measureBoard(store: DocStore, boardId: string): Promise<Record<string, [number, number, number, number]>> {
  return offscreen(store, boardId, async (reg) => {
    const boardEl = reg.get(boardId);
    if (boardEl && typeof boardEl.getAnimations === "function") {
      for (const a of boardEl.getAnimations({ subtree: true })) a.cancel();
    }
    // Export draws each box unturned and applies the rotation itself; rotate doesn't change layout.
    // 0deg, not none, keeps a turned frame the containing block of its absolute children.
    for (const el of reg.values()) if (el.style.rotate && el.style.rotate !== "none") el.style.rotate = "0deg";
    const origin = reg.get(boardId)?.getBoundingClientRect();
    if (!origin) throw new Error(`node ${boardId} did not render`);
    const round = (n: number) => Math.round(n * 100) / 100;
    const out: Record<string, [number, number, number, number]> = {};
    const visit = (id: string) => {
      const el = reg.get(id);
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0 && (el as HTMLElement).style?.display === "none") return;
      out[id] = [round(r.left - origin.left), round(r.top - origin.top), round(r.width), round(r.height)];
      if (store.nodes.get(id)?.kind === "svg") return;
      for (const k of store.kids(id)) visit(k);
    };
    visit(boardId);
    return out;
  });
}
