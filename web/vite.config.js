import { defineConfig } from "vite";
import fs from "node:fs";
import path from "node:path";

// Dev only: serve ingest output from SW_DATA_DIR at /data (production: nginx).
const dataDir = process.env.SW_DATA_DIR;

export default defineConfig({
  base: "./",
  server: { allowedHosts: ["host.docker.internal"] },
  build: { target: "es2022", chunkSizeWarningLimit: 1500 },
  plugins: [{
    name: "sw-data",
    configureServer(server) {
      if (!dataDir) return;
      server.middlewares.use("/data", (req, res, next) => {
        const f = path.join(dataDir, decodeURIComponent(req.url.split("?")[0]));
        if (!f.startsWith(dataDir) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return next();
        res.setHeader("Content-Type", f.endsWith(".json") ? "application/json" : "application/octet-stream");
        fs.createReadStream(f).pipe(res);
      });
    },
  }],
});
