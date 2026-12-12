/// <reference types="vitest/config" />
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// Dev only: serve ingest output from SW_DATA_DIR at /data (production: nginx),
// or proxy /data and /api to a running site with SW_PROXY=https://wind.example.org.
const dataDir = process.env.SW_DATA_DIR;
const proxyTo = process.env.SW_PROXY;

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
  server: {
    allowedHosts: ["host.docker.internal"],
    proxy: proxyTo ? { "/data": { target: proxyTo, changeOrigin: true }, "/api": { target: proxyTo, changeOrigin: true } } : undefined,
  },
  build: {
    target: "es2022", chunkSizeWarningLimit: 1500,
    // pages: the map, /skill (model vs stations, tuning) and /skill/snow (snowfall vs snow pillows)
    rollupOptions: { input: { main: fileURLToPath(new URL("index.html", import.meta.url)), skill: fileURLToPath(new URL("skill/index.html", import.meta.url)), snow: fileURLToPath(new URL("skill/snow/index.html", import.meta.url)) } },
  },
  plugins: [react(), swData],
  test: {
    include: ["src/**/*.spec.{ts,tsx}"],
    environment: "node",
  },
});
