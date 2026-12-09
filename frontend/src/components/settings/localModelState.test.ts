import type { LocalHardware, LocalModel, LocalRecommendation } from "@sauri/shared-types";
import { describe, expect, it } from "vitest";
import { t } from "../../i18n";
import { fitsHardware, reasonText, splitEntries } from "./localModelState";

const mac: LocalHardware = { arch: "arm64", system: "Darwin", memory_gib: 16, cores: 8, metal: true, macos_major: 26, disk_free_bytes: 1e12 };
const pc = (accel: string, vram_gib: number): LocalHardware => ({
  arch: "AMD64", system: "Windows", memory_gib: 32, cores: 8, metal: false, disk_free_bytes: 1e12, accel, vram_gib,
});
const model = (extra: Partial<LocalModel>): LocalModel => ({ id: "m", min_ram_gib: 8, requires: [], ...extra }) as LocalModel;

describe("fitsHardware on Windows and Linux", () => {
  it("a model that needs a graphics card fits Metal, CUDA and Vulkan but not a processor alone", () => {
    const turbo = model({ requires: ["gpu"], min_vram_gib: 2 });
    expect(fitsHardware(turbo, mac)).toBe(true);
    expect(fitsHardware(turbo, pc("cuda", 12))).toBe(true);
    expect(fitsHardware(turbo, pc("vulkan", 4))).toBe(true);
    expect(fitsHardware(turbo, pc("cpu", 0))).toBe(false);
  });

  it("the card's own memory counts on a PC, never on a Mac", () => {
    const big = model({ min_ram_gib: 16, min_vram_gib: 8 });
    expect(fitsHardware(big, mac)).toBe(true);
    expect(fitsHardware(big, pc("cuda", 8))).toBe(true);
    expect(fitsHardware(big, pc("vulkan", 6))).toBe(false);
  });
});

describe("reasonText names the graphics card limits", () => {
  const reduced = (limited_by: string): LocalRecommendation =>
    ({ process: "summary", model_id: "small", status: "measured", reason_key: "reduced",
       reason_params: { memory_gib: 32, better_id: "big", limited_by }, warnings: [] }) as LocalRecommendation;

  it.each(["gpu", "vram", "metal"] as const)("%s", (limit) => {
    expect(reasonText(reduced(limit), pc("cpu", 0))).toContain(t(`engines:local.limits.${limit}`));
  });
});

describe("splitEntries", () => {
  it("never offers the CUDA backend as a choice of the process it is listed under", () => {
    const base = { process: "transcription", engine: "ggml-cuda" } as LocalModel;
    const whisper = { ...base, id: "whisper", kind: "model" } as LocalModel;
    const cuda = { ...base, id: "gpu-cuda-windows-x64", kind: "accelerator" } as LocalModel;
    const { options, supporting, engines } = splitEntries([whisper, cuda], "transcription");
    expect(options.map((model) => model.id)).toEqual(["whisper"]);
    expect([...supporting, ...engines]).toEqual([]);
  });
});
