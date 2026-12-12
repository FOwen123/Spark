import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

const server = process.env.SPARK_URL ?? "http://127.0.0.1:29890";

/** Emits modern-screenshot's browser UMD bundle (and its MIT license) into dist/static so /embed can inline it. */
function embedScreenshotBundle(): Plugin {
  const pkg = (file: string) => readFileSync(resolve(import.meta.dirname, "node_modules/modern-screenshot", file), "utf8");
  return {
    name: "spark-embed-modern-screenshot",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "static/modern-screenshot.js", source: pkg("dist/index.js") });
      this.emitFile({ type: "asset", fileName: "static/modern-screenshot.LICENSE", source: pkg("LICENSE") });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), embedScreenshotBundle()],
  build: { assetsDir: "static" },
  server: {
    proxy: {
      "/ui": { target: server.replace(/^http/, "ws"), ws: true },
      "/api": server,
      "/assets": server,
      "/embed": server,
      "/fonts": server,
    },
  },
  test: { include: ["src/**/*.test.ts"] },
});
