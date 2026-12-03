"""Local model catalog and the pure hardware-based recommendation.

``recommend(hardware, catalog)`` has no I/O and no clock: the same inputs always give the same answer.

Decision table (a candidate is *eligible* when the memory meets ``min_ram_gib`` (``meets_memory``) and every item of its
``requires`` is satisfied by the hardware; ``metal`` means Apple silicon on macOS). Per process the
eligible candidate with the highest ``rank`` wins; ``auxiliary`` entries are never recommended.

=============  ==========================================  =====================================
process        rule                                        otherwise
=============  ==========================================  =====================================
transcription  Parakeet ultra (rank 3) if Metal, macOS 14+ turbo q5_0 (rank 2) if Metal and RAM
               and RAM >= 8                                >= 8; small q5_1 (rank 1) if RAM >= 4,
                                                           warning ``no_metal_slow`` without Metal
summary        9B (rank 2) if RAM >= 16;                   no local model below 8 GiB
               4B (rank 1) if RAM >= 8
diarization    Senko if Metal                              no local model
=============  ==========================================  =====================================

Examples (Apple silicon, Metal available):

* 8 GiB: transcription -> Parakeet ultra (fits); summary -> 4B (``reduced``; warnings
  ``unmeasured_proposal``, ``lower_quality_expected``, ``suggest_external_provider``);
  diarization -> Senko. Below 16 GiB every process also carries ``low_memory_slow`` (Sauri works, but
  processing is slower and can slow the Mac down).
* 16 GiB: transcription -> Parakeet ultra; summary -> 9B (fits); diarization -> Senko.
* 24 GiB: same as 16 GiB (the catalog has nothing larger than the 9B).

Without Metal (for example an Intel Mac) transcription falls back to small q5_1 with the warning
``no_metal_slow`` and diarization has no local model. A ``preferred`` model that the hardware cannot run
(Parakeet on macOS 13) never makes the answer ``reduced``: it is the faster choice, not the better one.

Every result carries ``reason_key`` plus ``reason_params`` (a copy key and its parameters, never a
sentence) and ``status``, the catalog mark ``measured`` (the team measured it) or ``proposal``.
Because eligibility only grows with memory, the recommended rank never drops when memory grows
(Property 9), and a model whose ``min_ram_gib`` exceeds the detected memory is never recommended.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final, Literal, cast

from sauri_engine_common.memory import is_low_memory, meets_memory
from sauri_engine_common.model_bundle import MAX_BUNDLE_FILES, BundleFile, bundle_digest, bundle_size, safe_relative

Process = Literal["transcription", "summary", "diarization"]
Kind = Literal["model", "auxiliary", "managed_engine", "component", "accelerator"]
Status = Literal["measured", "proposal"]

PROCESSES: Final[tuple[Process, ...]] = ("transcription", "summary", "diarization")
KINDS: Final = frozenset({"model", "auxiliary", "managed_engine", "component", "accelerator"})
# Both come as a release archive unpacked into components/<component>. An ``accelerator`` (the CUDA backend) is no
# process's choice: the programs of every process load it, and a first run adds it when the card can use it.
RELEASED_KINDS: Final = frozenset({"component", "accelerator"})
STATUSES: Final = frozenset({"measured", "proposal"})
# ``metal``: Apple silicon on macOS. ``gpu``: the engines run on a graphics card (Metal, CUDA or Vulkan).
CAPABILITIES: Final = frozenset({"metal", "gpu", "cuda", "vulkan"})
PLATFORMS: Final = frozenset({"macos-arm64", "windows-x64", "linux-x64"})
GPU_LEVELS: Final = frozenset({"cuda", "vulkan"})
CATALOG_VERSION: Final = 1
DEFAULT_CATALOG_PATH: Final = Path(__file__).resolve().parents[3] / "scripts" / "engines" / "model-catalog.json"

_ID = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
_SHA256 = re.compile(r"[0-9a-f]{64}")
_REVISION = re.compile(r"[0-9a-f]{40}")
_REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*")
_FILE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
_VERSION = re.compile(r"\d{1,4}\.\d{1,4}\.\d{1,6}")
_TAG = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
# A downloadable component comes only from the Releases of the one configured repository (design D9, D13).
RELEASE_URL_TEMPLATE: Final = "https://github.com/{releases_repo}/releases/download/{tag}/{file}"


class CatalogError(ValueError):
    """The catalog file is malformed; the message names the field, never a value."""


def platform_id(system: str, arch: str) -> str:
    """``macos-arm64``, ``windows-x64``, ``linux-x64`` (an Intel Mac is ``macos-x64``); "" for anything else."""
    arch = "arm64" if arch.lower() in ("arm64", "aarch64") else "x64" if arch.lower() in ("amd64", "x86_64") else ""
    family = {"Darwin": "macos", "Windows": "windows", "Linux": "linux"}.get(system)
    return f"{family}-{arch}" if family and arch else ""


@dataclass(frozen=True)
class HardwareProfile:
    arch: str
    memory_gib: float
    cores: int
    metal: bool
    disk_free_bytes: int = 0
    system: str = ""
    macos_major: int = 0  # 0 when unknown or not macOS
    # Windows and Linux (``sauri_engine_common.accel``): "cuda", "vulkan" or "cpu", and the card's memory.
    accel: str = ""
    vram_gib: float = 0.0
    # NVML found an NVIDIA card and driver able to run the CUDA build, whether or not its component is installed.
    cuda_capable: bool = False

    def has(self, capability: str) -> bool:
        if capability == "metal":
            return self.metal
        if capability == "gpu":
            return self.metal or self.accel in GPU_LEVELS
        return capability in GPU_LEVELS and self.accel == capability

    @property
    def platform(self) -> str:
        return platform_id(self.system, self.arch)


@dataclass(frozen=True)
class CatalogModel:
    id: str
    process: Process
    kind: Kind
    engine: str
    repo: str
    revision: str
    file: str | None
    size: int | None
    sha256: str | None
    min_ram_gib: int
    requires: tuple[str, ...]
    rank: int
    status: Status
    default: bool
    managed_by: str | None = None
    # Several files in a directory (``file`` names the directory; ``size`` and ``sha256`` describe the listing).
    files: tuple[BundleFile, ...] = ()
    # ``local:default`` resolves to this model when it is installed and healthy, else to the ``default`` model
    # (a Mac that cannot run it). It is resolved once per request: no output is ever transcribed again.
    preferred: bool = False
    # Id of the managed engine this model cannot run without.
    needs: str | None = None
    min_macos: int | None = None
    license: str | None = None
    attribution: str | None = None
    # ``component`` only: a runtime folder (``component`` names it) shipped as a release archive (``file``).
    component: str | None = None
    version: str | None = None
    release_tag: str | None = None
    tree_sha256: str | None = None
    unpacked_size: int | None = None
    # Id of the managed engine this component stands in for inside the desktop app.
    replaces: str | None = None
    # Where it runs (empty: everywhere) and, on a card with its own memory, how much of it it needs.
    platforms: tuple[str, ...] = ()
    min_vram_gib: float | None = None

    @property
    def bundle(self) -> bool:
        return bool(self.files)

    @property
    def released(self) -> bool:
        """A release archive (component or accelerator) installed into ``components/<component>``."""
        return self.kind in RELEASED_KINDS

    @property
    def downloadable(self) -> bool:
        return self.kind != "managed_engine"


@dataclass(frozen=True)
class Catalog:
    version: int
    models: tuple[CatalogModel, ...]

    def get(self, model_id: str) -> CatalogModel | None:
        return next((model for model in self.models if model.id == model_id), None)


@dataclass(frozen=True)
class Recommendation:
    process: Process
    model_id: str | None
    status: Status | None
    reason_key: str
    reason_params: Mapping[str, Any] = field(default_factory=dict)
    warnings: tuple[str, ...] = ()

    def as_dict(self) -> dict[str, Any]:
        return {
            "process": self.process,
            "model_id": self.model_id,
            "status": self.status,
            "reason_key": self.reason_key,
            "reason_params": dict(self.reason_params),
            "warnings": list(self.warnings),
        }


def _require(condition: bool, field_name: str) -> None:
    if not condition:
        raise CatalogError(f"invalid_catalog_{field_name}")


def _parse_bundle(raw: Any) -> tuple[BundleFile, ...]:
    if raw is None:
        return ()
    _require(isinstance(raw, list) and 0 < len(raw) <= MAX_BUNDLE_FILES, "files")
    files: list[BundleFile] = []
    for item in raw:
        _require(isinstance(item, dict), "files")
        path, size, sha256 = item.get("path"), item.get("size"), item.get("sha256")
        _require(isinstance(path, str) and safe_relative(path), "files")
        _require(type(size) is int and size > 0, "files")
        _require(isinstance(sha256, str) and _SHA256.fullmatch(sha256) is not None, "files")
        files.append(BundleFile(path, size, sha256))
    _require(len({f.path for f in files}) == len(files), "files")
    return tuple(files)


def _parse_model(raw: Any) -> CatalogModel:
    _require(isinstance(raw, dict), "entry")
    entry: dict[str, Any] = raw
    model_id: Any = entry.get("id")
    process: Any = entry.get("process")
    kind: Any = entry.get("kind")
    _require(isinstance(model_id, str) and _ID.fullmatch(model_id) is not None, "id")
    _require(process in PROCESSES, "process")
    _require(kind in KINDS, "kind")
    _require(isinstance(entry.get("engine"), str) and entry["engine"] != "", "engine")
    _require(isinstance(entry.get("repo"), str) and _REPO.fullmatch(entry["repo"]) is not None, "repo")
    _require(isinstance(entry.get("revision"), str) and _REVISION.fullmatch(entry["revision"]) is not None, "revision")
    min_ram: Any = entry.get("min_ram_gib")
    rank: Any = entry.get("rank")
    _require(type(min_ram) is int and min_ram >= 0, "min_ram_gib")
    _require(type(rank) is int and rank >= 0, "rank")
    requires: Any = entry.get("requires")
    _require(isinstance(requires, list) and set(requires) <= CAPABILITIES, "requires")
    _require(entry.get("status") in STATUSES, "status")
    _require(type(entry.get("default")) is bool, "default")
    file, size, sha256, managed_by = entry.get("file"), entry.get("size"), entry.get("sha256"), entry.get("managed_by")
    bundle = _parse_bundle(entry.get("files"))
    component = _parse_component(entry) if kind in RELEASED_KINDS else {}
    if kind == "managed_engine":
        _require(isinstance(managed_by, str) and managed_by != "", "managed_by")
        _require(file is None and size is None and sha256 is None and not bundle, "managed_files")
    else:
        _require(isinstance(file, str) and _FILE.fullmatch(file) is not None and ".." not in file, "file")
        _require(type(size) is int and size > 0, "size")
        _require(isinstance(sha256, str) and _SHA256.fullmatch(sha256) is not None, "sha256")
        if bundle:
            _require(kind == "model" and size == bundle_size(bundle) and sha256 == bundle_digest(bundle), "bundle")
    preferred, needs, min_macos = entry.get("preferred", False), entry.get("needs"), entry.get("min_macos")
    _require(type(preferred) is bool and (not preferred or kind == "model"), "preferred")
    _require(needs is None or (isinstance(needs, str) and _ID.fullmatch(needs) is not None), "needs")
    _require(min_macos is None or (type(min_macos) is int and min_macos > 0), "min_macos")
    platforms, min_vram = entry.get("platforms", []), entry.get("min_vram_gib")
    _require(isinstance(platforms, list) and set(platforms) <= PLATFORMS, "platforms")
    _require(min_vram is None or (type(min_vram) in (int, float) and min_vram > 0), "min_vram_gib")
    if kind == "accelerator":
        # It serves a card it names (``requires``) on the systems it was built for, and is never a default choice.
        _require(requires != [] and set(requires) <= GPU_LEVELS and platforms != [] and entry["default"] is False
                 and component.get("replaces") is None, "accelerator")
    licence, attribution = entry.get("license"), entry.get("attribution")
    _require(licence is None or (isinstance(licence, str) and 0 < len(licence) <= 64), "license")
    _require(attribution is None or (isinstance(attribution, str) and 0 < len(attribution) <= 1024), "attribution")
    return CatalogModel(
        id=cast(str, model_id),
        process=cast(Process, process),
        kind=cast(Kind, kind),
        engine=entry["engine"],
        repo=entry["repo"],
        revision=entry["revision"],
        file=file,
        size=size,
        sha256=sha256,
        min_ram_gib=cast(int, min_ram),
        requires=tuple(cast(list[str], requires)),
        rank=cast(int, rank),
        status=entry["status"],
        default=entry["default"],
        managed_by=managed_by,
        files=bundle,
        preferred=preferred,
        needs=needs,
        min_macos=min_macos,
        license=licence,
        attribution=attribution,
        platforms=tuple(cast(list[str], platforms)),
        min_vram_gib=None if min_vram is None else float(min_vram),
        **component,
    )


def _parse_component(entry: dict[str, Any]) -> dict[str, Any]:
    """The release fields of a ``component`` entry; its archive URL can only be the fixed Releases template."""
    name, version, tag = entry.get("component"), entry.get("version"), entry.get("release_tag")
    tree, unpacked, replaces = entry.get("tree_sha256"), entry.get("unpacked_size"), entry.get("replaces")
    _require(isinstance(name, str) and _ID.fullmatch(name) is not None, "component")
    _require(isinstance(version, str) and _VERSION.fullmatch(version) is not None, "version")
    _require(isinstance(tag, str) and _TAG.fullmatch(tag) is not None, "release_tag")
    _require(entry.get("url_template") == RELEASE_URL_TEMPLATE, "url_template")
    _require(isinstance(tree, str) and _SHA256.fullmatch(tree) is not None, "tree_sha256")
    _require(type(unpacked) is int and unpacked > 0, "unpacked_size")
    _require(replaces is None or (isinstance(replaces, str) and _ID.fullmatch(replaces) is not None), "replaces")
    _require(entry.get("files") is None, "component_files")
    return {"component": name, "version": version, "release_tag": tag, "tree_sha256": tree,
            "unpacked_size": unpacked, "replaces": replaces}  # fmt: skip


def parse_catalog(raw: Any) -> Catalog:
    _require(isinstance(raw, dict) and raw.get("catalog_version") == CATALOG_VERSION, "version")
    entries = raw.get("models")
    _require(isinstance(entries, list) and entries != [], "models")
    models = tuple(_parse_model(entry) for entry in entries)
    _require(len({model.id for model in models}) == len(models), "duplicate_id")
    files = [(model.process, model.file) for model in models if model.file]
    _require(len({file for _, file in files}) == len(files), "duplicate_file")
    for process in PROCESSES:
        defaults = [model for model in models if model.process == process and model.kind == "model" and model.default]
        _require(len(defaults) <= 1, "default")
        preferred = [model for model in models if model.process == process and model.preferred]
        _require(len(preferred) <= 1, "preferred")
    ids = {model.id: model for model in models}
    for model in models:
        if model.needs is not None:
            dependency = ids.get(model.needs)
            _require(dependency is not None and dependency.kind == "managed_engine", "needs")
        if model.replaces is not None:
            replaced = ids.get(model.replaces)
            _require(replaced is not None and replaced.kind == "managed_engine", "replaces")
    # One entry per component on each system: a component (installed as components/<name>) may have one entry per
    # platform, each naming its own platforms, never two that could both apply to the same machine.
    by_component: dict[str, list[CatalogModel]] = {}
    for model in models:
        if model.component:
            by_component.setdefault(model.component, []).append(model)
    for variants in by_component.values():
        if len(variants) > 1:
            platforms = [platform for model in variants for platform in model.platforms]
            _require(all(model.platforms for model in variants) and len(set(platforms)) == len(platforms),
                     "duplicate_component")
    return Catalog(version=CATALOG_VERSION, models=models)


def load_catalog(path: Path = DEFAULT_CATALOG_PATH) -> Catalog:
    try:
        return parse_catalog(json.loads(path.read_text(encoding="utf-8")))
    except (OSError, UnicodeError, json.JSONDecodeError):
        raise CatalogError("catalog_unreadable") from None


def runs_on(model: CatalogModel, hardware: HardwareProfile | str) -> bool:
    """A model built for another system is not a candidate at all (not a better option the hardware lacks)."""
    target = hardware if isinstance(hardware, str) else hardware.platform
    # Same system is enough: on another processor (an Intel Mac) ``requires`` still says why it cannot run.
    family = target.split("-")[0]
    return not model.platforms or any(entry.split("-")[0] == family for entry in model.platforms)


def _blocker(model: CatalogModel, hardware: HardwareProfile) -> str | None:
    if not meets_memory(hardware.memory_gib, model.min_ram_gib, hardware.system):
        return "memory"
    missing = [capability for capability in model.requires if not hardware.has(capability)]
    if missing:
        return "metal" if hardware.system == "Darwin" or "metal" in missing else "gpu"
    if model.min_macos is not None and hardware.macos_major < model.min_macos:
        return "macos"
    # A Mac shares one memory between processor and graphics (``min_ram_gib`` covers it); a PC card has its own.
    if model.min_vram_gib is not None and hardware.system != "Darwin":
        if hardware.accel not in GPU_LEVELS:
            return "gpu"
        if hardware.vram_gib < model.min_vram_gib:
            return "vram"
    return None


def _memory_warning(hardware: HardwareProfile) -> tuple[str, ...]:
    """``low_memory_slow`` on a Mac below 16 GiB: it works, but processing is slower and can slow the Mac down."""
    return ("low_memory_slow",) if is_low_memory(hardware.memory_gib, hardware.system) else ()


def _recommend_process(process: Process, hardware: HardwareProfile, models: Iterable[CatalogModel]) -> Recommendation:
    models = list(models)
    dependencies = {model.needs for model in models if model.needs}
    present = {model.id for model in models}
    # A component stands in for its managed engine only where that engine is not offered (the desktop app).
    standing_in = {model.id for model in models if model.replaces is not None and model.replaces in present}
    candidates = sorted(
        (
            model for model in models
            if model.process == process and model.kind not in ("auxiliary", "accelerator")
            and model.id not in dependencies
            and model.id not in standing_in and runs_on(model, hardware)
        ),
        key=lambda model: (-model.rank, model.id),
    )
    params: dict[str, Any] = {"memory_gib": hardware.memory_gib}
    eligible = [model for model in candidates if _blocker(model, hardware) is None]
    if not eligible:
        if not candidates:
            return Recommendation(process, None, None, "no_local_model", params)
        blockers = {_blocker(model, hardware) for model in candidates}
        params["needs"] = next(iter(blockers)) if len(blockers) == 1 else "memory"
        params["min_ram_gib"] = min(model.min_ram_gib for model in candidates)
        advice = ("suggest_external_provider",) if process == "summary" else ()
        return Recommendation(process, None, None, "no_local_model", params, advice + _memory_warning(hardware))
    chosen = eligible[0]
    params["min_ram_gib"] = chosen.min_ram_gib
    warnings: list[str] = []
    if chosen.status == "proposal":
        warnings.append("unmeasured_proposal")
    # A preferred model the hardware cannot run is the faster choice, not the better one: it never "reduces" the answer.
    top = next(model for model in candidates if not (model.preferred and _blocker(model, hardware) is not None))
    if chosen is top:
        reason = "fits"
    else:
        reason = "reduced"
        params["better_id"] = top.id
        params["limited_by"] = _blocker(top, hardware)
        warnings.append("lower_quality_expected")
        if process == "summary":
            warnings.append("suggest_external_provider")
    if process == "transcription" and not hardware.has("gpu"):
        warnings.append("no_metal_slow" if hardware.system == "Darwin" else "no_gpu_slow")
    warnings.extend(_memory_warning(hardware))
    return Recommendation(process, chosen.id, chosen.status, reason, params, tuple(warnings))


def recommend(hardware: HardwareProfile, catalog: Catalog) -> dict[Process, Recommendation]:
    """Pure recommendation for every process; see the module docstring for the decision table."""
    return {process: _recommend_process(process, hardware, catalog.models) for process in PROCESSES}


def _accelerates(model: CatalogModel, hardware: HardwareProfile) -> bool:
    return all(hardware.has(need) or (need == "cuda" and hardware.cuda_capable) for need in model.requires)


def accelerators(hardware: HardwareProfile, catalog: Catalog) -> tuple[CatalogModel, ...]:
    """The accelerators this machine can use: built for its platform, for a card it has (CUDA: ``cuda_capable``)."""
    return tuple(
        model for model in catalog.models
        if model.kind == "accelerator" and hardware.platform in model.platforms and _accelerates(model, hardware)
    )


def setup_plan(
    recommendations: Mapping[Process, Recommendation], catalog: Catalog, hardware: HardwareProfile | None = None,
) -> tuple[str, ...]:
    """What a first run downloads so that every recommended local model can run, in a fixed order.

    Per process (in ``PROCESSES`` order) with a recommended model: the model itself, then the default
    ``auxiliary`` files of its own engine (``companions``: the voice detector serves whisper.cpp, not Parakeet).
    No other model is added: one model runs per process, so a recommended Parakeet does not bring Whisper along.
    Only downloadable entries are listed: a managed engine a model ``needs`` comes with its runtime and is never
    downloaded. With ``hardware``, the accelerators it can use come last (``accelerators``). Pure, like
    ``recommend``: the same inputs always give the same tuple.
    """
    plan: list[str] = []
    for process in PROCESSES:
        recommendation = recommendations.get(process)
        chosen = catalog.get(recommendation.model_id) if recommendation and recommendation.model_id else None
        if chosen is None:
            continue
        entries = [chosen, *companions(chosen, catalog)]
        plan += [m.id for m in entries if m.downloadable and m.id not in plan]
    if hardware is not None:
        plan += [model.id for model in accelerators(hardware, catalog) if model.id not in plan]
    return tuple(plan)


def companions(model: CatalogModel, catalog: Catalog) -> tuple[CatalogModel, ...]:
    """The default ``auxiliary`` files ``model`` runs with: those of its process and of its own engine."""
    if model.kind != "model":
        return ()
    return tuple(
        entry for entry in catalog.models
        if entry.kind == "auxiliary" and entry.default and entry.process == model.process
        and entry.engine == model.engine
    )
