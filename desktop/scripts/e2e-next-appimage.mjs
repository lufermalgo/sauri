// For the update end-to-end test only: from an AppImage and a copy of its extracted AppDir, builds the same app
// declaring a newer version (9.y.z), as a published AppImage would carry it, with its .sha256 beside it.
// Usage: node e2e-next-appimage.mjs <AppImage> <extracted squashfs-root (modified in place)> <output folder>
// Prints the new version. Needs mksquashfs (squashfs-tools) on PATH.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const [appImage, appDir, outDir] = process.argv.slice(2);
if (!appImage || !appDir || !outDir) throw new Error("usage: e2e-next-appimage.mjs <AppImage> <squashfs-root> <out>");

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

/** Rewrites package.json inside app.asar in place: the new version has the same length, so no offset moves. */
function bumpAsar(asarFile) {
  const asar = fs.readFileSync(asarFile);
  // Pickle: [4][header pickle size][payload size][string length][header JSON], files follow the header pickle.
  const headerPickleSize = asar.readUInt32LE(4);
  const headerLength = asar.readUInt32LE(12);
  const header = JSON.parse(asar.subarray(16, 16 + headerLength).toString("utf8"));
  const entry = header.files["package.json"];
  const start = 8 + headerPickleSize + Number(entry.offset);
  const original = asar.subarray(start, start + entry.size);
  const pkg = JSON.parse(original.toString("utf8"));
  const from = pkg.version;
  if (!/^[0-8]\.\d+\.\d+$/.test(from)) throw new Error(`cannot derive a newer version of the same length from ${from}`);
  const to = `9${from.slice(1)}`;
  const patched = Buffer.from(original.toString("utf8").replace(`"version": "${from}"`, `"version": "${to}"`));
  if (patched.length !== original.length || patched.equals(original)) throw new Error("package.json version not found");
  patched.copy(asar, start);
  let headerText = asar.subarray(16, 16 + headerLength).toString("utf8");
  if (entry.integrity) headerText = headerText.replaceAll(entry.integrity.hash, sha256(patched));
  Buffer.from(headerText).copy(asar, 16);
  fs.writeFileSync(asarFile, asar);
  return { from, to };
}

const { from, to } = bumpAsar(path.join(appDir, "resources", "app.asar"));
const desktopFile = path.join(appDir, "sauri.desktop");
fs.writeFileSync(desktopFile, fs.readFileSync(desktopFile, "utf8").replace(/^X-AppImage-Version=.*$/m, `X-AppImage-Version=${to}`));
const buildFile = path.join(appDir, "resources", "build.json");
if (fs.existsSync(buildFile)) {
  const build = JSON.parse(fs.readFileSync(buildFile, "utf8"));
  fs.writeFileSync(buildFile, `${JSON.stringify({ ...build, version: to }, null, 2)}\n`);
}

// The runtime is everything before the squashfs image; it is reused as it is.
const offset = Number(execFileSync(appImage, ["--appimage-offset"]).toString().trim());
const runtime = Buffer.alloc(offset);
const fd = fs.openSync(appImage, "r");
fs.readSync(fd, runtime, 0, offset, 0);
fs.closeSync(fd);

fs.mkdirSync(outDir, { recursive: true });
const name = `Sauri-${to}-linux-x86_64.AppImage`;
const output = path.join(outDir, name);
fs.rmSync(output, { force: true });
execFileSync("mksquashfs", [appDir, output, "-offset", String(offset), "-all-root", "-noappend", "-no-progress", "-quiet",
  "-no-xattrs", "-no-fragments", "-comp", "zstd"], { stdio: ["ignore", "ignore", "inherit"] });
const out = fs.openSync(output, "r+");
fs.writeSync(out, runtime, 0, offset, 0);
fs.closeSync(out);
fs.chmodSync(output, 0o755);
fs.writeFileSync(`${output}.sha256`, `${sha256(fs.readFileSync(output))}  ${name}\n`);
console.error(`[e2e-next-appimage] ${from} -> ${to}: ${output}`);
console.log(to);
