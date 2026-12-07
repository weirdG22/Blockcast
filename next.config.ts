import type { NextConfig } from "next";

/** `BUILD_TARGET=desktop` produces a static export in out/ that the Electron shell serves from app://local/. */
const desktop = process.env.BUILD_TARGET === "desktop";

const nextConfig: NextConfig = {
  // Shown on the home screen of the web version (the desktop app reports its own running version).
  env: { NEXT_PUBLIC_APP_VERSION: process.env.npm_package_version ?? "" },
  ...(desktop
    ? { output: "export" as const, distDir: "out" }
    : {
        // Cross-origin isolation lets the in-browser Whisper model use multi-threaded WASM.
        // "credentialless" still allows loading model files from the Hugging Face CDN.
        // (The desktop shell sends the same headers itself.)
        async headers() {
          return [
            {
              source: "/(.*)",
              headers: [
                { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
                { key: "Cross-Origin-Embedder-Policy", value: "credentialless" },
              ],
            },
          ];
        },
      }),
  // transformers.js ships optional Node-only backends that must never be bundled for the browser.
  turbopack: {
    root: __dirname,
    resolveAlias: {
      sharp: { browser: "./src/lib/empty-module.ts" },
      "onnxruntime-node": { browser: "./src/lib/empty-module.ts" },
    },
  },
  webpack: (config) => {
    config.resolve.alias = { ...config.resolve.alias, sharp$: false, "onnxruntime-node$": false };
    return config;
  },
};

export default nextConfig;
