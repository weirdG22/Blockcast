/**
 * electron-builder configuration.
 *
 *   npm run desktop:dist          build installers for this OS into release/ (no publishing)
 *   CI (.github/workflows)        builds Windows + macOS on a version tag and publishes a GitHub Release
 *
 * Windows is unsigned: SmartScreen shows "More info → Run anyway" on first launch (and Smart App Control blocks it).
 * macOS is signed with a Developer ID and notarized when the CI secrets are set (CSC_LINK + CSC_KEY_PASSWORD for the
 * certificate, APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID for notarization); otherwise it falls back to
 * an ad-hoc signature that needs a one-time "Open Anyway" (System Settings → Privacy & Security).
 */
const ext = process.platform === "win32" ? ".exe" : "";
const macSigned = process.platform === "darwin" && !!process.env.CSC_LINK;
const repo = process.env.GITHUB_REPOSITORY; // "owner/name", set by GitHub Actions

/** @type {import("electron-builder").Configuration} */
module.exports = {
  // appId stays as first published: auto-update and the Windows uninstall entry are keyed on it.
  appId: "app.podcasteditor.desktop",
  productName: "Blockcast",
  copyright: "Blockcast",
  directories: { output: "release", buildResources: "build" },
  // The main process is a self-contained esbuild bundle; the UI is the static export. No node_modules needed.
  files: ["dist-electron/**", "out/**", "!out/dev-samples/**", "!**/*.map", "package.json", "!node_modules/**/*"],
  asar: true,
  extraResources: [
    // whisper.cpp from scripts/fetch-tools.mjs, plus ffmpeg from ffmpeg-static (both per platform/arch)
    { from: "vendor/bin/${platform}-${arch}", to: "bin", filter: ["**/*", "!VERSION"] },
    { from: `node_modules/ffmpeg-static/ffmpeg${ext}`, to: `bin/ffmpeg${ext}` },
  ],
  win: {
    target: [{ target: "nsis", arch: ["x64"] }],
    icon: "build/icon.png",
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    artifactName: "Blockcast-Setup-${version}.${ext}",
  },
  mac: {
    target: [
      { target: "dmg", arch: ["arm64"] },
      { target: "zip", arch: ["arm64"] },
    ],
    category: "public.app-category.music",
    icon: "build/icon.png",
    ...(macSigned
      ? {
          // Developer ID from CSC_LINK; every binary in the bundle (helpers, whisper-cli, ffmpeg) is signed with the
          // hardened runtime, then the app is notarized by Apple (credentials from the APPLE_* variables).
          hardenedRuntime: true,
          entitlements: "build/entitlements.mac.plist",
          entitlementsInherit: "build/entitlements.mac.plist",
          gatekeeperAssess: false,
          notarize: true,
        }
      : {
          // Ad-hoc signature (free, no Apple account): Apple Silicon refuses to run completely unsigned apps
          // ("damaged"); with ad-hoc signing users only need a one-time "Open Anyway".
          identity: "-",
          hardenedRuntime: false,
          notarize: false,
        }),
    artifactName: "Blockcast-${version}-${arch}.${ext}",
  },
  dmg: { title: "Blockcast ${version}" },
  // Auto-update reads releases from the GitHub repository the app was built from.
  publish: repo ? [{ provider: "github", owner: repo.split("/")[0], repo: repo.split("/")[1], releaseType: "release" }] : null,
};
