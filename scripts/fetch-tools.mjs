// Fetch or build the native whisper.cpp CLI for the current platform into vendor/bin/<platform>-<arch>/.
//
//   Windows x64:   official prebuilt release (whisper-bin-x64.zip, CPU, AVX2)
//   macOS:         built from source with Metal (GPU), needs Xcode command line tools + cmake
//   Linux:         built from source
//
// Versions are pinned (no GitHub API calls, which get rate-limited on shared CI runners).
// The desktop packager copies vendor/bin/<platform>-<arch>/ into the app's resources/bin/.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** whisper.cpp source tag (macOS/Linux builds) and the matching CI build that publishes Windows binaries. */
const WHISPER_TAG = "v1.9.6";
const WINDOWS_BUILD = "b5907";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]+$/, "");
const target = `${process.platform}-${process.arch}`;
const outDir = join(root, "vendor", "bin", target);
const exe = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
const force = process.argv.includes("--force");
const inCI = !!process.env.GITHUB_ACTIONS;

/** Run a command, echoing output; on failure throw with the tail of the output (shown as a CI annotation). */
function run(cmd, args, opts = {}) {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.error || r.status !== 0) {
    const tail = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.split("\n").filter(Boolean).slice(-25).join("\n");
    throw new Error(`${cmd} ${args.slice(0, 3).join(" ")}… failed (${r.error?.message ?? `exit ${r.status}`})\n${tail}`);
  }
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

async function main() {
  if (existsSync(join(outDir, exe)) && !force) {
    console.log(`whisper-cli already present in ${outDir}`);
    return;
  }
  mkdirSync(outDir, { recursive: true });

  if (target === "win32-x64") {
    const url = `https://github.com/ggml-org/whisper.cpp/releases/download/${WINDOWS_BUILD}/whisper-bin-x64.zip`;
    console.log(`Downloading ${url}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Download failed: ${res.status} ${res.statusText}`);
    const zip = join(tmpdir(), `whisper-bin-x64-${WINDOWS_BUILD}.zip`);
    writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
    const unpack = join(tmpdir(), `whisper-bin-x64-${WINDOWS_BUILD}`);
    rmSync(unpack, { recursive: true, force: true });
    mkdirSync(unpack, { recursive: true });
    // Windows' own bsdtar: a GNU tar from Git Bash on PATH would treat "C:" as a remote host.
    run(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", zip, "-C", unpack]);
    const cli = findFile(unpack, exe);
    if (!cli) throw new Error("whisper-cli.exe not found in the release archive");
    const binDir = join(cli, "..");
    for (const f of readdirSync(binDir)) if (f === exe || /\.dll$/i.test(f)) copyFileSync(join(binDir, f), join(outDir, f));
    writeFileSync(join(outDir, "VERSION"), `whisper.cpp ${WINDOWS_BUILD} (official Windows x64 CPU build)\n`);
  } else {
    const src = join(tmpdir(), `whisper.cpp-${WHISPER_TAG}`);
    if (!existsSync(join(src, "CMakeLists.txt"))) {
      rmSync(src, { recursive: true, force: true });
      run("git", ["clone", "--depth", "1", "--branch", WHISPER_TAG, "https://github.com/ggml-org/whisper.cpp.git", src]);
    }
    const flags = ["-DBUILD_SHARED_LIBS=OFF", "-DWHISPER_BUILD_TESTS=OFF", "-DWHISPER_BUILD_SERVER=OFF", "-DCMAKE_BUILD_TYPE=Release"];
    if (process.platform === "darwin") flags.push("-DGGML_METAL=ON", "-DGGML_METAL_EMBED_LIBRARY=ON", "-DGGML_NATIVE=OFF");
    run("cmake", ["--version"]);
    run("cmake", ["-S", ".", "-B", "build", ...flags], { cwd: src });
    run("cmake", ["--build", "build", "--config", "Release", "--target", "whisper-cli", "-j", "4"], { cwd: src });
    const cli = findFile(join(src, "build"), exe);
    if (!cli) throw new Error("The build did not produce whisper-cli");
    copyFileSync(cli, join(outDir, exe));
    writeFileSync(join(outDir, "VERSION"), `whisper.cpp ${WHISPER_TAG} (built from source${process.platform === "darwin" ? ", Metal" : ""})\n`);
  }
  console.log(`whisper-cli → ${outDir} (${(statSync(join(outDir, exe)).size / 1e6).toFixed(1)} MB)`);
}

try {
  await main();
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  // Annotations are readable on public repos without admin rights, unlike raw job logs.
  if (inCI) console.log(`::error title=whisper.cpp (${target})::${msg.replace(/%/g, "%25").replace(/\r?\n/g, "%0A")}`);
  console.error(msg);
  process.exit(1);
}
