import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { call, callJson, connectAgent } from "./mcp";
import { newFile } from "./util";

test("keyframes play on canvas, measure at rest without restarting, and respond to inspector controls", async ({ page }) => {
  await newFile(page);
  const agent = await connectAgent("Anim agent");
  try {
    const info = await callJson<{ artboards: { id: string }[] }>(agent, "get_basic_info");
    const board = info.artboards[0].id;
    const wrote = await callJson<{ created: { id: string }[]; notes?: string[] }>(agent, "write_html", {
      targetNodeId: board,
      html: `<style>
        @keyframes slideGrow {
          from { transform: translateX(0px); width: 100px; }
          to { transform: translateX(120px); width: 220px; }
        }
      </style>
      <div layer-name="AnimatedBox" style="position:absolute;left:40px;top:40px;width:100px;height:60px;background:#111111;animation:slideGrow 2s linear infinite"></div>`,
    });
    const boxId = wrote.created[0].id;
    expect(wrote.notes?.some((n) => n.includes("width") && n.includes("transform"))).toBe(true);

    // Keyframes are injected into the canvas stylesheet and running on the element.
    await expect
      .poll(() => page.getByTestId("spark-keyframes").evaluate((el) => el.textContent ?? ""))
      .toContain("@keyframes slideGrow");
    const box = page.locator(`[data-node="${boxId}"]`);
    await expect(box).toBeVisible();

    await expect
      .poll(() =>
        box.evaluate((el) => {
          const anims = el.getAnimations();
          return anims.length > 0 && anims[0].playState === "running";
        }),
      )
      .toBe(true);

    // Wait until the animation is well past t=0 so its live animated width/transform differ from rest.
    await expect
      .poll(() =>
        box.evaluate((el) => {
          const a = el.getAnimations()[0];
          const t = Number(a?.currentTime ?? 0);
          // offsetWidth is the layer's own CSS width, unscaled by the canvas zoom.
          return t > 250 && (el as HTMLElement).offsetWidth > 105;
        }),
      )
      .toBe(true);

    // Measure at rest: trigger several re-measures at different animation times and verify
    // the reported rect stays at the un-animated rest layout (100x60 at x=40) without restarting.
    for (const op of [0.95, 0.9, 0.85]) {
      const tBefore = await box.evaluate((el) => Number(el.getAnimations()[0]?.currentTime ?? 0));
      await callJson(agent, "update_styles", { updates: [{ nodeIds: [boxId], styles: { opacity: op } }] });
      await page.waitForTimeout(180);
      const nodeInfo = await callJson<{ x: number; y: number; width: number; height: number }>(agent, "get_node_info", { nodeId: boxId });
      expect(nodeInfo.width).toBeCloseTo(100, 0);
      expect(nodeInfo.height).toBeCloseTo(60, 0);
      expect(nodeInfo.x).toBeCloseTo(40, 0);
      expect(nodeInfo.y).toBeCloseTo(40, 0);
      const tAfter = await box.evaluate((el) => Number(el.getAnimations()[0]?.currentTime ?? 0));
      expect(tAfter).toBeGreaterThanOrEqual(tBefore);
    }

    // Inspector playback controls appear when selecting a layer in the animated artboard (check light & dark).
    await page.getByRole("treeitem", { name: /Desktop/ }).click();
    const section = page.getByRole("region", { name: "Animation" });
    await expect(section).toBeVisible();

    // Check dark theme renders with pure grayscale tokens.
    await page.getByRole("button", { name: /dark theme/i }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(section).toBeVisible();
    const isGray = await section.evaluate((el) => {
      const rgb = getComputedStyle(el).color.match(/\d+/g)?.map(Number) ?? [];
      return rgb.length >= 3 && rgb[0] === rgb[1] && rgb[1] === rgb[2];
    });
    expect(isGray).toBe(true);
    await page.getByRole("button", { name: /light theme/i }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    // Pause, scrub, play, restart.
    await section.getByRole("button", { name: "Pause animation" }).click();
    expect(await box.evaluate((el) => el.getAnimations()[0]?.playState)).toBe("paused");

    const slider = section.getByRole("slider", { name: "Animation time" });
    await slider.fill("1000");
    await expect(section.getByTestId("animation-time")).toHaveText("1.00s");
    const scrubbedTime = await box.evaluate((el) => Number(el.getAnimations()[0]?.currentTime ?? -1));
    expect(Math.abs(scrubbedTime - 1000)).toBeLessThan(20);

    await section.getByRole("button", { name: "Play animation" }).click();
    expect(await box.evaluate((el) => el.getAnimations()[0]?.playState)).toBe("running");

    await section.getByRole("button", { name: "Restart animation" }).click();
    const restartedTime = await box.evaluate((el) => Number(el.getAnimations()[0]?.currentTime ?? 9999));
    expect(restartedTime).toBeLessThan(500);
    expect(await box.evaluate((el) => el.getAnimations()[0]?.playState)).toBe("running");
  } finally {
    await agent.close();
  }
});

test("get_screenshot and export capture rest state by default and animated frames at given times", async ({ page }) => {
  await newFile(page);
  const agent = await connectAgent("Screenshot anim agent");
  try {
    const board = (
      await callJson<{ id: string }>(agent, "create_artboard", {
        name: "AnimShot",
        styles: { width: "200px", height: "100px", background: "#ffffff" },
      })
    ).id;
    await callJson(agent, "write_html", {
      targetNodeId: board,
      html: `<style>
        @keyframes shift {
          0% { transform: translateX(0px); }
          100% { transform: translateX(120px); }
        }
      </style>
      <div layer-name="Dot" style="position:absolute;left:10px;top:30px;width:40px;height:40px;background:#000000;animation:shift 1000ms linear infinite"></div>`,
    });

    const shot = async (time?: number) => {
      const content = await call(agent, "get_screenshot", time === undefined ? { nodeId: board } : { nodeId: board, time });
      const img = content.find((c) => c.type === "image");
      expect(img?.mimeType).toBe("image/png");
      return Buffer.from(img?.data ?? "", "base64");
    };

    const rest = await shot();
    const t0 = await shot(0);
    const t500 = await shot(500);
    expect(rest.subarray(1, 4).toString()).toBe("PNG");
    expect(t0.subarray(1, 4).toString()).toBe("PNG");
    expect(t500.subarray(1, 4).toString()).toBe("PNG");
    expect(Buffer.compare(t0, t500)).not.toBe(0);
    expect(Buffer.compare(rest, t500)).not.toBe(0);

    // Raster export also honours `time`.
    const exp = await callJson<{ files: { path: string }[] }>(agent, "export", {
      nodes: { [board]: [{ format: "png", scale: "1x" }] },
      time: 500,
    });
    const exportedPng = readFileSync(exp.files[0].path);
    expect(exportedPng.subarray(1, 4).toString()).toBe("PNG");
    expect(Buffer.compare(exportedPng, rest)).not.toBe(0);
  } finally {
    await agent.close();
  }
});
