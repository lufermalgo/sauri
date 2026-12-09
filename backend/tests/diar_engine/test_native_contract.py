"""Synthetic HTTP contract tests for the host-native diarization engine."""

from __future__ import annotations

import hashlib
import hmac
import importlib.util
import shutil
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from tests.external_diar_support import pin_macos_speaker_engine

MODULE_PATH = Path(__file__).resolve().parents[2] / "diar-engine" / "native_main.py"
MODULE_SPEC = importlib.util.spec_from_file_location("native_diar_engine", MODULE_PATH)
assert MODULE_SPEC is not None and MODULE_SPEC.loader is not None
native = importlib.util.module_from_spec(MODULE_SPEC)
sys.modules[MODULE_SPEC.name] = native
MODULE_SPEC.loader.exec_module(native)


def _local_recording(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, audio_ref: str, content: bytes) -> Path:
    """Place a synthetic recording in a recordings folder, which the engine reads in place."""
    folder = tmp_path / "recordings-folder"
    path = folder / audio_ref
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    monkeypatch.setenv("SAURI_RECORDINGS_DIR", str(folder))
    return path


def _minimal_wav_bytes() -> bytes:
    """Build a tiny valid 16 kHz mono 16-bit PCM WAV (silence) that ffmpeg can read."""
    import struct

    sample_rate = 16000
    num_samples = 160
    byte_rate = sample_rate * 2  # 1 channel, 16-bit
    data = b"\x00\x00" * num_samples
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + len(data),
        b"WAVE",
        b"fmt ",
        16,
        1,  # PCM
        1,  # channels
        sample_rate,
        byte_rate,
        2,  # block align
        16,  # bits per sample
        b"data",
        len(data),
    )
    return header + data


def capability(audio_ref: str, secret: bytes, expires_at: int) -> str:
    message = f"{audio_ref}\n{expires_at}".encode()
    signature = hmac.new(secret, message, hashlib.sha256).hexdigest()
    return f"{expires_at}.{signature}"


def fake_result() -> dict[str, Any]:
    return {
        "raw_segments": [{"start": 0.5, "end": 2.25, "speaker": "SPEAKER_00"}],
        "merged_segments": [],
    }


@pytest.mark.asyncio
async def test_diarize_preserves_contract_and_cleans_temp_file(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    pin_macos_speaker_engine(monkeypatch, native)
    seen_paths: list[str] = []

    def run_pipeline(path: str) -> dict[str, Any]:
        seen_paths.append(path)
        return fake_result()

    token_path = tmp_path / "engine_token"
    token_path.write_text("synthetic-token", encoding="utf-8")
    capability_key_path = tmp_path / "recording_capability_key"
    secret = b"synthetic-capability-secret"
    capability_key_path.write_bytes(secret)
    monkeypatch.setattr(native, "ENGINE_TOKEN_PATH", token_path)
    monkeypatch.setattr(native, "RECORDING_CAPABILITY_KEY_PATH", capability_key_path)
    monkeypatch.setattr(native, "MINIO_AUDIO_PREFIX", "synthetic/")
    source = _local_recording(monkeypatch, tmp_path, "synthetic/recording.wav", _minimal_wav_bytes())
    monkeypatch.setattr(native, "diarization_pipeline", SimpleNamespace(
        diarize=lambda *, wav_path, accurate, generate_colors: run_pipeline(wav_path)
    ))
    monkeypatch.setattr(shutil, "which", lambda _name: "/usr/bin/ffmpeg")

    def fake_ffmpeg(command: list[str], **_options: Any) -> None:
        Path(command[-1]).write_bytes(_minimal_wav_bytes())

    monkeypatch.setattr(subprocess, "run", fake_ffmpeg)

    transport = httpx.ASGITransport(app=native.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post(
            "/diarize",
            json={"audio_ref": "synthetic/recording.wav"},
            headers={
                "Authorization": "Bearer synthetic-token",
                "X-Sauri-Recording-Capability": capability(
                    "synthetic/recording.wav", secret, int(time.time()) + 60
                ),
            },
        )

    assert response.status_code == 200
    data = response.json()
    assert data["segments"] == [{"speaker": "SPEAKER_00", "start_ms": 500, "end_ms": 2250}]
    assert data["speaker_count"] == 1
    assert data["contract_version"] == 2
    assert data["engine"] == {"name": "senko", "model": "senko-coreml", "device": "coreml"}
    assert data["diagnostics"]["audio_ms"] == 10
    assert seen_paths and not Path(seen_paths[0]).exists()
    assert source.read_bytes() == _minimal_wav_bytes()  # the recording itself is never deleted


@pytest.mark.asyncio
async def test_diarize_converts_webm_to_wav_before_senko(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A downloaded .webm must reach Senko as a 16 kHz mono WAV file."""
    pin_macos_speaker_engine(monkeypatch, native)
    seen_paths: list[str] = []

    def run_pipeline(path: str) -> dict[str, Any]:
        seen_paths.append(path)
        assert Path(path).suffix == ".wav", f"expected WAV input, got {path!r}"
        return fake_result()

    token_path = tmp_path / "engine_token"
    token_path.write_text("synthetic-token", encoding="utf-8")
    secret = b"synthetic-capability-secret"
    key_path = tmp_path / "recording_capability_key"
    key_path.write_bytes(secret)
    monkeypatch.setattr(native, "ENGINE_TOKEN_PATH", token_path)
    monkeypatch.setattr(native, "RECORDING_CAPABILITY_KEY_PATH", key_path)
    monkeypatch.setattr(native, "MINIO_AUDIO_PREFIX", "synthetic/")
    _local_recording(monkeypatch, tmp_path, "synthetic/recording.webm", b"synthetic-webm-container")
    monkeypatch.setattr(native, "diarization_pipeline", SimpleNamespace(
        diarize=lambda *, wav_path, accurate, generate_colors: run_pipeline(wav_path)
    ))
    monkeypatch.setattr(shutil, "which", lambda _name: "/usr/bin/ffmpeg")
    ffmpeg_calls: list[list[str]] = []

    def fake_ffmpeg(command: list[str], **options: Any) -> None:
        ffmpeg_calls.append(command)
        assert options == {
            "check": True,
            "capture_output": True,
            "timeout": 300,
        }
        Path(command[-1]).write_bytes(_minimal_wav_bytes())

    monkeypatch.setattr(subprocess, "run", fake_ffmpeg)

    transport = httpx.ASGITransport(app=native.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post(
            "/diarize",
            json={"audio_ref": "synthetic/recording.webm"},
            headers={
                "Authorization": "Bearer synthetic-token",
                "X-Sauri-Recording-Capability": capability(
                    "synthetic/recording.webm", secret, int(time.time()) + 60
                ),
            },
        )

    assert response.status_code == 200
    data = response.json()
    assert data["segments"] == [{"speaker": "SPEAKER_00", "start_ms": 500, "end_ms": 2250}]
    assert data["speaker_count"] == 1
    assert data["contract_version"] == 2
    assert data["engine"] == {"name": "senko", "model": "senko-coreml", "device": "coreml"}
    assert data["diagnostics"]["audio_ms"] == 10
    assert len(ffmpeg_calls) == 1
    command = ffmpeg_calls[0]
    assert command[:6] == ["ffmpeg", "-nostdin", "-v", "error", "-y", "-i"]
    assert command[6].endswith(".webm")
    assert command[7:-1] == ["-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le"]
    assert command[-1].endswith(".wav")
    assert len(seen_paths) == 1
    assert seen_paths[0].endswith(".wav"), f"Senko received non-WAV: {seen_paths[0]!r}"
    assert not Path(seen_paths[0]).exists(), "converted temp WAV must be cleaned up"


@pytest.mark.asyncio
async def test_diarize_requires_engine_bearer_token(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    token_path = tmp_path / "engine_token"
    token_path.write_text("synthetic-token", encoding="utf-8")
    monkeypatch.setattr(native, "ENGINE_TOKEN_PATH", token_path)
    transport = httpx.ASGITransport(app=native.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        missing = await client.post("/diarize", json={"audio_ref": "recordings/a.wav"})
        invalid = await client.post(
            "/diarize",
            json={"audio_ref": "recordings/a.wav"},
            headers={"Authorization": "Bearer wrong-token"},
        )
    assert missing.status_code == 401
    assert invalid.status_code == 401


@pytest.mark.parametrize(
    "audio_ref",
    ["other/private.wav", "recordings/../private.wav", "recordings//private.wav", "recordings\\\\private.wav"],
)
@pytest.mark.asyncio
async def test_diarize_rejects_audio_refs_outside_configured_prefix(
    audio_ref: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    token_path = tmp_path / "engine_token"
    token_path.write_text("synthetic-token", encoding="utf-8")
    monkeypatch.setattr(native, "ENGINE_TOKEN_PATH", token_path)
    monkeypatch.setattr(native, "MINIO_AUDIO_PREFIX", "recordings/")
    transport = httpx.ASGITransport(app=native.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post(
            "/diarize",
            json={"audio_ref": audio_ref},
            headers={"Authorization": "Bearer synthetic-token"},
        )
    assert response.status_code == 400


@pytest.mark.asyncio
@pytest.mark.parametrize("expiry_delta", [-1, 360])
async def test_diarize_denies_expired_or_overlong_capability_before_io(
    expiry_delta: int, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    secret = b"synthetic-capability-secret"
    key_path = tmp_path / "capability_key"
    key_path.write_bytes(secret)
    token_path = tmp_path / "engine_token"
    token_path.write_text("synthetic-token", encoding="utf-8")
    downloads: list[str] = []
    invocations: list[str] = []

    def record_download(audio_ref: str, *_args: Any) -> str:
        downloads.append(audio_ref)
        return str(tmp_path / "unused.wav")

    class EmptyAnnotation:
        def itertracks(self, yield_label: bool = False) -> Any:
            assert yield_label
            return iter(())

    def run_pipeline(path: str) -> EmptyAnnotation:
        invocations.append(path)
        return EmptyAnnotation()

    audio_ref = "recordings/owner-a/recording.wav"
    monkeypatch.setattr(native, "ENGINE_TOKEN_PATH", token_path)
    monkeypatch.setattr(native, "RECORDING_CAPABILITY_KEY_PATH", key_path)
    monkeypatch.setattr(native, "MINIO_AUDIO_PREFIX", "recordings/")
    monkeypatch.setenv("SAURI_RECORDINGS_DIR", str(tmp_path))
    monkeypatch.setattr(native, "_download_audio", record_download)
    monkeypatch.setattr(native, "diarization_pipeline", SimpleNamespace(
        diarize=lambda *, wav_path, accurate, generate_colors: run_pipeline(wav_path)
    ))
    transport = httpx.ASGITransport(app=native.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post(
            "/diarize",
            json={"audio_ref": audio_ref},
            headers={
                "Authorization": "Bearer synthetic-token",
                "X-Sauri-Recording-Capability": capability(
                    audio_ref, secret, int(time.time()) + expiry_delta
                ),
            },
        )

    assert response.status_code == 403
    assert downloads == []
    assert invocations == []


@pytest.mark.asyncio
async def test_diarize_denies_capability_for_another_owners_recording_before_io(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    secret = b"synthetic-capability-secret"
    key_path = tmp_path / "capability_key"
    key_path.write_bytes(secret)
    token_path = tmp_path / "engine_token"
    token_path.write_text("synthetic-token", encoding="utf-8")
    downloads: list[str] = []
    invocations: list[str] = []

    def record_download(audio_ref: str, *_args: Any) -> str:
        downloads.append(audio_ref)
        return str(tmp_path / "unused.wav")

    class EmptyAnnotation:
        def itertracks(self, yield_label: bool = False) -> Any:
            assert yield_label
            return iter(())

    def run_pipeline(path: str) -> EmptyAnnotation:
        invocations.append(path)
        return EmptyAnnotation()

    monkeypatch.setattr(native, "ENGINE_TOKEN_PATH", token_path)
    monkeypatch.setattr(native, "RECORDING_CAPABILITY_KEY_PATH", key_path)
    monkeypatch.setattr(native, "MINIO_AUDIO_PREFIX", "recordings/")
    monkeypatch.setenv("SAURI_RECORDINGS_DIR", str(tmp_path))
    monkeypatch.setattr(native, "_download_audio", record_download)
    monkeypatch.setattr(native, "diarization_pipeline", SimpleNamespace(
        diarize=lambda *, wav_path, accurate, generate_colors: run_pipeline(wav_path)
    ))
    audio_ref = "recordings/owner-b/recording.wav"
    owner_a_capability = capability("recordings/owner-a/recording.wav", secret, int(time.time()) + 60)
    transport = httpx.ASGITransport(app=native.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post(
            "/diarize",
            json={"audio_ref": audio_ref},
            headers={
                "Authorization": "Bearer synthetic-token",
                "X-Sauri-Recording-Capability": owner_a_capability,
            },
        )

    assert response.status_code == 403
    assert downloads == []
    assert invocations == []


@pytest.mark.asyncio
async def test_diarize_denies_missing_recording_capability_before_io(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    token_path = tmp_path / "engine_token"
    token_path.write_text("synthetic-token", encoding="utf-8")
    downloads: list[str] = []
    invocations: list[str] = []

    def record_download(audio_ref: str, *_args: Any) -> str:
        downloads.append(audio_ref)
        return str(tmp_path / "unused.wav")

    class EmptyAnnotation:
        def itertracks(self, yield_label: bool = False) -> Any:
            assert yield_label
            return iter(())

    def run_pipeline(path: str) -> EmptyAnnotation:
        invocations.append(path)
        return EmptyAnnotation()

    def fake_ffmpeg(command: list[str], **_options: Any) -> None:
        Path(command[-1]).write_bytes(_minimal_wav_bytes())

    monkeypatch.setattr(shutil, "which", lambda _name: "/usr/bin/ffmpeg")
    monkeypatch.setattr(subprocess, "run", fake_ffmpeg)
    monkeypatch.setattr(native, "ENGINE_TOKEN_PATH", token_path)
    monkeypatch.setattr(native, "MINIO_AUDIO_PREFIX", "recordings/")
    monkeypatch.setenv("SAURI_RECORDINGS_DIR", str(tmp_path))
    monkeypatch.setattr(native, "_download_audio", record_download)
    monkeypatch.setattr(native, "diarization_pipeline", SimpleNamespace(
        diarize=lambda *, wav_path, accurate, generate_colors: run_pipeline(wav_path)
    ))
    transport = httpx.ASGITransport(app=native.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post(
            "/diarize",
            json={"audio_ref": "recordings/owner-a/recording.wav"},
            headers={"Authorization": "Bearer synthetic-token"},
        )

    assert response.status_code == 403
    assert downloads == []
    assert invocations == []


@pytest.mark.parametrize(
    ("bearer_kind", "capability_kind", "expected_status"),
    [
        ("valid", "malformed", 403),
        ("valid", "bad_signature", 403),
        ("invalid", "valid", 401),
    ],
)
@pytest.mark.asyncio
async def test_diarize_denies_invalid_authorization_before_io(
    bearer_kind: str,
    capability_kind: str,
    expected_status: int,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    secret = b"synthetic-capability-secret"
    token_path = tmp_path / "engine_token"
    token_path.write_text("synthetic-token", encoding="utf-8")
    key_path = tmp_path / "recording_capability_key"
    key_path.write_bytes(secret)
    downloads: list[str] = []
    invocations: list[str] = []
    audio_ref = "recordings/owner-a/recording.wav"
    expires_at = int(time.time()) + 60
    capability_value = (
        "malformed"
        if capability_kind == "malformed"
        else f"{expires_at}.{'0' * 64}"
        if capability_kind == "bad_signature"
        else capability(audio_ref, secret, expires_at)
    )

    def record_download(requested_ref: str, *_args: Any) -> str:
        downloads.append(requested_ref)
        return str(tmp_path / "unused.wav")

    class EmptyAnnotation:
        def itertracks(self, yield_label: bool = False) -> Any:
            assert yield_label
            return iter(())

    def run_pipeline(path: str) -> EmptyAnnotation:
        invocations.append(path)
        return EmptyAnnotation()

    def fake_ffmpeg(command: list[str], **_options: Any) -> None:
        Path(command[-1]).write_bytes(_minimal_wav_bytes())

    monkeypatch.setattr(shutil, "which", lambda _name: "/usr/bin/ffmpeg")
    monkeypatch.setattr(subprocess, "run", fake_ffmpeg)
    monkeypatch.setattr(native, "ENGINE_TOKEN_PATH", token_path)
    monkeypatch.setattr(native, "RECORDING_CAPABILITY_KEY_PATH", key_path, raising=False)
    monkeypatch.setattr(native, "MINIO_AUDIO_PREFIX", "recordings/")
    monkeypatch.setenv("SAURI_RECORDINGS_DIR", str(tmp_path))
    monkeypatch.setattr(native, "_download_audio", record_download)
    monkeypatch.setattr(native, "diarization_pipeline", SimpleNamespace(
        diarize=lambda *, wav_path, accurate, generate_colors: run_pipeline(wav_path)
    ))
    bearer = "synthetic-token" if bearer_kind == "valid" else "wrong-token"
    transport = httpx.ASGITransport(app=native.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post(
            "/diarize",
            json={"audio_ref": audio_ref},
            headers={
                "Authorization": f"Bearer {bearer}",
                "X-Sauri-Recording-Capability": capability_value,
            },
        )

    assert response.status_code == expected_status
    assert downloads == []
    assert invocations == []


@pytest.mark.parametrize(
    ("system", "model", "device"),
    [("darwin", "senko-coreml", "coreml"), ("linux", "senko-onnx", "cpu"), ("win32", "senko-onnx", "cpu")],
)
def test_the_engine_picks_its_speaker_model_from_the_system(
    monkeypatch: pytest.MonkeyPatch, system: str, model: str, device: str
) -> None:
    monkeypatch.setattr(sys, "platform", system)
    spec = importlib.util.spec_from_file_location(f"native_diar_engine_{system}", MODULE_PATH)
    assert spec is not None and spec.loader is not None
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    assert (system == "darwin", model, device) == (loaded.USE_COREML, loaded.MODEL_ID, loaded.MODEL_DEVICE)


@pytest.mark.asyncio
async def test_health_reports_ok() -> None:
    transport = httpx.ASGITransport(app=native.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_raw_segments_keep_short_turns_and_sort(monkeypatch: pytest.MonkeyPatch) -> None:
    def infer(**kwargs: Any) -> dict[str, Any]:
        assert kwargs == {"wav_path": "synthetic.wav", "accurate": True, "generate_colors": False}
        return {
            "raw_segments": [{"speaker": "brief", "start": 1.1, "end": 1.25},
                             {"speaker": "first", "start": 0.0, "end": 1.0}],
            "merged_segments": [{"speaker": "first", "start": 0.0, "end": 1.25}],
        }
    monkeypatch.setattr(native, "diarization_pipeline", SimpleNamespace(diarize=infer))
    segments, dropped = native._run_diarization("synthetic.wav")
    assert dropped == 0
    assert [(s.speaker, s.start_ms, s.end_ms) for s in segments] == [
        ("first", 0, 1000), ("brief", 1100, 1250),
    ]


def _senko_grouping() -> dict[str, SimpleNamespace]:
    """The two grouping steps a Senko pipeline exposes, with Senko's own defaults."""
    long_step = SimpleNamespace(n_neighbors=40, n_components=60, min_samples=20, min_cluster_size=10, metric="cosine")
    return {
        "spectral_cluster": SimpleNamespace(mer_cos=0.78, cluster=object()),
        "umap_hdbscan_cluster": SimpleNamespace(mer_cos=0.78, cluster=long_step),
    }


def _assert_tuned(pipeline: Any) -> None:
    import speaker_grouping

    assert pipeline.spectral_cluster.mer_cos == 0.78
    assert pipeline.umap_hdbscan_cluster.mer_cos == 0.85
    assert isinstance(pipeline.umap_hdbscan_cluster.cluster, speaker_grouping.SeededUmapHdbscan)


@pytest.mark.asyncio
async def test_startup_uses_exact_coreml_options(monkeypatch: pytest.MonkeyPatch) -> None:
    from unittest.mock import Mock

    vad = SimpleNamespace(lib=Mock(), processor=object())
    pipeline = SimpleNamespace(vad_processor_pyannote_coreml=vad, **_senko_grouping())
    constructor = Mock(return_value=pipeline)
    watch = Mock()
    monkeypatch.setattr(native, "USE_COREML", True)
    monkeypatch.setattr(native, "watch_stdin_for_shutdown", watch)
    monkeypatch.setitem(sys.modules, "senko", SimpleNamespace(Diarizer=constructor))
    monkeypatch.setenv("SAURI_RECORDINGS_DIR", "synthetic-recordings")
    async with native.lifespan(native.app):
        assert native.diarization_pipeline is pipeline
        constructor.assert_called_once_with(
            device="coreml", vad="pyannote", clustering="cpu", warmup=True, quiet=True, mer_cos=0.78,
        )
        vad.lib.vad_set_min_duration_on.assert_called_once_with(vad.processor, 0.0)
        vad.lib.vad_set_min_duration_off.assert_called_once_with(vad.processor, 0.0)
        _assert_tuned(pipeline)
        # Windows stops services by closing their stdin (SAURI_STOP_ON_STDIN_EOF); the engine listens from the start.
        watch.assert_called_once_with()
    assert native.diarization_pipeline is None


@pytest.mark.asyncio
async def test_startup_off_macos_uses_the_onnx_pipeline_with_the_same_settings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from unittest.mock import Mock

    pipeline = SimpleNamespace(**_senko_grouping())
    constructor = Mock(return_value=pipeline)
    monkeypatch.setattr(native, "USE_COREML", False)
    monkeypatch.setattr(native, "watch_stdin_for_shutdown", Mock())
    monkeypatch.setitem(sys.modules, "onnx_diarizer", SimpleNamespace(OnnxDiarizer=constructor))
    monkeypatch.setitem(sys.modules, "senko", None)  # Senko is not even importable outside macOS
    monkeypatch.setenv("SAURI_RECORDINGS_DIR", "synthetic-recordings")
    async with native.lifespan(native.app):
        assert native.diarization_pipeline is pipeline
        constructor.assert_called_once_with(mer_cos=0.78, min_duration_on=0.0, min_duration_off=0.0, warmup=True)
        _assert_tuned(pipeline)
    assert native.diarization_pipeline is None


class _Connected:
    """An HTTP request whose client stays connected."""

    async def is_disconnected(self) -> bool:
        return False


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["download", "normalize", "inference"])
async def test_failures_remove_all_temporaries(
    failure: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    from fastapi import HTTPException

    secret = b"synthetic-secret"
    key = tmp_path / "key"
    key.write_bytes(secret)
    monkeypatch.setattr(native, "RECORDING_CAPABILITY_KEY_PATH", key)
    audio_ref = "recordings/synthetic.wav"
    source = _local_recording(
        monkeypatch, tmp_path, audio_ref, b"bad" if failure == "normalize" else _minimal_wav_bytes(),
    )
    temporary = tmp_path / "temporary"
    temporary.mkdir()
    monkeypatch.setattr(native.tempfile, "tempdir", str(temporary))
    if failure == "download":
        def unreadable(_audio_ref: str) -> str:
            raise OSError("synthetic read error")
        monkeypatch.setattr(native, "_download_audio", unreadable)
    converted: list[Path] = []

    def infer(**kwargs: Any) -> None:
        converted.append(Path(kwargs["wav_path"]))
        assert converted[0].exists()
        raise RuntimeError("synthetic inference error")

    monkeypatch.setattr(native, "diarization_pipeline", SimpleNamespace(diarize=infer))
    with pytest.raises(HTTPException) as error:
        await native.diarize(
            native.DiarizeRequest(audio_ref=audio_ref),
            _Connected(),
            recording_capability=capability(audio_ref, secret, int(time.time()) + 60),
            route=None,
        )
    assert error.value.status_code == (422 if failure == "normalize" else 500)
    if failure == "normalize":
        assert error.value.detail == "normalize_failed"
    assert len(converted) == (1 if failure == "inference" else 0)
    assert list(temporary.iterdir()) == []
    assert source.exists()  # the recording itself is never deleted


def test_no_voice_is_valid_empty_result(monkeypatch: pytest.MonkeyPatch) -> None:
    # The pinned Senko implementation returns None when VAD finds no voice.
    monkeypatch.setattr(native, "diarization_pipeline", SimpleNamespace(diarize=lambda **kwargs: None))
    assert native._run_diarization("synthetic-silence.wav") == ([], 0)


@pytest.fixture
def synthetic_client(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> httpx.AsyncClient:
    monkeypatch.setitem(native.app.dependency_overrides, native._require_engine_token, lambda: None)
    monkeypatch.setattr(native, "_require_recording_capability", lambda *_args: None)
    monkeypatch.setattr(native, "MINIO_AUDIO_PREFIX", "synthetic/")
    _local_recording(monkeypatch, tmp_path, "synthetic/recording.wav", _minimal_wav_bytes())
    monkeypatch.setattr(native, "diarization_pipeline", SimpleNamespace(diarize=lambda **kwargs: None))
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=native.app), base_url="http://test")


async def test_rounds_times_and_reports_only_invalid_segments_as_dropped(
    synthetic_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw = [
        {"speaker": "brief", "start": 1.005, "end": 1.006},
        {"speaker": "inverted", "start": 2.0, "end": 1.0},
        {"speaker": "collapsed", "start": 3.0001, "end": 3.0002},
    ]
    monkeypatch.setattr(native, "diarization_pipeline", SimpleNamespace(diarize=lambda **kwargs: {"raw_segments": raw}))
    async with synthetic_client as client:
        response = await client.post("/diarize", json={"audio_ref": "synthetic/recording.wav"})
    assert response.status_code == 200
    data = response.json()
    assert data["segments"] == [{"speaker": "brief", "start_ms": 1005, "end_ms": 1006}]
    assert data["diagnostics"]["dropped_segments"] == 2
    assert data["speaker_count"] == 1


async def test_caffeinate_failure_is_categorized(
    synthetic_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from unittest.mock import Mock

    monkeypatch.setattr(sys, "platform", "darwin")
    launch = Mock(side_effect=OSError("synthetic launch failure"))
    download = Mock()
    monkeypatch.setattr(subprocess, "Popen", launch)
    monkeypatch.setattr(native, "_download_audio", download)
    async with synthetic_client as client:
        response = await client.post("/diarize", json={"audio_ref": "synthetic/recording.wav"})
    assert response.status_code == 503
    assert response.json() == {"detail": "keep_awake_failed"}
    download.assert_not_called()


async def test_health_responds_during_slow_diarization(
    synthetic_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio
    import threading

    started, release = threading.Event(), threading.Event()

    def infer(**kwargs: Any) -> None:
        started.set()
        release.wait(timeout=3)

    monkeypatch.setattr(native, "diarization_pipeline", SimpleNamespace(diarize=infer))
    async with synthetic_client as client:
        pending = asyncio.create_task(client.post("/diarize", json={"audio_ref": "synthetic/recording.wav"}))
        try:
            assert await asyncio.to_thread(started.wait, 2)
            response = await asyncio.wait_for(client.get("/health"), timeout=1)
            assert response.status_code == 200
            assert response.json() == {"status": "ok"}
            assert not pending.done()
        finally:
            release.set()
            result = await pending
        assert result.status_code == 200


@pytest.fixture
def local_media(monkeypatch, tmp_path):
    from contextlib import nullcontext

    root = tmp_path / "recordings"
    source = root / "recordings/m/r/audio"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"original-recording")
    token_path, key_path = tmp_path / "token", tmp_path / "key"
    token_path.write_text("test-token")
    key_path.write_bytes(b"synthetic-secret")
    monkeypatch.setattr(native, "ENGINE_TOKEN_PATH", token_path)
    monkeypatch.setattr(native, "RECORDING_CAPABILITY_KEY_PATH", key_path)
    monkeypatch.setattr(native, "KeepAwake", nullcontext)
    monkeypatch.setattr(native, "diarization_pipeline", SimpleNamespace(diarize=lambda **kwargs: fake_result()))
    monkeypatch.setenv("SAURI_RECORDINGS_DIR", str(root))
    monkeypatch.setattr(native.tempfile, "tempdir", str(tmp_path))
    return root, source


@pytest.mark.parametrize("failure", [False, True])
async def test_local_media_is_not_downloaded_or_deleted(monkeypatch, tmp_path, local_media, failure):
    root, source = local_media
    seen = []

    def normalize(path, destination):
        assert path == source
        assert path.read_bytes() == b"original-recording"
        assert not destination.is_relative_to(root)
        seen.append(destination)
        if failure:
            raise native.NormalizeError("synthetic failure")
        destination.write_bytes(b"normalized")
        return SimpleNamespace(audio_ms=2000, seconds=0.01)

    monkeypatch.setattr(native, "normalize_to_wav", normalize)
    before = set(tmp_path.rglob("*"))
    reference = "recordings/m/r/audio"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=native.app), base_url="http://test") as client:
        response = await client.post("/diarize", json={"audio_ref": reference}, headers={
            "Authorization": "Bearer test-token", "X-Sauri-Recording-Capability": capability(
                reference, b"synthetic-secret", int(time.time()) + 60),
        })
    assert response.status_code == (422 if failure else 200), response.text
    assert seen and all(not path.exists() for path in seen)
    assert source.read_bytes() == b"original-recording"
    assert set(tmp_path.rglob("*")) == before


@pytest.mark.parametrize("reference", ["../outside", "/outside", "recordings/../outside", "recordings/a\0",
                                       "recordings/escape/audio"])
async def test_local_media_rejects_escapes_before_open(monkeypatch, tmp_path, local_media, reference):
    from unittest.mock import Mock

    root, _ = local_media
    (root / "recordings/escape").symlink_to(tmp_path, target_is_directory=True)
    opened = Mock(side_effect=AssertionError("must not read media"))
    monkeypatch.setattr(native, "_download_audio", opened)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=native.app), base_url="http://test") as client:
        response = await client.post("/diarize", json={"audio_ref": reference}, headers={
            "Authorization": "Bearer test-token", "X-Sauri-Recording-Capability": capability(
                reference, b"synthetic-secret", int(time.time()) + 60),
        })
    assert response.status_code == 400
    assert response.json()["detail"] == "invalid_media_path"
    opened.assert_not_called()


async def test_startup_requires_the_recordings_folder(monkeypatch, local_media):
    from unittest.mock import Mock

    pin_macos_speaker_engine(monkeypatch, native)  # the stub below is Senko's Core ML pipeline

    vad = SimpleNamespace(
        vad_processor_pyannote_coreml=SimpleNamespace(lib=Mock(), processor=None), **_senko_grouping(),
    )
    monkeypatch.setitem(sys.modules, "senko", SimpleNamespace(Diarizer=lambda **kwargs: vad))
    async with native.lifespan(native.app):
        pass
    monkeypatch.delenv("SAURI_RECORDINGS_DIR")
    with pytest.raises(RuntimeError, match="SAURI_RECORDINGS_DIR"):
        async with native.lifespan(native.app):
            pytest.fail("The engine must not start without its recordings folder")
