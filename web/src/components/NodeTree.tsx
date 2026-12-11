import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { type DocStore, useDetail, useKids, useNode } from "../lib/doc";
import { embedRegistry, hashString } from "../lib/embed";
import { safeAttrs, safeTag } from "../lib/svg";
import type { ImageStatus, NodeView } from "../lib/types";

/** On the canvas, far-away or tiny artboards render as empty shells (level of detail). */
export const LevelOfDetail = createContext(false);

/** True inside offscreen render/measure hosts, where embed iframes are captured separately. */
export const OffscreenEmbed = createContext(false);

/** Rendered elements by node id, used for measuring and hit-testing. */
export const ElementRegistry = createContext<Map<string, HTMLElement | SVGElement>>(new Map());

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** SVG children are plain markup: they render as the stored tags and attributes. */
function vectorMarkup(store: DocStore, ids: string[]): string {
  return ids
    .map((id) => {
      const n = store.nodes.get(id);
      if (!n || n.hidden || !n.tag || !safeTag(n.tag)) return "";
      const attrs = safeAttrs(n.attrs ?? {})
        .map(([k, v]) => ` ${k}="${esc(v)}"`)
        .join("");
      return `<${n.tag} data-node="${id}"${attrs}>${vectorMarkup(store, store.kids(id))}</${n.tag}>`;
    })
    .join("");
}

function imageState(status: ImageStatus | undefined) {
  return status === "error" ? "Image failed" : status === "pending" ? "Waiting for an image" : "Generating image…";
}

function EmbedFrame({
  store,
  node,
  nodeRef,
  style,
}: {
  store: DocStore;
  node: NodeView;
  nodeRef: (e: HTMLElement | SVGElement | null) => void;
  style: React.CSSProperties;
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [reload, setReload] = useState<{ n: number; paused: boolean }>({
    n: 0,
    paused: false,
  });
  const hash = hashString(node.html ?? "");
  const src = `/embed/${encodeURIComponent(store.file.id)}/${encodeURIComponent(node.id)}?h=${hash}&r=${reload.n}${reload.paused ? "&paused=1" : ""}`;

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;
    return embedRegistry.register(store.file.id, node.id, iframe, (paused) => {
      setReload((prev) => ({ n: prev.n + 1, paused }));
    });
  }, [store.file.id, node.id]);

  return (
    <div ref={nodeRef} data-node={node.id} data-kind="embed" style={style}>
      <iframe
        ref={iframeRef}
        title={node.name}
        sandbox="allow-scripts"
        src={src}
        style={{
          width: "100%",
          height: "100%",
          border: 0,
          display: "block",
          pointerEvents: "none",
        }}
      />
    </div>
  );
}

/** An embed that came with the file shows a still placeholder until the user presses Play (see DocStore.embedsFromFile). */
function EmbedLayer(props: { store: DocStore; node: NodeView; nodeRef: (e: HTMLElement | SVGElement | null) => void; style: React.CSSProperties; offscreen: boolean }) {
  const { store, node, nodeRef, style } = props;
  const blocked = useSyncExternalStore(
    (fn) => store.subscribe(fn),
    () => store.embedBlocked(node.id),
  );
  if (blocked) {
    return (
      <div ref={nodeRef} data-node={node.id} data-kind="embed" data-embed-waiting="" style={style}>
        {/* A script-less frame keeps the running embed's default box, so the layout doesn't change on Play. */}
        <div style={{ position: "relative", width: "100%", height: "100%" }}>
          <iframe title={node.name} sandbox="" tabIndex={-1} style={{ width: "100%", height: "100%", border: 0, display: "block", pointerEvents: "none" }} />
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "grid",
              placeItems: "center",
              padding: 8,
              textAlign: "center",
              background: "repeating-linear-gradient(45deg, #0000 0 6px, #0001 6px 12px), #eee",
              color: "#555",
              font: "12px Geist, sans-serif",
              pointerEvents: "none",
            }}
          >
            Embed waiting · press Play in the Animation section to run it
          </div>
        </div>
      </div>
    );
  }
  if (props.offscreen) return <div ref={nodeRef} data-node={node.id} data-kind="embed" style={style} />;
  return <EmbedFrame store={store} node={node} nodeRef={nodeRef} style={style} />;
}

export const NodeEl = memo(function NodeEl({ store, id }: { store: DocStore; id: string }) {
  const n = useNode(store, id);
  const kids = useKids(store, id);
  const reg = useContext(ElementRegistry);
  const lod = useContext(LevelOfDetail);
  const offscreen = useContext(OffscreenEmbed);
  const board = !!n?.parent.startsWith("p-");
  const detail = useDetail(store, id);
  const shell = lod && board && !detail;
  const el = useRef<HTMLElement | SVGElement | null>(null);
  const ref = useCallback(
    (e: HTMLElement | SVGElement | null) => {
      el.current = e;
      if (e) reg.set(id, e);
      else reg.delete(id);
    },
    [id, reg],
  );
  // SVG attributes are set directly so hyphenated names (stroke-width) pass through untouched.
  useLayoutEffect(() => {
    if (n?.kind !== "svg" || !el.current) return;
    for (const [k, v] of safeAttrs(n.attrs ?? {})) el.current.setAttribute(k, v);
  }, [n]);
  if (!n) return null;
  let style = (n.hidden ? { ...n.css, display: "none" } : n.css) as React.CSSProperties;
  if (shell) {
    // Keep the artboard's size while its contents are unmounted.
    const r = store.rects.get(id);
    if (r) style = { ...style, width: r.w, height: r.h };
    return <div ref={ref} data-node={id} data-kind={n.kind} data-shell="" style={style} />;
  }
  if (n.kind === "text") {
    return (
      <div ref={ref} data-node={id} data-kind="text" style={style}>
        {n.text}
      </div>
    );
  }
  if (n.kind === "svg") {
    // biome-ignore lint/security/noDangerouslySetInnerHtml: vector markup is built above with escaped attribute values
    return <svg ref={ref} data-node={id} data-kind="svg" style={style} dangerouslySetInnerHTML={{ __html: vectorMarkup(store, kids) }} />;
  }
  if (n.kind === "embed") return <EmbedLayer store={store} node={n} nodeRef={ref} style={style} offscreen={offscreen} />;
  const pending = n.image && n.image.status !== "ready";
  return (
    <div ref={ref} data-node={id} data-kind={n.kind} data-theme={n.theme} style={style}>
      {pending && (
        <div
          data-image-state={n.image?.status}
          style={{
            position: "absolute",
            inset: 0,
            display: "grid",
            placeItems: "center",
            background: "repeating-linear-gradient(45deg, #0000 0 6px, #0001 6px 12px), #eee",
            color: "#555",
            font: "12px Geist, sans-serif",
            pointerEvents: "none",
          }}
        >
          {imageState(n.image?.status)}
        </div>
      )}
      {kids.map((k) => (
        <NodeEl key={k} store={store} id={k} />
      ))}
    </div>
  );
});

export const PageContent = memo(function PageContent({ store, page }: { store: DocStore; page: string }) {
  const ids = useKids(store, page);
  return (
    <>
      {ids.map((id) => (
        <NodeEl key={id} store={store} id={id} />
      ))}
    </>
  );
});
