// Desktop build helpers.
//   node scripts/desktop.mjs electron   bundle electron/main.ts + preload.ts → dist-electron/
//   node scripts/desktop.mjs web        static export of the app → out/
//   node scripts/desktop.mjs dev        Next dev server + Electron pointing at it (hot reload)
//   node scripts/desktop.mjs start      Electron on the built out/ (what users get)
import { spawn } from "node:child_process";
import { build } from "esbuild";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const cmd = process.argv[2];

function run(command, args, env = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(command, args, { cwd: root, stdio: "inherit", shell: process.platform === "win32", env: { ...process.env, ...env } });
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${command} ${args.join(" ")} exited with ${code}`))));
  });
}

async function buildElectron() {
  const repo = process.env.GITHUB_REPOSITORY;
  const common = {
    bundle: true, platform: "node", target: "node22", format: "cjs", sourcemap: true, external: ["electron", "ffmpeg-static"], logLevel: "info",
    define: {
      "process.env.RELEASES_URL": JSON.stringify(repo ? `https://github.com/${repo}/releases/latest` : ""),
      // Signed macOS builds can replace themselves (Squirrel.Mac); unsigned ones only announce updates.
      "process.env.MAC_SIGNED": JSON.stringify(process.platform === "darwin" && process.env.CSC_LINK ? "1" : ""),
    },
  };
  await build({ ...common, entryPoints: ["electron/main.ts"], outfile: "dist-electron/main.js" });
  await build({ ...common, entryPoints: ["electron/preload.ts"], outfile: "dist-electron/preload.js" });
}

async function waitFor(url, timeoutMs = 120000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const electronBin = () => require("electron");

switch (cmd) {
  case "electron":
    await buildElectron();
    break;
  case "web":
    await run("npx", ["next", "build"], { BUILD_TARGET: "desktop" });
    break;
  case "dev": {
    await buildElectron();
    const url = process.env.ELECTRON_START_URL ?? "http://localhost:3000";
    let next;
    try {
      await fetch(url);
    } catch {
      next = spawn("npx", ["next", "dev"], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
    }
    await waitFor(url);
    const el = spawn(electronBin(), ["."], { cwd: root, stdio: "inherit", env: { ...process.env, ELECTRON_START_URL: url } });
    el.on("exit", () => {
      next?.kill();
      process.exit(0);
    });
    break;
  }
  case "start": {
    await buildElectron();
    const el = spawn(electronBin(), ["."], { cwd: root, stdio: "inherit" });
    el.on("exit", (code) => process.exit(code ?? 0));
    break;
  }
  default:
    console.error("Usage: node scripts/desktop.mjs <electron|web|dev|start>");
    process.exit(1);
}
