import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // Stable React code can stay cached when workspace features change.
        // Keep the real chunk warning; do not hide a growing application bundle.
        manualChunks(id) {
          if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(id)) return "react-vendor";
        },
      },
    },
  },
  server: { host: "127.0.0.1" },
});
