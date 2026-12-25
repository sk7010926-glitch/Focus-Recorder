import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const STRICT_BUILD_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' blob:",
  "worker-src 'self' blob:",
  "connect-src 'self' blob: data: https://unpkg.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
].join("; ");

function buildCspMetaPlugin() {
  return {
    name: "focusrecorder-build-csp",
    apply: "build",
    transformIndexHtml(html) {
      return html.replace(
        "<head>",
        `<head>\n    <meta http-equiv="Content-Security-Policy" content="${STRICT_BUILD_CSP}" />`
      );
    },
  };
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), buildCspMetaPlugin()],

  // Required for FFmpeg.wasm & Whisper WASM SharedArrayBuffer support (dev server)
  server: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  },

  // Preview server also enforces isolation headers + strict CSP for local production testing
  preview: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": STRICT_BUILD_CSP,
    },
  },

  build: {
    // Target modern browsers — Vercel CDN handles legacy support
    target: "es2020",
    // Increase chunk size warning limit — FFmpeg.wasm is large by nature
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      output: {
        // Split vendor code for better caching on Vercel's edge network
        manualChunks(id) {
          if (id.includes("node_modules/react") || id.includes("node_modules/react-dom") || id.includes("node_modules/react-router-dom")) {
            return "react-vendor";
          }
        },
      },
    },
  },
});
