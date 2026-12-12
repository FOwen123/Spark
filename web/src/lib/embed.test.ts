import { describe, expect, it } from "vitest";
import { keyframesCss } from "./doc";
import { parseEmbedMessage } from "./embed";

describe("parseEmbedMessage", () => {
  it("accepts the four allowed embed->parent shapes", () => {
    expect(parseEmbedMessage({ type: "spark:embed:ready", scripts: ["https://esm.sh/motion", 42] })).toEqual({
      type: "spark:embed:ready",
      scripts: ["https://esm.sh/motion"],
    });
    expect(parseEmbedMessage({ type: "spark:embed:error", message: "boom" })).toEqual({
      type: "spark:embed:error",
      message: "boom",
    });
    expect(parseEmbedMessage({ type: "spark:embed:seeked", time: 250, reqId: 3 })).toEqual({
      type: "spark:embed:seeked",
      time: 250,
      reqId: 3,
    });
    expect(
      parseEmbedMessage({ type: "spark:embed:captured", reqId: 1, dataUrl: "data:image/png;base64,AAAA" }),
    ).toEqual({
      type: "spark:embed:captured",
      reqId: 1,
      dataUrl: "data:image/png;base64,AAAA",
      error: undefined,
    });
  });

  it("rejects forged types, negative times and non-PNG data URLs", () => {
    expect(parseEmbedMessage({ type: "patch", nodes: {} })).toBeNull();
    expect(parseEmbedMessage({ type: "spark:embed:play" })).toBeNull();
    expect(parseEmbedMessage({ type: "spark:embed:seeked", time: -10 })).toBeNull();
    expect(parseEmbedMessage({ type: "spark:embed:error", message: 123 })).toBeNull();
    expect(
      parseEmbedMessage({ type: "spark:embed:captured", reqId: 1, dataUrl: "javascript:alert(1)" }),
    ).toEqual({
      type: "spark:embed:captured",
      reqId: 1,
      dataUrl: undefined,
      error: undefined,
    });
  });
});

describe("keyframesCss", () => {
  it("emits valid keyframes and skips unsafe names or bodies", () => {
    const css = keyframesCss({
      spin: "  from { transform: rotate(0deg); }\n  to { transform: rotate(360deg); }",
      "--bad": "  from { opacity: 0; }",
      "1bad": "  from { opacity: 0; }",
      evil: "  from { opacity: 0; } </style><script>alert(1)</script>",
    });
    expect(css).toContain("@keyframes spin");
    expect(css).not.toContain("--bad");
    expect(css).not.toContain("1bad");
    expect(css).not.toContain("evil");
  });
});
