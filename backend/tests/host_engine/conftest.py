"""Load the standalone host service without installing it in the API."""

from collections.abc import Iterator
from pathlib import Path
from types import ModuleType

import pytest

from tests.host_engine.host_support import MANAGEMENT_TOKEN, load_host_module


@pytest.fixture
def host(tmp_path: Path) -> Iterator[ModuleType]:
    token_file = tmp_path / "management_token"
    token_file.write_text(MANAGEMENT_TOKEN + "\n")
    token_file.chmod(0o600)
    module = load_host_module(token_file, tmp_path / "secrets")
    module.secrets_dir = tmp_path / "secrets"
    yield module


@pytest.fixture(autouse=True)
def _no_real_model_locations(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Point every location the host service could read at an empty temp directory, never at the owner's files."""
    monkeypatch.setenv("SAURI_MODELS_DIR", str(tmp_path / "env-models"))
    monkeypatch.setenv("SAURI_LLM_MODEL_FILE", str(tmp_path / "env-legacy" / "llm.gguf"))
    monkeypatch.setenv("ASR_MODEL_PATH", str(tmp_path / "env-legacy" / "asr.bin"))
    monkeypatch.setenv("SAURI_DIAR_VENV", str(tmp_path / "env-diar-venv"))
