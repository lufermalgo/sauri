// Checks that the runtime inside a packaged Sauri.app is byte for byte the runtime it was staged from, that every
// pinned binary still equals runtime-manifest.json and that no stray Python bytecode was shipped. Packaging must never
// rewrite them: a re-signed whisper-cli no longer equals its pin in engine-hashes.json, and the transcription engine
// then refuses to start.
//
// Usage: node desktop/scripts/verify-package.mjs <Sauri.app | win-unpacked folder> <runtime dir it was staged from>
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const fileSha = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** Relative paths with "/" on every system, so reports read the same on Windows. */
export const posixRelative = (base, full) => path.relative(base, full).split(path.sep).join("/");

function* regularFiles(base, dir = base) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* regularFiles(base, full);
    else if (entry.isFile()) yield posixRelative(base, full);
  }
}

/**
 * Bytecode that a run of the runtime's Python left behind (stage.mjs leaves it out; the app writes its own under
 * PYTHONPYCACHEPREFIX). Only components/ carries bytecode on purpose: compiled at build time, pinned by tree_sha256.
 */
export function strayBytecode(rel) {
  const parts = rel.split(/[\\/]/);
  return parts[0] !== "components" && (parts.includes("__pycache__") || rel.endsWith(".pyc"));
}

/** Problems in a packaged runtime; empty when it is intact. */
export function runtimeProblems(packaged, source) {
  const problems = [];
  const manifest = JSON.parse(fs.readFileSync(path.join(packaged, "runtime-manifest.json"), "utf8"));
  for (const artifact of manifest.artifacts) {
    // macOS keeps every tool in bin/; Windows gives whisper.cpp and llama.cpp their own folders (artifact.path).
    const dir = artifact.path ?? "bin";
    for (const [name, pin] of Object.entries(artifact.binaries ?? {})) {
      const file = path.join(packaged, ...dir.split("/"), name);
      if (!fs.existsSync(file)) problems.push(`${dir}/${name} is missing`);
      else if (fileSha(file) !== pin.sha256) problems.push(`${dir}/${name} differs from its pin`);
    }
  }
  let changed = 0;
  let stray = 0;
  for (const rel of regularFiles(packaged)) {
    if (strayBytecode(rel) && ++stray <= 5) problems.push(`${rel} is stray Python bytecode`);
    const original = path.join(source, rel);
    if (!fs.existsSync(original) || fileSha(original) !== fileSha(path.join(packaged, rel))) {
      changed += 1;
      if (changed <= 20) problems.push(`${rel} differs from the staged runtime`);
    }
  }
  if (changed > 20) problems.push(`... ${changed} files differ in total`);
  if (stray > 5) problems.push(`... ${stray} stray bytecode files in total`);
  return problems;
}

/** The runtime inside a packaged app: Sauri.app on macOS, the unpacked folder (resources/runtime) elsewhere. */
export function packagedRuntime(appPath) {
  return appPath.endsWith(".app")
    ? path.join(appPath, "Contents", "Resources", "runtime")
    : path.join(appPath, "resources", "runtime");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [appPath, source] = process.argv.slice(2);
  if (!appPath || !source) {
    console.error("usage: verify-package.mjs <Sauri.app | win-unpacked folder> <runtime dir>");
    process.exit(2);
  }
  const problems = runtimeProblems(packagedRuntime(appPath), source);
  if (problems.length > 0) {
    console.error(`the packaged runtime was changed:\n  ${problems.join("\n  ")}`);
    process.exit(1);
  }
  console.log("packaged runtime is the staged runtime, pinned binaries intact");
}
