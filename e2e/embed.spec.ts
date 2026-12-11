import { expect, test } from "@playwright/test";
import { call, callJson, connectAgent } from "./mcp";
import { appUrl, newFile } from "./util";

type EmbedStatus = { mounted: boolean; loaded: boolean; scripts: string[]; errors: string[] };

test("sandboxed embed runs inline script animation, reports status/errors, seeks, and captures at different times", async ({ page }) => {
  await newFile(page);
  const agent = await connectAgent("Embed agent");
  try {
    const board = (
      await callJson<{ id: string }>(agent, "create_artboard", {
        name: "EmbedBoard",
        styles: { width: "240px", height: "120px", background: "#ffffff" },
      })
    ).id;
    const wrote = await callJson<{ created: { id: string; component: string }[] }>(agent, "write_html", {
      targetNodeId: board,
      html: `<spark-embed layer-name="MotionBox" style="width:240px;height:120px">
        <div id="sq" style="position:absolute;left:0px;top:40px;width:40px;height:40px;background:#000000"></div>
        <script>
          const sq = document.getElementById("sq");
          function tick(t) {
            const x = Math.min(180, (t / 1000) * 180);
            sq.style.left = x.toFixed(1) + "px";
            requestAnimationFrame(tick);
          }
          requestAnimationFrame(tick);
        </script>
      </spark-embed>`,
    });
    const embedId = wrote.created[0].id;
    expect(wrote.created[0].component).toBe("Embed");

    // Verify sandbox attribute (allow-scripts ONLY, never allow-same-origin) and pointer-events: none.
    const iframe = page.locator(`[data-node="${embedId}"] iframe`);
    await expect(iframe).toBeVisible();
    await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
    expect(await iframe.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe("none");

    // Poll get_embed_status until loaded.
    await expect
      .poll(() => callJson<EmbedStatus>(agent, "get_embed_status", { nodeId: embedId }))
      .toMatchObject({ mounted: true, loaded: true, errors: [] });

    // Capture at two times: t=0 (left edge) vs t=500 (shifted right) must produce distinct PNGs.
    const shot = async (time: number) => {
      const content = await call(agent, "get_screenshot", { nodeId: board, time });
      const img = content.find((c) => c.type === "image");
      expect(img?.mimeType).toBe("image/png");
      return Buffer.from(img?.data ?? "", "base64");
    };
    const s0 = await shot(0);
    const s500 = await shot(500);
    expect(s0.subarray(1, 4).toString()).toBe("PNG");
    expect(s500.subarray(1, 4).toString()).toBe("PNG");
    expect(Buffer.compare(s0, s500)).not.toBe(0);

    // Inspector playback controls also show and drive the embed (pause, scrub forward, scrub backward, restart).
    await page.getByRole("treeitem", { name: /EmbedBoard/ }).click();
    const section = page.getByRole("region", { name: "Animation" });
    await expect(section).toBeVisible();
    await section.getByRole("button", { name: "Pause animation" }).click();
    const slider = section.getByRole("slider", { name: "Animation time" });
    await slider.fill("500");
    await expect(section.getByTestId("animation-time")).toHaveText("0.50s");
    // Backward scrub reloads the iframe paused and steps forward cleanly.
    await slider.fill("100");
    await expect(section.getByTestId("animation-time")).toHaveText("0.10s");
    await expect
      .poll(() => callJson<EmbedStatus>(agent, "get_embed_status", { nodeId: embedId }))
      .toMatchObject({ mounted: true, loaded: true, errors: [] });
    await section.getByRole("button", { name: "Restart animation" }).click();

    // Runtime errors and unhandled rejections inside an embed are forwarded to get_embed_status.
    const broken = await callJson<{ created: { id: string }[] }>(agent, "write_html", {
      targetNodeId: board,
      html: `<spark-embed layer-name="Broken" style="width:100px;height:60px"><script>Promise.reject(new Error("boom-embed"));</script></spark-embed>`,
    });
    const brokenId = broken.created[0].id;
    await expect
      .poll(async () => (await callJson<EmbedStatus>(agent, "get_embed_status", { nodeId: brokenId })).errors.join("|"))
      .toContain("boom-embed");
  } finally {
    await agent.close();
  }
});

test("embed sandbox blocks parent DOM access, blocks fetches to Spark server via CSP, and ignores forged messages", async ({ page }) => {
  await newFile(page);
  const agent = await connectAgent("Embed security agent");
  try {
    const info = await callJson<{ fileName: string; fileId: string; artboards: { id: string }[] }>(agent, "get_basic_info");
    const board = info.artboards[0].id;
    const serverOrigin = new URL(appUrl()).origin;

    const wrote = await callJson<{ created: { id: string }[] }>(agent, "write_html", {
      targetNodeId: board,
      html: `<spark-embed layer-name="Hostile" style="width:200px;height:100px">
        <script>
          // 1. Try reading parent.document (must fail due to opaque sandbox origin).
          try {
            const title = window.parent.document.title;
            setTimeout(() => { throw new Error("PARENT_DOC_LEAKED:" + title); }, 0);
          } catch (e) {
            setTimeout(() => { throw new Error("PARENT_DOC_BLOCKED:" + e.name); }, 0);
          }

          // 2. Try fetching Spark's own server origin (must be blocked by CSP connect-src).
          fetch(${JSON.stringify(`${serverOrigin}/health`)})
            .then(() => { throw new Error("FETCH_LEAKED"); })
            .catch(() => { throw new Error("FETCH_BLOCKED"); });

          // 3. Send forged postMessage types to parent (must be ignored).
          window.parent.postMessage({ type: "patch", file: ${JSON.stringify(info.fileId)}, nodes: {}, name: "HACKED" }, "*");
          window.parent.postMessage({ type: "openTab", file: "evil" }, "*");
          window.parent.postMessage({ type: "spark:embed:forged", cmd: "delete" }, "*");
          window.parent.postMessage({ type: "spark:embed:captured", reqId: 999, dataUrl: "javascript:alert(1)" }, "*");
        </script>
      </spark-embed>`,
    });
    const hostileId = wrote.created[0].id;

    // Wait for both security probes to report via the error channel.
    await expect
      .poll(async () => {
        const st = await callJson<EmbedStatus>(agent, "get_embed_status", { nodeId: hostileId });
        const joined = st.errors.join("\n");
        return joined.includes("PARENT_DOC_BLOCKED") && joined.includes("FETCH_BLOCKED");
      })
      .toBe(true);

    const status = await callJson<EmbedStatus>(agent, "get_embed_status", { nodeId: hostileId });
    const allErrors = status.errors.join("\n");
    expect(allErrors).not.toContain("PARENT_DOC_LEAKED");
    expect(allErrors).not.toContain("FETCH_LEAKED");

    // Forged messages must not have modified the UI or document.
    const after = await callJson<{ fileName: string }>(agent, "get_basic_info");
    expect(after.fileName).toBe(info.fileName);
    await expect(page.getByTestId("file-tab").last()).not.toContainText("HACKED");
  } finally {
    await agent.close();
  }
});

test("embeds that came with a file wait for Play before their scripts run", async ({ page }) => {
  await newFile(page);
  const agent = await connectAgent("Gate agent");
  try {
    const board = (await callJson<{ id: string }>(agent, "create_artboard", { name: "GateBoard", styles: { width: "200px", height: "100px" } })).id;
    const wrote = await callJson<{ created: { id: string }[] }>(agent, "write_html", {
      targetNodeId: board,
      html: `<spark-embed layer-name="Gated" style="width:200px;height:100px"><div id="s"></div><script>document.getElementById("s").textContent = "ran";</script></spark-embed>`,
    });
    const embedId = wrote.created[0].id;
    const layer = page.locator(`[data-node="${embedId}"]`);
    // Made in this session: it runs straight away.
    await expect(layer.locator("iframe")).toBeVisible();

    // Reopened, it is file content: nothing loads /embed (canvas, screenshot or a copy) until Play.
    const loads: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/embed/")) loads.push(r.url());
    });
    await page.reload();
    await expect(layer).toHaveAttribute("data-embed-waiting", "");
    const img = (await call(agent, "get_screenshot", { nodeId: board })).find((c) => c.type === "image");
    expect(img?.mimeType).toBe("image/png");
    const copy = (await callJson<{ nodes: { newId: string }[] }>(agent, "duplicate_nodes", { nodes: [{ id: embedId }] })).nodes[0].newId;
    await expect(page.locator(`[data-node="${copy}"]`)).toHaveAttribute("data-embed-waiting", "");
    expect(loads).toEqual([]);
    expect(await callJson<EmbedStatus & { waitingForPlay: boolean }>(agent, "get_embed_status", { nodeId: embedId })).toMatchObject({
      loaded: false,
      waitingForPlay: true,
    });

    await page.getByRole("treeitem", { name: /GateBoard/ }).click();
    const section = page.getByRole("region", { name: "Animation" });
    await expect(section).toContainText("run after you press Play");
    await section.getByRole("button", { name: "Play animation" }).click();
    await expect(layer.locator("iframe[src]")).toBeVisible();
    await expect(layer.frameLocator("iframe").locator("#s")).toHaveText("ran");
    await expect
      .poll(() => callJson<EmbedStatus & { waitingForPlay: boolean }>(agent, "get_embed_status", { nodeId: embedId }))
      .toMatchObject({ loaded: true, waitingForPlay: false });
  } finally {
    await agent.close();
  }
});
