import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { packagedRuntime, runtimeProblems, strayBytecode } from "./verify-package.mjs";

let dir;
const sha = (text) => createHash("sha256").update(text).digest("hex");

function write(root, rel, text) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

function runtime(root) {
  write(root, "bin/whisper-cli", "whisper build");
  write(root, "python/lib/module.so", "extension");
  write(root, "runtime-manifest.json", JSON.stringify({ artifacts: [{ name: "whisper.cpp", binaries: { "whisper-cli": { sha256: sha("whisper build") } } }] }));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-verify-"));
  runtime(path.join(dir, "source"));
  runtime(path.join(dir, "packaged"));
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("packaged runtime check", () => {
  it("accepts a runtime copied unchanged", () => {
    expect(runtimeProblems(path.join(dir, "packaged"), path.join(dir, "source"))).toEqual([]);
  });

  it("rejects stray bytecode outside the components, even when the staged runtime had it", () => {
    for (const root of ["source", "packaged"]) {
      write(path.join(dir, root), "python/lib/python3.11/re/__pycache__/_parser.cpython-311.pyc", "bytecode");
      write(path.join(dir, root), "python/lib/python3.11/stray.pyc", "bytecode");
      write(path.join(dir, root), "components/core/sqlalchemy/__pycache__/sql.cpython-311.pyc", "pinned bytecode");
    }
    // Paths inside the runtime use the separator of the system that packages it.
    expect(runtimeProblems(path.join(dir, "packaged"), path.join(dir, "source"))).toEqual([
      `${path.join("python", "lib", "python3.11", "re", "__pycache__", "_parser.cpython-311.pyc")} is stray Python bytecode`,
      `${path.join("python", "lib", "python3.11", "stray.pyc")} is stray Python bytecode`,
    ]);
  });

  it("names a re-signed binary and a changed library", () => {
    write(path.join(dir, "packaged"), "bin/whisper-cli", "whisper build, signed again");
    write(path.join(dir, "packaged"), "python/lib/module.so", "extension, signed again");
    expect(runtimeProblems(path.join(dir, "packaged"), path.join(dir, "source"))).toEqual([
      "bin/whisper-cli differs from its pin",
      `${path.join("bin", "whisper-cli")} differs from the staged runtime`,
      `${path.join("python", "lib", "module.so")} differs from the staged runtime`,
    ]);
  });

  it("finds Windows binaries in their artifact's own folder and reports paths with /", () => {
    for (const root of ["source", "packaged"]) {
      write(path.join(dir, root), "bin/whisper/whisper-cli.exe", "whisper build");
      write(path.join(dir, root), "bin/whisper/ggml-cpu-haswell.dll", "cpu backend");
      write(
        path.join(dir, root),
        "runtime-manifest.json",
        JSON.stringify({
          platform: "windows-x64",
          artifacts: [
            {
              name: "whisper.cpp",
              path: "bin/whisper",
              binaries: {
                "whisper-cli.exe": { sha256: sha("whisper build") },
                "ggml-cpu-haswell.dll": { sha256: sha("cpu backend") },
              },
            },
          ],
        }),
      );
    }
    expect(runtimeProblems(path.join(dir, "packaged"), path.join(dir, "source"))).toEqual([]);
    write(path.join(dir, "packaged"), "bin/whisper/ggml-cpu-haswell.dll", "cpu backend, patched");
    expect(runtimeProblems(path.join(dir, "packaged"), path.join(dir, "source"))).toEqual([
      "bin/whisper/ggml-cpu-haswell.dll differs from its pin",
      "bin/whisper/ggml-cpu-haswell.dll differs from the staged runtime",
    ]);
  });

  it("treats either separator alike when looking for stray bytecode", () => {
    expect(strayBytecode("python\\Lib\\re\\__pycache__\\x.pyc")).toBe(true);
    expect(strayBytecode("components\\core\\pkg\\__pycache__\\x.pyc")).toBe(false);
    expect(strayBytecode("components/core/pkg/__pycache__/x.pyc")).toBe(false);
  });

  it("looks for the runtime inside Sauri.app on macOS and under resources elsewhere", () => {
    expect(packagedRuntime(path.join("out", "mac-arm64", "Sauri.app"))).toBe(
      path.join("out", "mac-arm64", "Sauri.app", "Contents", "Resources", "runtime"),
    );
    expect(packagedRuntime(path.join("out", "win-unpacked"))).toBe(path.join("out", "win-unpacked", "resources", "runtime"));
  });
});
