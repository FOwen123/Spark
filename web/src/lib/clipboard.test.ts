import { expect, it, vi } from "vitest";
import { copyPayload, waitingEmbeds } from "./clipboard";
import type { DocStore } from "./doc";

it("carries the keyframes the copied layers use and the embeds still waiting for Play", () => {
  vi.stubGlobal("location", { origin: "http://spark.test" });
  const nodes = new Map([
    ["a", { id: "a", kind: "frame", parent: "board", css: { animation: "fade 1s ease, spin 2s linear infinite" } }],
    ["e", { id: "e", kind: "embed", parent: "a", html: "<script>run()</script>", css: {} }],
  ]);
  const store = {
    nodes,
    keyframes: { fade: "from { opacity: 0; }", spin: "to { rotate: 1turn; }", unused: "to { opacity: 0; }" },
    rects: new Map(),
    kids: (id: string) => (id === "a" ? ["e"] : []),
    ancestors: (id: string) => (id === "e" ? ["a"] : []),
    embedBlocked: (id: string) => id === "e",
  } as unknown as DocStore;

  const { clip } = copyPayload(store, ["a"]);
  expect(Object.keys(clip.keyframes ?? {})).toEqual(["fade", "spin"]);
  expect(waitingEmbeds(clip)).toEqual(["<script>run()</script>"]);
  vi.unstubAllGlobals();
});
