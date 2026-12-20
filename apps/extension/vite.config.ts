import path from "node:path";
import { defineConfig } from "vite";

export default defineConfig(({ mode }) => {
  const target = mode === "firefox" ? "firefox" : "chrome";
  return {
    base: "./",
    build: {
      outDir: path.resolve(__dirname, "dist", target),
      emptyOutDir: true,
      target: "es2022",
      minify: "esbuild",
      rollupOptions: {
        input: {
          popup: path.resolve(__dirname, "popup.html"),
          background: path.resolve(__dirname, "src/background.ts"),
        },
        output: {
          entryFileNames: "[name].js",
          chunkFileNames: "chunks/[name]-[hash].js",
          assetFileNames: "assets/[name]-[hash][extname]",
        },
      },
    },
  };
});

