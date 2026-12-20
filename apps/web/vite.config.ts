import { svelte } from "@sveltejs/vite-plugin-svelte";
import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vite";

function loadLocalHttps() {
  const certPath = process.env.SE_DEV_TLS_CERT;
  const keyPath = process.env.SE_DEV_TLS_KEY;
  if (certPath && keyPath && fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    return {
      cert: fs.readFileSync(certPath),
      key: fs.readFileSync(keyPath),
    };
  }
  return undefined;
}

const httpsCfg = loadLocalHttps();

export default defineConfig({
  plugins: [svelte()],
  worker: {
    format: "es",
  },
  resolve: {
    alias: {
      $lib: path.resolve(__dirname, "./src/lib"),
    },
  },
  server: {
    ...(httpsCfg ? { https: httpsCfg } : {}),
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
  preview: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
});

