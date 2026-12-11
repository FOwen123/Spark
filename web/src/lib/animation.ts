// Canvas animation helpers: rest-state measuring without restarting running animations,
// duration calculation for the inspector scrubber, and artboard animation detection/restart.
import type { DocStore } from "./doc";

type SavedAnimation = {
  anim: Animation;
  timeline: AnimationTimeline | null;
  startTime: CSSNumberish | null;
  currentTime: CSSNumberish | null;
  paused: boolean;
};

/**
 * Runs `fn` with every animation under `root` at rest, so `getBoundingClientRect()` returns the
 * un-animated layout. Running animations lose their timeline for the call (their startTime is put
 * back, so nothing restarts or jumps); paused ones keep their effect without a timeline, so they are
 * cancelled and paused again at the same time afterwards. Checked in Chromium and WebKit.
 * shortcut: re-pausing through the API pins a CSS-paused animation (`animation-play-state: paused`)
 * as paused until the file reopens; switching its play state back to running has no effect until then.
 */
export function withAnimationsAtRest<T>(root: Element | null | undefined, fn: () => T): T {
  if (!root || typeof root.getAnimations !== "function") return fn();
  const saved: SavedAnimation[] = [];
  for (const anim of root.getAnimations({ subtree: true })) {
    if (anim.playState === "idle") continue;
    const paused = anim.playState === "paused";
    saved.push({
      anim,
      timeline: anim.timeline,
      startTime: anim.startTime,
      currentTime: anim.currentTime,
      paused,
    });
    if (paused) anim.cancel();
    else anim.timeline = null;
  }
  try {
    return fn();
  } finally {
    for (const s of saved) {
      if (s.paused) {
        s.anim.pause();
        s.anim.currentTime = s.currentTime;
      } else {
        s.anim.timeline = s.timeline;
        if (s.startTime !== null) s.anim.startTime = s.startTime;
        else if (s.currentTime !== null) s.anim.currentTime = s.currentTime;
      }
    }
  }
}

/** Collects all live node ids in `rootId` and its subtree. */
export function subtreeIds(store: DocStore, rootId: string): string[] {
  const out: string[] = [];
  const stack = [rootId];
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || !store.nodes.has(id)) continue;
    out.push(id);
    for (const k of store.kids(id)) stack.push(k);
  }
  return out;
}

/** Whether `boardId` has any CSS animations or embed layers. */
export function hasArtboardAnimations(store: DocStore, boardId: string, boardEl?: HTMLElement): boolean {
  if (boardEl && typeof boardEl.getAnimations === "function" && boardEl.getAnimations({ subtree: true }).length > 0) {
    return true;
  }
  for (const id of subtreeIds(store, boardId)) {
    const n = store.nodes.get(id);
    if (!n || n.hidden) continue;
    if (n.kind === "embed") return true;
    const anim = n.css.animation ?? n.css.animationName;
    if (anim && anim !== "none") return true;
  }
  return false;
}

/**
 * Scrub range (in ms) for an artboard: longest finite animation's end (`delay + duration * iterations`),
 * or one iteration (`max(0, delay) + duration`) for infinite animations. Falls back to 5000 ms
 * when the artboard only contains JS embeds.
 */
export function artboardAnimationDuration(boardEl: HTMLElement | undefined, hasEmbeds: boolean): number {
  let max = 0;
  const anims = boardEl && typeof boardEl.getAnimations === "function" ? boardEl.getAnimations({ subtree: true }) : [];
  for (const anim of anims) {
    const timing = anim.effect?.getComputedTiming();
    const delay = Number(timing?.delay ?? 0) || 0;
    const dur = Number(timing?.duration ?? 0) || 0;
    const iters = Number(timing?.iterations ?? 1);
    if (!Number.isFinite(dur) || dur <= 0) continue;
    const end = Number.isFinite(iters) ? Math.max(0, delay + dur * iters) : Math.max(0, delay) + dur;
    if (end > max) max = end;
  }
  if (max === 0 && hasEmbeds) return 5000;
  return max > 0 ? Math.max(100, Math.round(max)) : 1000;
}

/** Restarts all CSS animations inside `boardEl`, including finite ones that already finished. */
export function restartBoardAnimations(store: DocStore, boardId: string, boardEl: HTMLElement | undefined) {
  if (!boardEl) return;
  const activeTargets = new Set<Element>();
  const anims = typeof boardEl.getAnimations === "function" ? boardEl.getAnimations({ subtree: true }) : [];
  for (const anim of anims) {
    const target = (anim.effect as KeyframeEffect | null)?.target;
    if (target) activeTargets.add(target);
    try {
      anim.currentTime = 0;
      anim.play();
    } catch {
      // ignore detached animations
    }
  }
  // Finite CSS animations without fill-mode drop from getAnimations() once finished; re-trigger them.
  for (const id of subtreeIds(store, boardId)) {
    const n = store.nodes.get(id);
    if (!n || n.hidden) continue;
    const animCss = n.css.animation ?? n.css.animationName;
    if (!animCss || animCss === "none") continue;
    const el = boardEl.getAttribute("data-node") === id ? boardEl : boardEl.querySelector<HTMLElement>(`[data-node="${id}"]`);
    if (!el || activeTargets.has(el)) continue;
    const prev = el.style.animationName;
    el.style.animationName = "none";
    void el.offsetWidth;
    el.style.animationName = prev;
  }
}
