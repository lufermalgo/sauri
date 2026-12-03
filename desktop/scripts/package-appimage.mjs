// Builds desktop/out/Sauri-<version>-linux-x86_64.AppImage and its .sha256 from the app electron-builder unpacked for
// the .deb (desktop/out/linux-unpacked), on Ubuntu 22.04. Run by package-linux.sh after the .deb.
//
// electron-builder's AppImage target is not used: its AppRun adds --no-sandbox whenever user namespaces are missing.
// The AppDir gets Sauri's own AppRun (desktop/linux/AppRun.sh) and secret-tool (an AppImage cannot depend on the
// system's libsecret-tools); then electron-builder's static runtime (no libfuse2) and mksquashfs from its toolset
// 1.0.3, which electron-builder downloads and checks against a pinned SHA-256, make the file.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DESKTOP = path.resolve(import.meta.dirname, "..");
const OUT = path.join(DESKTOP, "out");
const UNPACKED = path.join(OUT, "linux-unpacked");
const TOOLSET = "1.0.3";
const MESSAGE_KEYS = ["glibc", "sandbox_deb", "sandbox", "libraries"];
const SECRET_TOOL = "/usr/bin/secret-tool";

const require = createRequire(path.join(DESKTOP, "package.json"));
const { getAppImageTools } = require("app-builder-lib/out/toolsets/linux");
const { Arch } = require("builder-util");

function die(message) {
  console.error(`[package-appimage] ERROR: ${message}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options });
}

const shellQuote = (text) => `'${text.replace(/'/g, "'\\''")}'`;

/** AppRun with the runtime's glibc floor and the messages from the desktop locales (no text lives in the script). */
export function appRunScript() {
  const buildScript = fs.readFileSync(path.join(DESKTOP, "scripts", "build-runtime-linux.sh"), "utf8");
  const glibc = /^MAX_GLIBC="([0-9.]+)"/m.exec(buildScript)?.[1] ?? die("MAX_GLIBC not found in build-runtime-linux.sh");
  const lines = [];
  for (const locale of ["es", "en"]) {
    const catalog = JSON.parse(fs.readFileSync(path.join(DESKTOP, "src", "locales", `${locale}.json`), "utf8"));
    for (const key of MESSAGE_KEYS) {
      const text = catalog[`appimage.${key}`] ?? die(`desktop/src/locales/${locale}.json has no appimage.${key}`);
      lines.push(`msg_${locale}_${key}=${shellQuote(text)}`);
    }
  }
  const script = fs.readFileSync(path.join(DESKTOP, "linux", "AppRun.sh"), "utf8")
    .replaceAll("@NEEDED_GLIBC@", glibc)
    .replaceAll("@MESSAGES@", lines.join("\n"));
  if (/@[A-Z_]+@/.test(script)) die("AppRun.sh has an unfilled placeholder");
  return script;
}

/** secret-tool and its libsecret, from the build machine's libsecret-tools, beside the runtime's own tools. */
function addSecretTool(runtime) {
  if (!fs.existsSync(SECRET_TOOL)) die(`${SECRET_TOOL} is missing: install libsecret-tools on the build machine`);
  const linked = /libsecret-1\.so\.0 => (\S+)/.exec(run("ldd", [SECRET_TOOL]))?.[1] ?? die("secret-tool does not link libsecret");
  const bin = path.join(runtime, "bin", "secret-tool");
  const lib = path.join(runtime, "lib");
  fs.mkdirSync(lib, { recursive: true });
  fs.copyFileSync(SECRET_TOOL, bin);
  fs.chmodSync(bin, 0o755);
  fs.copyFileSync(fs.realpathSync(linked), path.join(lib, "libsecret-1.so.0"));
  run("patchelf", ["--set-rpath", "$ORIGIN/../lib", bin]);
  // LGPL-2.1: the license travels with the library.
  const licenses = path.join(runtime, "licenses", "libsecret");
  fs.mkdirSync(licenses, { recursive: true });
  for (const doc of ["libsecret-1-0", "libsecret-tools"]) {
    const copyright = `/usr/share/doc/${doc}/copyright`;
    if (fs.existsSync(copyright)) fs.copyFileSync(copyright, path.join(licenses, `${doc}.copyright`));
  }
  // It resolves its own libsecret, and only the system's glib and D-Bus.
  const resolved = run("ldd", [bin]);
  const found = /libsecret-1\.so\.0 => (\S+)/.exec(resolved)?.[1];
  if (!found || path.resolve(found) !== path.join(lib, "libsecret-1.so.0") || /not found/.test(resolved)) {
    die(`the bundled secret-tool does not resolve its libraries:\n${resolved}`);
  }
}

/** The menu entry; X-AppImage-Version is what the updater reads from a staged AppImage (platform/linux.ts). */
export function desktopEntry(synopsis, version) {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Sauri",
    `Comment=${synopsis}`,
    "Exec=sauri %U",
    "Icon=sauri",
    "Terminal=false",
    "Categories=Office;",
    "StartupWMClass=Sauri",
    `X-AppImage-Version=${version}`,
    "",
  ].join("\n");
}

async function main() {
  if (process.platform !== "linux" || process.arch !== "x64") die("requires Linux x86_64");
  if (!fs.existsSync(path.join(UNPACKED, "sauri"))) die(`no unpacked app at ${UNPACKED}; build the .deb first`);
  const { version } = JSON.parse(fs.readFileSync(path.join(DESKTOP, "package.json"), "utf8"));
  const { linux } = JSON.parse(fs.readFileSync(path.join(DESKTOP, "electron-builder.json"), "utf8"));
  const tools = await getAppImageTools(TOOLSET, Arch.x64);

  // The runtime is static: it must not ask the system for libfuse.so.2, which Ubuntu 24.04 and Fedora lack.
  const runtimeLinks = (() => {
    try {
      return run("ldd", [tools.runtime], { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      return `${error.stdout ?? ""}${error.stderr ?? ""}`;
    }
  })();
  if (!/not a dynamic executable|statically linked/.test(runtimeLinks)) die(`the AppImage runtime is not static:\n${runtimeLinks}`);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-appimage-"));
  try {
    const appDir = path.join(work, "Sauri.AppDir");
    run("cp", ["-a", UNPACKED, appDir]);
    fs.writeFileSync(path.join(appDir, "AppRun"), appRunScript(), { mode: 0o755 });
    fs.writeFileSync(path.join(appDir, "sauri.desktop"), desktopEntry(linux.synopsis, version), { mode: 0o644 });
    fs.copyFileSync(path.join(DESKTOP, linux.icon), path.join(appDir, "sauri.png"));
    fs.symlinkSync("sauri.png", path.join(appDir, ".DirIcon"));
    fs.mkdirSync(path.join(appDir, "usr", "lib"), { recursive: true });
    run("cp", ["-a", `${tools.runtimeLibraries}/.`, path.join(appDir, "usr", "lib")]);
    addSecretTool(path.join(appDir, "resources", "runtime"));
    run(tools.desktopFileValidate, [path.join(appDir, "sauri.desktop")]);

    const output = path.join(OUT, `Sauri-${version}-linux-x86_64.AppImage`);
    fs.rmSync(output, { force: true });
    const runtimeData = fs.readFileSync(tools.runtime);
    run(tools.mksquashfs, [appDir, output, "-offset", String(runtimeData.length), "-all-root", "-noappend",
      "-no-progress", "-quiet", "-no-xattrs", "-no-fragments", "-comp", "zstd"]);
    const fd = fs.openSync(output, "r+");
    fs.writeSync(fd, runtimeData, 0, runtimeData.length, 0);
    fs.closeSync(fd);
    fs.chmodSync(output, 0o755);

    // Read the file back as a person's machine would and check what matters.
    const check = path.join(work, "check");
    fs.mkdirSync(check);
    run(output, ["--appimage-extract"], { cwd: check, stdio: ["ignore", "ignore", "inherit"] });
    const root = path.join(check, "squashfs-root");
    const must = (relative, why) => fs.existsSync(path.join(root, relative)) || die(`the AppImage has no ${relative} (${why})`);
    must("resources/runtime/python/bin/python3", "the runtime");
    must("resources/runtime/bin/secret-tool", "the keyring tool");
    must("resources/app-sources", "the app's sources");
    for (const forbidden of ["resources/runtime/components/diar", "resources/runtime/components/torch"]) {
      if (fs.existsSync(path.join(root, forbidden))) die(`${forbidden} must not ship`);
    }
    for (const file of ["AppRun", "sauri.desktop"]) {
      const lines = fs.readFileSync(path.join(root, file), "utf8").split("\n").filter((line) => !line.trim().startsWith("#"));
      if (lines.some((line) => line.includes("--no-sandbox"))) die(`${file} turns Chrome's sandbox off`);
    }

    const digest = crypto.createHash("sha256").update(fs.readFileSync(output)).digest("hex");
    fs.writeFileSync(`${output}.sha256`, `${digest}  ${path.basename(output)}\n`);
    console.log(`[package-appimage] ${path.basename(output)} ${fs.statSync(output).size} bytes sha256 ${digest}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
