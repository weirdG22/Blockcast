import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Cross-origin isolation lets the in-browser Whisper model use multi-threaded WASM.
  // "credentialless" still allows loading model files from the Hugging Face CDN.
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
