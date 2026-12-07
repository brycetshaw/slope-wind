/// <reference types="vitest/config" />
import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

// Dev only: serve ingest output from SW_DATA_DIR at /data (production: nginx).
const dataDir = process.env.SW_DATA_DIR;

const swData: Plugin = {
  name: "sw-data",
  configureServer(server) {
    if (!dataDir) return;
    server.middlewares.use("/data", (req, res, next) => {
      const f = path.join(dataDir, decodeURIComponent((req.url ?? "").split("?")[0]));
      if (!f.startsWith(dataDir) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return next();
      res.setHeader("Content-Type", f.endsWith(".json") ? "application/json" : "application/octet-stream");
      fs.createReadStream(f).pipe(res);
    });
  },
};

export default defineConfig({
  base: "./",
  server: { allowedHosts: ["host.docker.internal"] },
  build: { target: "es2022", chunkSizeWarningLimit: 1500 },
  plugins: [swData],
  test: {
    include: ["src/**/*.spec.{ts,tsx}"],
    environment: "node",
  },
});
