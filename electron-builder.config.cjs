/**
 * electron-builder configuration.
 *
 *   npm run desktop:dist          build installers for this OS into release/ (no publishing)
 *   CI (.github/workflows)        builds Windows + macOS on a version tag and publishes a GitHub Release
 *
 * No paid certificates by choice: Windows shows SmartScreen "More info → Run anyway" on first launch; the macOS
 * build is ad-hoc signed and needs a one-time "Open Anyway" (System Settings → Privacy & Security).
 */
const ext = process.platform === "win32" ? ".exe" : "";
const repo = process.env.GITHUB_REPOSITORY; // "owner/name", set by GitHub Actions

/** @type {import("electron-builder").Configuration} */
module.exports = {
  appId: "app.podcasteditor.desktop",
  productName: "Podcast Editor",
  copyright: "Podcast Editor",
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
    artifactName: "Podcast-Editor-Setup-${version}.${ext}",
  },
  mac: {
    target: [
      { target: "dmg", arch: ["arm64"] },
      { target: "zip", arch: ["arm64"] },
    ],
    category: "public.app-category.music",
    icon: "build/icon.png",
    // Ad-hoc signature (free, no Apple account): Apple Silicon refuses to run completely unsigned apps
    // ("damaged"); with ad-hoc signing users only need a one-time "Open Anyway".
    identity: "-",
    hardenedRuntime: false,
    artifactName: "Podcast-Editor-${version}-${arch}.${ext}",
  },
  dmg: { title: "Podcast Editor ${version}" },
  // Auto-update reads releases from the GitHub repository the app was built from.
  publish: repo ? [{ provider: "github", owner: repo.split("/")[0], repo: repo.split("/")[1], releaseType: "release" }] : null,
};
