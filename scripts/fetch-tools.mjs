// Fetch or build the native whisper.cpp CLI for the current platform into vendor/bin/<platform>-<arch>/.
//
//   Windows x64:   official prebuilt release (whisper-bin-x64.zip, CPU, AVX2)
//   macOS:         built from source with Metal (GPU) — needs Xcode command line tools + cmake
//   Linux:         built from source
//
// The desktop packager copies vendor/bin/<platform>-<arch>/ into the app's resources/bin/.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, copyFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]+$/, "");
const target = `${process.platform}-${process.arch}`;
const outDir = join(root, "vendor", "bin", target);
const exe = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
const force = process.argv.includes("--force");

if (existsSync(join(outDir, exe)) && !force) {
  console.log(`whisper-cli already present in ${outDir}`);
  process.exit(0);
}
mkdirSync(outDir, { recursive: true });

async function latestReleaseWith(asset) {
  const res = await fetch("https://api.github.com/repos/ggml-org/whisper.cpp/releases?per_page=15", { headers: { "User-Agent": "podcast-editor-build" } });
  if (!res.ok) throw new Error(`GitHub API: ${res.status}`);
  for (const r of await res.json()) {
    const a = (r.assets ?? []).find((x) => x.name === asset);
    if (a) return { tag: r.tag_name, url: a.browser_download_url };
  }
  throw new Error(`No whisper.cpp release has ${asset}`);
}

function findFile(dir, name) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      const f = findFile(p, name);
      if (f) return f;
    } else if (e.name === name) return p;
  }
  return undefined;
}

if (target === "win32-x64") {
  const { tag, url } = await latestReleaseWith("whisper-bin-x64.zip");
  console.log(`Downloading whisper.cpp ${tag} (${url})`);
  const zip = join(tmpdir(), `whisper-bin-x64-${tag}.zip`);
  writeFileSync(zip, Buffer.from(await (await fetch(url)).arrayBuffer()));
  const unpack = join(tmpdir(), `whisper-bin-x64-${tag}`);
  rmSync(unpack, { recursive: true, force: true });
  mkdirSync(unpack, { recursive: true });
  // Use Windows' own bsdtar: a GNU tar from Git Bash on PATH would treat "C:" as a remote host.
  execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", zip, "-C", unpack]);
  const cli = findFile(unpack, exe);
  if (!cli) throw new Error("whisper-cli.exe not found in the release archive");
  const binDir = join(cli, "..");
  for (const f of readdirSync(binDir)) {
    if (/\.(exe|dll)$/i.test(f) && (f === exe || /\.dll$/i.test(f))) copyFileSync(join(binDir, f), join(outDir, f));
  }
  writeFileSync(join(outDir, "VERSION"), `whisper.cpp ${tag} (official Windows x64 CPU build)\n`);
} else {
  // Build from source (macOS gets Metal acceleration by default).
  const res = await fetch("https://api.github.com/repos/ggml-org/whisper.cpp/releases/latest", { headers: { "User-Agent": "podcast-editor-build" } });
  const tag = (await res.json()).tag_name;
  const src = join(tmpdir(), `whisper.cpp-${tag}`);
  if (!existsSync(src)) execFileSync("git", ["clone", "--depth", "1", "--branch", tag, "https://github.com/ggml-org/whisper.cpp.git", src], { stdio: "inherit" });
  const flags = ["-DBUILD_SHARED_LIBS=OFF", "-DWHISPER_BUILD_TESTS=OFF", "-DCMAKE_BUILD_TYPE=Release"];
  if (process.platform === "darwin") flags.push("-DGGML_METAL=ON", "-DGGML_METAL_EMBED_LIBRARY=ON");
  execFileSync("cmake", ["-B", "build", ...flags], { cwd: src, stdio: "inherit" });
  execFileSync("cmake", ["--build", "build", "--config", "Release", "-j", "--target", "whisper-cli"], { cwd: src, stdio: "inherit" });
  const cli = findFile(join(src, "build"), exe);
  if (!cli) throw new Error("build did not produce whisper-cli");
  copyFileSync(cli, join(outDir, exe));
  writeFileSync(join(outDir, "VERSION"), `whisper.cpp ${tag} (built from source${process.platform === "darwin" ? ", Metal" : ""})\n`);
}
console.log(`whisper-cli → ${outDir} (${(statSync(join(outDir, exe)).size / 1e6).toFixed(1)} MB)`);
