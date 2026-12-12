import { Pause, Play, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { artboardAnimationDuration, hasArtboardAnimations, restartBoardAnimations, subtreeIds } from "../../lib/animation";
import type { DocStore } from "../../lib/doc";
import { embedRegistry } from "../../lib/embed";
import { IconButton, Section } from "./fields";

function fmtTime(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

/** Playback and scrub controls for CSS animations and embeds in the selected artboard. */
export function AnimationSection({ store, boardId }: { store: DocStore; boardId: string }) {
  const boardEl = store.boardElement?.(boardId);
  // The inspector re-renders on every measure and, while playing, every frame: walk the artboard
  // only when the document changes, and not at all in files with no keyframes or embeds.
  const { version } = store;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the walk depends on the document, which changes with its version
  const { visible, duration, waiting } = useMemo(() => {
    const maybe = Object.keys(store.keyframes).length > 0 || store.embedsFromFile.size > 0 || embedRegistry.hasFile(store.file.id);
    if (!maybe) return { visible: false, duration: 0, waiting: false };
    const ids = subtreeIds(store, boardId);
    return {
      visible: hasArtboardAnimations(store, boardId, boardEl),
      duration: artboardAnimationDuration(
        boardEl,
        ids.some((id) => store.nodes.get(id)?.kind === "embed"),
      ),
      waiting: ids.some((id) => !store.nodes.get(id)?.hidden && store.embedBlocked(id)),
    };
  }, [store, boardId, boardEl, version]);
  const [playing, setPlaying] = useState(true);
  const [time, setTime] = useState(0);
  const timeRef = useRef(0);
  timeRef.current = time;

  // Keep the playhead synced with the artboard's animations while playing.
  useEffect(() => {
    if (!visible) return;
    const anims = boardEl && typeof boardEl.getAnimations === "function" ? boardEl.getAnimations({ subtree: true }) : [];
    const anyPaused = anims.length > 0 && anims.every((a) => a.playState === "paused");
    setPlaying(!anyPaused);
    if (anyPaused && anims[0]?.currentTime !== null && anims[0]?.currentTime !== undefined) {
      setTime(Math.min(duration, Math.max(0, Number(anims[0].currentTime) || 0)));
    }
  }, [visible, boardEl, duration]);

  useEffect(() => {
    if (!visible || !playing || waiting) return;
    let raf = 0;
    const started = performance.now() - timeRef.current;
    const tick = () => {
      const el = store.boardElement?.(boardId);
      const anims = el && typeof el.getAnimations === "function" ? el.getAnimations({ subtree: true }) : [];
      const first = anims.find((a) => a.currentTime !== null && a.currentTime !== undefined);
      if (first) {
        const raw = Number(first.currentTime) || 0;
        const t = duration > 0 ? raw % duration : 0;
        setTime(Math.round(t));
      } else if (duration > 0) {
        setTime(Math.round((performance.now() - started) % duration));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [visible, playing, waiting, store, boardId, duration]);

  if (!visible) return null;

  const togglePlay = () => {
    const el = store.boardElement?.(boardId);
    const anims = el && typeof el.getAnimations === "function" ? el.getAnimations({ subtree: true }) : [];
    const list = embedRegistry.embedsInBoard(store, boardId);
    if (waiting) {
      store.allowEmbeds();
      for (const a of anims) a.play();
      setPlaying(true);
    } else if (playing) {
      for (const a of anims) a.pause();
      for (const e of list) e.pause();
      setPlaying(false);
    } else {
      for (const a of anims) a.play();
      for (const e of list) e.play();
      setPlaying(true);
    }
  };

  const restart = () => {
    const el = store.boardElement?.(boardId);
    restartBoardAnimations(store, boardId, el);
    for (const e of embedRegistry.embedsInBoard(store, boardId)) e.restart();
    setTime(0);
    setPlaying(true);
  };

  const scrub = (nextMs: number) => {
    const t = Math.max(0, Math.min(duration, nextMs));
    const el = store.boardElement?.(boardId);
    restartBoardAnimations(store, boardId, el); // brings back finished animations, which getAnimations() drops
    const anims = el && typeof el.getAnimations === "function" ? el.getAnimations({ subtree: true }) : [];
    for (const a of anims) {
      a.pause();
      try {
        a.currentTime = t;
      } catch {
        // ignore unseekable animations
      }
    }
    for (const e of embedRegistry.embedsInBoard(store, boardId)) e.seek(t);
    setPlaying(false);
    setTime(t);
  };

  return (
    <Section title="Animation">
      <div className="flex items-center gap-1.5">
        <IconButton label={playing && !waiting ? "Pause animation" : "Play animation"} onClick={togglePlay}>
          {playing && !waiting ? <Pause size={13} /> : <Play size={13} />}
        </IconButton>
        <IconButton label="Restart animation" onClick={restart}>
          <RotateCcw size={13} />
        </IconButton>
        <input
          type="range"
          aria-label="Animation time"
          min={0}
          max={duration}
          step={10}
          value={Math.min(duration, Math.max(0, time))}
          onChange={(e) => scrub(Number(e.target.value))}
          className="h-6 min-w-0 flex-1 cursor-pointer accent-fg"
        />
        <span className="shrink-0 font-mono text-xs text-fg-2 tabular-nums" data-testid="animation-time">
          {fmtTime(time)}
        </span>
      </div>
      {waiting && <p className="mt-1.5 text-xs text-fg-2">Embeds in this file run after you press Play.</p>}
    </Section>
  );
}
