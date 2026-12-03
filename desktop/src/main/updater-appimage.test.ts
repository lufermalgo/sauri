// The AppImage updater (design-linux-appimage §2): the verified AppImage is extracted so the new core can migrate the
// data, then renamed over $APPIMAGE in one step; the old file waits as `.<name>-previous` until the new one started.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linux } from "./platform/index.ts";
import { appImageFile, appImageRelaunch, appImageUpdate, launcher, linuxUpdate, previousAppImage } from "./platform/linux.ts";
import { startAfterExit } from "./platform/run.ts";
import { PlatformError } from "./platform/types.ts";
import type { ReleaseSource } from "./releases.ts";
import { appBundleOf } from "./uninstall.ts";
import { applyUpdate, type ApplyDeps, type Release, readStaged, stageRelease } from "./updater.ts";

const REPO = "owner/sauri";
const NAME = (version: string) => `Sauri-${version}-linux-x86_64.AppImage`;
const platform = { ...linux, update: appImageUpdate };
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-update-appimage-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A stand-in AppImage: `--appimage-extract` writes the AppDir an AppImage of `version` carries. */
function fakeAppImage(version: string, extracts = true): Buffer {
  const desktop = `[Desktop Entry]\nName=Sauri\nX-AppImage-Version=${version}\n`;
  return Buffer.from(
    extracts
      ? `#!/bin/sh\n[ "$1" = --appimage-extract ] || exit 2\nmkdir -p squashfs-root/resources\n` +
          `printf '#!/bin/sh\\n' > squashfs-root/AppRun\nprintf '${desktop.replace(/\n/g, "\\n")}' > squashfs-root/sauri.desktop\n`
      : "#!/bin/sh\nexit 1\n",
  );
}

async function serve(files: Record<string, Buffer | string>) {
  const server = http.createServer((request, response) => {
    const body = files[(request.url ?? "").split("/").pop() ?? ""];
    if (body === undefined) return void response.writeHead(404).end();
    const data = Buffer.from(body);
    response.writeHead(200, { "Content-Length": data.length }).end(data);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const source: ReleaseSource = { repo: REPO, feedUrl: `${base}/feed.json`, loopback: true };
  return { server, base, source };
}

function release(base: string, version: string, file: Buffer, sum: string): Release {
  const url = (name: string) => `${base}/${REPO}/releases/download/v${version}/${name}`;
  return {
    version,
    zip: { name: NAME(version), url: url(NAME(version)), size: file.length },
    sha256: { name: `${NAME(version)}.sha256`, url: url(`${NAME(version)}.sha256`), size: Buffer.byteLength(sum) },
  };
}

const sumOf = (data: Buffer, name: string) => `${createHash("sha256").update(data).digest("hex")}  ${name}\n`;

describe.runIf(process.platform !== "win32")("which Linux update applies", () => {
  it("an AppImage replaces itself; the .deb goes to the system installer", () => {
    const file = path.join(dir, "Sauri.AppImage");
    fs.writeFileSync(file, "app");
    expect(linuxUpdate({ APPIMAGE: file })).toBe(appImageUpdate);
    expect(linuxUpdate({}).install).toBe("installer");
    expect(appImageUpdate.install).toBe("swap");
    expect(appImageUpdate.assetName("0.3.0")).toBe("Sauri-0.3.0-linux-x86_64.AppImage");
  });

  it("takes $APPIMAGE only as an absolute path to a regular .AppImage file, never anything else", () => {
    const file = path.join(dir, "Sauri.AppImage");
    fs.writeFileSync(file, "app");
    fs.writeFileSync(path.join(dir, "notes.txt"), "not an app");
    fs.mkdirSync(path.join(dir, "Folder.AppImage"));
    fs.symlinkSync(path.join(dir, "notes.txt"), path.join(dir, "Link.AppImage"));
    expect(appImageFile({ APPIMAGE: file })).toBe(file);
    for (const other of ["relative/Sauri.AppImage", path.join(dir, "notes.txt"), path.join(dir, "Folder.AppImage"),
      path.join(dir, "Link.AppImage"), path.join(dir, "Missing.AppImage"), "/", ""]) {
      expect(appImageFile({ APPIMAGE: other })).toBeNull();
      expect(linuxUpdate({ APPIMAGE: other }).install).toBe("installer");
      expect(linux.installedApp?.("/tmp/.mount_SauriAb12/sauri", { APPIMAGE: other })).toBeNull();
      expect(appBundleOf("/tmp/.mount_SauriAb12/sauri", true, linux, { APPIMAGE: other })).toBeNull();
    }
  });

  it("starts and relaunches the AppImage file, never its temporary mount", () => {
    const env = { APPIMAGE: path.join(dir, "Sauri.AppImage") };
    fs.writeFileSync(env.APPIMAGE, "app");
    expect(launcher("/tmp/.mount_SauriAb12/sauri", env)).toBe(env.APPIMAGE);
    expect(linux.installedApp?.("/tmp/.mount_SauriAb12/sauri", env)).toBe(env.APPIMAGE);
    expect(linux.installedApp?.("/opt/Sauri/sauri", {})).toBeNull();
    expect(linux.relaunchCommand?.(1, [], {})).toBeNull(); // the .deb: Electron's own relaunch
  });

  it("opens the AppImage again once the old process has exited, without the old mount's paths", async () => {
    const mount = "/tmp/.mount_SauriAb12";
    const record = path.join(dir, "started.txt");
    const appImage = path.join(dir, "Sauri.AppImage");
    fs.writeFileSync(appImage, `#!/bin/sh\n{ echo "args:$*"; echo "APPDIR:\${APPDIR:-}"; echo "PATH:$PATH"; } > "${record}"\n`, { mode: 0o755 });
    const old = spawn("sleep", ["1"]);
    const command = appImageRelaunch(old.pid as number, ["--flag"], {
      APPIMAGE: appImage, APPDIR: mount, ARGV0: "Sauri", PATH: `${mount}:${mount}/usr/sbin:/usr/bin:/bin`,
      LD_LIBRARY_PATH: `${mount}/usr/lib`,
    });
    expect(command).not.toBeNull();
    expect(startAfterExit(command as NonNullable<typeof command>)).toBe("");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fs.existsSync(record)).toBe(false); // the old process is still running
    await new Promise((resolve) => old.once("exit", resolve));
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(record) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fs.readFileSync(record, "utf8").split("\n")).toEqual(["args:--flag", "APPDIR:", "PATH:/usr/bin:/bin", ""]);
  });
});

describe.runIf(process.platform !== "win32")("AppImage updates", () => {
  it("the AppImage file is the app: replaceable where its owner keeps it, not in a folder of root's", () => {
    const file = path.join(dir, NAME("0.2.6"));
    fs.writeFileSync(file, "app", { mode: 0o755 });
    expect(appBundleOf("/tmp/.mount_SauriAb12/sauri", true, linux, { APPIMAGE: file })).toEqual({ path: file, writable: true });
    fs.chmodSync(dir, 0o555);
    try {
      expect(appBundleOf("/tmp/.mount_SauriAb12/sauri", true, linux, { APPIMAGE: file })?.writable).toBe(process.getuid?.() === 0);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
    expect(appBundleOf("/opt/Sauri/sauri", true, linux, {})).toBeNull();
  });

  it("downloads, verifies and extracts the AppImage, and confirms the version it declares", async () => {
    const file = fakeAppImage("0.3.0");
    const sum = sumOf(file, NAME("0.3.0"));
    const { server, base, source } = await serve({ [NAME("0.3.0")]: file, [`${NAME("0.3.0")}.sha256`]: sum });
    try {
      const updates = path.join(dir, "updates");
      const staged = await stageRelease(source, release(base, "0.3.0", file, sum), updates, fetch, undefined, platform);
      expect(staged.version).toBe("0.3.0");
      expect(fs.readFileSync(path.join(staged.appPath, "Sauri.AppImage"))).toEqual(file);
      expect(fs.statSync(path.join(staged.appPath, "Sauri.AppImage")).mode & 0o777).toBe(0o755);
      expect(appImageUpdate.resourcesDir(staged.appPath)).toBe(path.join(staged.appPath, "squashfs-root", "resources"));
      expect(readStaged(updates, platform)).toEqual(staged);
    } finally {
      server.close();
    }
  });

  it("refuses an AppImage that declares another version or cannot be extracted", async () => {
    for (const [index, file] of [fakeAppImage("0.2.9"), fakeAppImage("0.3.0", false)].entries()) {
      const sum = sumOf(file, NAME("0.3.0"));
      const { server, base, source } = await serve({ [NAME("0.3.0")]: file, [`${NAME("0.3.0")}.sha256`]: sum });
      try {
        const updates = path.join(dir, `updates-${index}`);
        await expect(stageRelease(source, release(base, "0.3.0", file, sum), updates, fetch, undefined, platform)).rejects
          .toMatchObject({ code: expect.stringMatching(/^(staged_version_mismatch|unzip_failed)$/) });
        expect(readStaged(updates, platform)).toBeNull();
      } finally {
        server.close();
      }
    }
  });

  it("puts the new file in place of $APPIMAGE in one step and keeps the old one until the new version starts", async () => {
    const apps = path.join(dir, "Apps");
    fs.mkdirSync(apps);
    const current = path.join(apps, NAME("0.2.6"));
    fs.writeFileSync(current, "old", { mode: 0o755 });
    const staged = path.join(dir, "staged");
    fs.mkdirSync(staged);
    fs.writeFileSync(path.join(staged, "Sauri.AppImage"), "new");

    await appImageUpdate.swap(current, staged);
    expect(fs.readFileSync(current, "utf8")).toBe("new");
    expect(fs.statSync(current).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(previousAppImage(current), "utf8")).toBe("old");
    expect(fs.readdirSync(apps).sort()).toEqual([`.${NAME("0.2.6")}-previous`, NAME("0.2.6")]);

    appImageUpdate.settle?.(current);
    expect(fs.readdirSync(apps)).toEqual([NAME("0.2.6")]);
  });

  it("leaves $APPIMAGE as it was when the new file cannot be written", async () => {
    const current = path.join(dir, NAME("0.2.6"));
    fs.writeFileSync(current, "old", { mode: 0o755 });
    const staged = path.join(dir, "staged-without-file");
    fs.mkdirSync(staged);
    await expect(appImageUpdate.swap(current, staged)).rejects.toBeInstanceOf(PlatformError);
    expect(fs.readFileSync(current, "utf8")).toBe("old");
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".new"))).toEqual([]);
  });

  it("migrates with the staged core first, then swaps and relaunches", async () => {
    const current = path.join(dir, NAME("0.2.6"));
    fs.writeFileSync(current, "old", { mode: 0o755 });
    const staged = path.join(dir, "updates", "0.3.0", "app");
    fs.mkdirSync(staged, { recursive: true });
    fs.writeFileSync(path.join(staged, "Sauri.AppImage"), "new");
    const database = path.join(dir, "Database");
    fs.mkdirSync(path.join(database, "pgdata"), { recursive: true });
    fs.writeFileSync(path.join(database, "pgdata", "PG_VERSION"), "16\n");
    const order: string[] = [];
    const deps: ApplyDeps = {
      processing: async () => 0,
      stopServices: async () => void order.push("stop"),
      startDatabase: async () => void order.push("start database"),
      stopDatabase: async () => void order.push("stop database"),
      migrate: async (app) => {
        order.push(`migrate ${path.relative(dir, appImageUpdate.resourcesDir(app))}`);
        return true;
      },
      restartServices: vi.fn(),
      swap: (from, to) => appImageUpdate.swap(from, to),
      applied: (version) => void order.push(`applied ${version}`),
      relaunch: () => void order.push("relaunch"),
      log: () => undefined,
    };
    const result = await applyUpdate({
      staged: { version: "0.3.0", appPath: staged, zipPath: path.join(staged, "Sauri.AppImage"), sha256: "x" },
      bundle: { path: current, writable: true },
      databaseDir: database,
      fromVersion: "0.2.6",
      deps,
    });
    expect(result).toEqual({ ok: true, version: "0.3.0" });
    expect(order).toEqual([
      "stop",
      "start database",
      `migrate ${path.join("updates", "0.3.0", "app", "squashfs-root", "resources")}`,
      "stop database",
      "applied 0.3.0",
      "relaunch",
    ]);
    expect(fs.readFileSync(current, "utf8")).toBe("new");
  });
});
