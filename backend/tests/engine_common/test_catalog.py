"""The versioned local model catalog: schema, pinned revisions and coherence with engine-hashes.json."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import pytest
from sauri_engine_common.recommend import DEFAULT_CATALOG_PATH, CatalogError, load_catalog, parse_catalog

ROOT = Path(__file__).resolve().parents[3]
RAW: dict[str, Any] = json.loads((ROOT / "scripts/engines/model-catalog.json").read_text())
HASHES: dict[str, Any] = json.loads((ROOT / "scripts/engines/engine-hashes.json").read_text())


def test_default_catalog_path_is_the_repository_file() -> None:
    assert DEFAULT_CATALOG_PATH == ROOT / "scripts/engines/model-catalog.json"
    assert len(load_catalog().models) == len(RAW["models"])


def test_every_downloadable_entry_is_pinned_to_a_commit_with_size_and_hash() -> None:
    for model in load_catalog().models:
        assert len(model.revision) == 40 and model.revision not in {"main", "master"}
        if model.downloadable:
            assert model.size and model.size > 0 and model.sha256 and len(model.sha256) == 64


def test_senko_is_a_managed_engine_without_a_download() -> None:
    senko = load_catalog().get("senko-coreml")
    assert senko is not None and not senko.downloadable
    assert senko.managed_by == "scripts/engines/install-diar-engine.sh"
    assert senko.revision == HASHES["senko"]["commit"]


def test_the_catalog_matches_engine_hashes_for_every_default_model() -> None:
    """Property 16: name, revision and SHA-256 of the defaults equal engine-hashes.json."""
    catalog = load_catalog()
    asr, llm, vad = HASHES["asr"], HASHES["llm"], HASHES["asr"]["vad"]
    expected = {
        "whisper-large-v3-turbo-q5_0": (
            asr["model_repo"],
            asr["model_revision"],
            asr["model_file"],
            asr["model_sha256"],
        ),
        "qwen3.5-9b-q4_k_m": (llm["model_repo"], llm["model_revision"], llm["model_file"], llm["model_sha256"]),
        "silero-vad-v6.2.0": (
            "ggml-org/whisper-vad",
            vad["model_url"].split("/resolve/")[1].split("/")[0],
            vad["model_file"],
            vad["model_sha256"],
        ),
    }
    for model_id, (repo, revision, file, sha256) in expected.items():
        model = catalog.get(model_id)
        assert model is not None and model.default
        assert (model.repo, model.revision, model.file, model.sha256) == (repo, revision, file, sha256)
    assert catalog.get("whisper-large-v3-turbo-q5_0").size == asr["model_size"]  # type: ignore[union-attr]
    assert catalog.get("silero-vad-v6.2.0").size == vad["model_size"]  # type: ignore[union-attr]
    defaults = {model.id for model in catalog.models if model.default}
    assert defaults == {*expected, "senko-coreml", "diar-runtime", "diar-runtime-linux-x64", "diar-runtime-windows-x64"}


def test_parakeet_is_the_preferred_bundle_and_whisper_stays_the_process_default() -> None:
    catalog = load_catalog()
    parakeet = catalog.get("parakeet-tdt-0.6b-v3-ultra-coreml")
    whisper = catalog.get("whisper-large-v3-turbo-q5_0")
    cli = catalog.get("fluidaudio-cli")
    assert parakeet is not None and whisper is not None and cli is not None
    pins = HASHES["parakeet"]
    assert parakeet.preferred and not parakeet.default and whisper.default and not whisper.preferred
    assert parakeet.bundle and len(parakeet.files) == 20 and parakeet.size == sum(f.size for f in parakeet.files)
    assert (parakeet.repo, parakeet.revision) == (pins["model_repo"], pins["model_revision"])
    encoder = next(f for f in parakeet.files if f.path == "Encoder.mlmodelc/weights/weight.bin")
    assert encoder.sha256 == pins["model_encoder_sha256"]
    assert parakeet.file == pins["model_dir"] and parakeet.needs == "fluidaudio-cli"
    assert parakeet.min_macos == pins["minimum_macos"]
    assert parakeet.license == "CC-BY-4.0" and parakeet.attribution and "NVIDIA" in parakeet.attribution
    assert (cli.kind, cli.revision) == ("managed_engine", pins["source_commit"])
    assert cli.managed_by == "scripts/engines/install-parakeet-engine.sh"
    assert cli.license == "Apache-2.0" and not cli.downloadable


def test_the_unmeasured_4b_stays_a_proposal() -> None:
    four = load_catalog().get("qwen3.5-4b-q4_k_m")
    assert four is not None and four.status == "proposal" and not four.default


def entry_of(raw: dict[str, Any], model_id: str) -> dict[str, Any]:
    entry: dict[str, Any] = next(m for m in raw["models"] if m["id"] == model_id)
    return entry


def test_the_speaker_runtime_component_matches_the_runtime_manifest() -> None:
    """The catalog pins the archive and the unpacked tree that build-runtime.sh recorded (design D9)."""
    manifest = json.loads((ROOT / "desktop/runtime-manifest.json").read_text())
    piece = next(item for item in manifest["artifacts"] if item.get("path") == "components/diar")
    component = load_catalog().get("diar-runtime")
    assert component is not None and component.kind == "component" and component.downloadable
    assert component.component == "diar" and component.replaces == "senko-coreml"
    assert component.tree_sha256 == piece["tree_sha256"]
    assert component.file == f"diar-{component.version}-mac-arm64.tar.gz"
    assert component.release_tag == f"diar-{component.version}"
    assert component.revision == HASHES["senko"]["commit"]
    assert component.size and component.unpacked_size and component.size < component.unpacked_size


def test_each_system_gets_its_own_speaker_component() -> None:
    """Linux downloads Senko's pipeline on ONNX Runtime (no Core ML, no torch); the Mac keeps its Core ML component."""
    from sauri_engine_common.recommend import runs_on

    catalog = load_catalog()
    linux = catalog.get("diar-runtime-linux-x64")
    assert linux is not None and linux.kind == "component" and linux.downloadable
    assert linux.component == "diar" and linux.replaces is None and linux.requires == ()
    assert linux.file == f"diar-{linux.version}-linux-x64.tar.gz"
    assert linux.release_tag == f"diar-{linux.version}"
    assert linux.revision == HASHES["senko"]["commit"]
    assert linux.size and linux.unpacked_size and linux.size < linux.unpacked_size
    diar = [model for model in catalog.models if model.kind == "component" and model.component == "diar"]
    assert [m.id for m in diar if runs_on(m, "linux-x64")] == ["diar-runtime-linux-x64"]
    assert [m.id for m in diar if runs_on(m, "windows-x64")] == ["diar-runtime-windows-x64"]
    assert [m.id for m in diar if runs_on(m, "macos-arm64")] == ["diar-runtime"]


def test_windows_gets_the_onnx_speaker_component() -> None:
    """Windows downloads the same ONNX pipeline as Linux, packed for windows-x64 and published under diar-<version>."""
    catalog = load_catalog()
    windows = catalog.get("diar-runtime-windows-x64")
    linux = catalog.get("diar-runtime-linux-x64")
    assert windows is not None and linux is not None
    assert windows.kind == "component" and windows.downloadable and windows.component == "diar"
    assert windows.replaces is None and windows.requires == ()
    assert windows.file == f"diar-{windows.version}-windows-x64.tar.gz"
    assert windows.release_tag == linux.release_tag and windows.version == linux.version
    assert windows.revision == HASHES["senko"]["commit"]
    assert windows.size and windows.unpacked_size and windows.size < windows.unpacked_size


def _linux_diar(raw: dict[str, Any]) -> dict[str, Any]:
    return next(m for m in raw["models"] if m["id"] == "diar-runtime-linux-x64")


@pytest.mark.parametrize(
    "change",
    [
        lambda r: _linux_diar(r).update(platforms=["macos-arm64"]),  # both would apply on a Mac
        lambda r: _linux_diar(r).update(platforms=["linux-x64", "macos-arm64"]),
        lambda r: _linux_diar(r).pop("platforms"),  # an entry for every system collides with the Mac one
    ],
)
def test_two_entries_of_one_component_must_name_disjoint_platforms(change: Any) -> None:
    with pytest.raises(CatalogError, match="duplicate_component"):
        parse_catalog(mutated(change))


def mutated(change: Any) -> dict[str, Any]:
    raw = copy.deepcopy(RAW)
    change(raw)
    return raw


@pytest.mark.parametrize(
    "change",
    [
        lambda r: r.update(catalog_version=2),
        lambda r: r["models"][0].update(revision="main"),
        lambda r: r["models"][0].update(sha256="ABC"),
        lambda r: r["models"][0].update(size=0),
        lambda r: r["models"][0].update(file="../evil.bin"),
        lambda r: r["models"][0].update(file="a/b.bin"),
        lambda r: r["models"][0].update(repo="evil"),
        lambda r: r["models"][0].update(process="chat"),
        lambda r: r["models"][0].update(status="maybe"),
        lambda r: r["models"][0].update(requires=["tpu"]),
        lambda r: r["models"][0].update(platforms=["windows-arm64"]),
        lambda r: r["models"][0].update(platforms="macos-arm64"),
        lambda r: r["models"][0].update(min_vram_gib=0),
        lambda r: r["models"][0].update(min_vram_gib="8"),
        lambda r: r["models"][1].update(id=r["models"][0]["id"]),
        lambda r: r["models"][1].update(file=r["models"][0]["file"]),
        lambda r: entry_of(r, "senko-coreml").update(sha256="0" * 64, file="x.bin", size=1),
        lambda r: r["models"][1].update(default=True),
        lambda r: r.update(models=[]),
        # The speaker runtime component: only the fixed GitHub Releases template, a pinned tree and a managed engine.
        lambda r: entry_of(r, "diar-runtime").update(url_template="https://evil.example/{releases_repo}/{tag}/{file}"),
        lambda r: entry_of(r, "diar-runtime").pop("tree_sha256"),
        lambda r: entry_of(r, "diar-runtime").update(unpacked_size=0),
        lambda r: entry_of(r, "diar-runtime").update(version="latest"),
        lambda r: entry_of(r, "diar-runtime").update(release_tag="../x"),
        lambda r: entry_of(r, "diar-runtime").update(replaces="whisper-large-v3-turbo-q5_0"),
        lambda r: entry_of(r, "diar-runtime").update(component="../diar"),
    ],
)
def test_a_malformed_catalog_is_rejected(change: Any) -> None:
    with pytest.raises(CatalogError):
        parse_catalog(mutated(change))


def test_an_unreadable_file_is_a_catalog_error(tmp_path: Path) -> None:
    (tmp_path / "bad.json").write_text("{")
    with pytest.raises(CatalogError):
        load_catalog(tmp_path / "bad.json")
    with pytest.raises(CatalogError):
        load_catalog(tmp_path / "missing.json")


def test_bundle_paths_are_read_as_posix_on_windows_too(monkeypatch: pytest.MonkeyPatch) -> None:
    """Windows' os.path.normpath turns "/" into "\\": a bundle path must not be judged by it."""
    import ntpath
    import os

    from sauri_engine_common import model_bundle

    monkeypatch.setattr(os, "path", ntpath)
    assert model_bundle.safe_relative("Encoder.mlmodelc/weights/weight.bin")
    assert not model_bundle.safe_relative("a/../b")
    assert not model_bundle.safe_relative("a\\b")
