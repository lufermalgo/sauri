// The Linux updater (Requirement 12.2): a newer .deb is downloaded and checked like the macOS zip, then handed to the
// person's system installer, never swapped (the app lives in /opt, owned by root).
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linux, mac } from "./platform/index.ts";
import type { ReleaseSource } from "./releases.ts";
import { applyUpdate, type ApplyDeps, readStaged, type Release, stageRelease } from "./updater.ts";

const showMessageBox = vi.fn();
vi.mock("electron", () => ({ dialog: { showMessageBox: (...args: unknown[]) => showMessageBox(...args) } }));

const REPO = "owner/sauri-app";
const DEB = (version: string) => `Sauri-${version}-linux-amd64.deb`;
let dir: string;
let previousPath: string | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-update-linux-"));
  previousPath = process.env.PATH;
});

afterEach(() => {
  process.env.PATH = previousPath;
  fs.rmSync(dir, { recursive: true, force: true });
  showMessageBox.mockReset();
});

/** A stand-in for dpkg-deb that reports `version` as the package's Version field. */
function fakeDpkgDeb(version: string): void {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "dpkg-deb"), `#!/bin/sh\n[ "$1" = --field ] && [ "$3" = Version ] && [ -f "$2" ] && echo ${version}\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${previousPath ?? ""}`;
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

function release(base: string, version: string, deb: Buffer, sum: string): Release {
  const url = (name: string) => `${base}/${REPO}/releases/download/v${version}/${name}`;
  return {
    version,
    zip: { name: DEB(version), url: url(DEB(version)), size: deb.length },
    sha256: { name: `${DEB(version)}.sha256`, url: url(`${DEB(version)}.sha256`), size: Buffer.byteLength(sum) },
  };
}

const debBytes = Buffer.from("!<arch>\nsynthetic package for the updater test\n");
const sumOf = (data: Buffer, name: string) => `${createHash("sha256").update(data).digest("hex")}  ${name}\n`;

describe.runIf(process.platform !== "win32")("Linux updates", () => {
  it("downloads and verifies the .deb, and stages the file itself", async () => {
    fakeDpkgDeb("0.3.0");
    const sum = sumOf(debBytes, DEB("0.3.0"));
    const { server, base, source } = await serve({ [DEB("0.3.0")]: debBytes, [`${DEB("0.3.0")}.sha256`]: sum });
    try {
      const updates = path.join(dir, "updates");
      const staged = await stageRelease(source, release(base, "0.3.0", debBytes, sum), updates, fetch, undefined, linux);
      expect(staged.version).toBe("0.3.0");
      expect(staged.appPath).toBe(staged.zipPath);
      expect(fs.readFileSync(staged.appPath)).toEqual(debBytes);
      expect(readStaged(updates, linux)).toEqual(staged);
    } finally {
      server.close();
    }
  });

  it("refuses a .deb whose package version is not the release's", async () => {
    fakeDpkgDeb("0.2.9");
    const sum = sumOf(debBytes, DEB("0.3.0"));
    const { server, base, source } = await serve({ [DEB("0.3.0")]: debBytes, [`${DEB("0.3.0")}.sha256`]: sum });
    try {
      const updates = path.join(dir, "updates");
      await expect(stageRelease(source, release(base, "0.3.0", debBytes, sum), updates, fetch, undefined, linux))
        .rejects.toMatchObject({ code: "staged_version_mismatch" });
      expect(readStaged(updates, linux)).toBeNull();
    } finally {
      server.close();
    }
  });

  it("never replaces the installed app: it hands the verified .deb over and touches no data", async () => {
    const deb = path.join(dir, DEB("0.3.0"));
    fs.writeFileSync(deb, debBytes);
    const deps = { processing: vi.fn(), stopServices: vi.fn(), swap: vi.fn(), migrate: vi.fn() };
    const result = await applyUpdate({
      staged: { version: "0.3.0", appPath: deb, zipPath: deb, sha256: "x" },
      bundle: null, // appBundleOf finds no .app on Linux: /opt/Sauri is the system's
      databaseDir: path.join(dir, "Database"),
      fromVersion: "0.2.6",
      deps: deps as unknown as ApplyDeps,
    });
    expect(result).toEqual({ ok: false, reason: "not_writable", detail: deb });
    for (const call of Object.values(deps)) expect(call).not.toHaveBeenCalled();
  });
});

describe("installing a Linux update", () => {
  /** A controller with a verified .deb waiting, as after a download. */
  async function ready(processing: number | null, openResult = "") {
    const { UpdateController } = await import("./update-menu.ts");
    const deb = path.join(dir, "0.3.0", DEB("0.3.0"));
    fs.mkdirSync(path.dirname(deb), { recursive: true });
    fs.writeFileSync(deb, debBytes);
    fs.writeFileSync(path.join(dir, "staged.json"), JSON.stringify({ version: "0.3.0", appPath: deb, zipPath: deb, sha256: "x" }));
    const calls: string[] = [];
    const deps = {
      processing: vi.fn(async () => processing),
      stopServices: vi.fn(async () => void calls.push("stop services")),
      restartServices: vi.fn(async () => void calls.push("restart services")),
    };
    const controller = new UpdateController({
      currentVersion: "0.2.6",
      source: { repo: REPO, feedUrl: "http://127.0.0.1:9/feed.json", loopback: true },
      updatesDir: dir,
      databaseDir: () => path.join(dir, "Database"),
      bundle: () => null,
      autoCheck: () => false,
      saveAutoCheck: () => undefined,
      locale: () => "es",
      deps: () => deps as unknown as Omit<ApplyDeps, "log">,
      log: () => undefined,
      onChange: () => undefined,
      platform: () => linux,
      openPath: vi.fn(async (file: string) => {
        calls.push(`open ${path.basename(file)}`);
        return openResult;
      }),
      quit: vi.fn(() => void calls.push("quit")),
    });
    return { controller, calls, deps, deb };
  }

  it("asks with a normal dialog, then stops in order, opens the installer and quits", async () => {
    const { controller, calls } = await ready(0);
    expect(controller.status()).toMatchObject({ state: "ready", version: "0.3.0" });
    expect(controller.menuItems()[0].label).toBe("Instalar Sauri 0.3.0…");
    showMessageBox.mockResolvedValue({ response: 1 });
    await controller.applyFromMenu();
    const dialog = showMessageBox.mock.calls[0][0];
    expect(dialog.type).toBe("info");
    expect(dialog.message).toBe("Sauri 0.3.0 está lista para instalarse");
    expect(dialog.detail).toContain("te pedirá tu contraseña");
    expect(dialog.buttons).toEqual(["Más tarde", "Instalar"]);
    expect(calls).toEqual(["stop services", `open ${DEB("0.3.0")}`, "quit"]);
    expect(showMessageBox).toHaveBeenCalledTimes(1); // no failure dialog
  });

  it("does nothing when the person chooses «Más tarde»", async () => {
    const { controller, calls } = await ready(0);
    showMessageBox.mockResolvedValue({ response: 0 });
    await controller.applyFromMenu();
    expect(calls).toEqual([]);
    expect(controller.status().state).toBe("ready");
  });

  it("refuses while a meeting is processing and touches nothing", async () => {
    const { controller, calls } = await ready(2);
    const status = await controller.apply(); // the portal's button goes the same way
    expect(status).toMatchObject({ state: "ready", error: "processing", count: 2 });
    expect(calls).toEqual([]);
    const unknown = await (await ready(null)).controller.apply();
    expect(unknown).toMatchObject({ state: "ready", error: "status_unavailable" });
  });

  it("brings the services back and stays open when the installer cannot be opened", async () => {
    const { controller, calls, deb } = await ready(0, "no application for .deb");
    const status = await controller.apply();
    expect(status).toMatchObject({ state: "ready", error: "installer_failed", manualZip: deb });
    expect(calls).toEqual(["stop services", `open ${DEB("0.3.0")}`, "restart services"]);
  });
});
