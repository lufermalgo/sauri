"""Shared constants and the host-service loader for the host_engine tests.

A uniquely named module rather than conftest: `from conftest import ...` resolves to whichever conftest pytest
loaded last, which is another folder's when the whole suite runs.
"""

import importlib.util
import sys
from pathlib import Path
from types import ModuleType

BACKEND = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(BACKEND / "engine-common"))
sys.path.insert(0, str(BACKEND / "host-engine"))

MANAGEMENT_TOKEN = "synthetic-management-token-0123456789"
ENGINE_TOKEN = "synthetic-engine-token-abcdefghijk"


def load_host_module(token_file: Path, secrets_dir: Path) -> ModuleType:
    spec = importlib.util.spec_from_file_location("sauri_test_host_native", BACKEND / "host-engine" / "native_main.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    from sauri_engine_common.secrets import FileSecretStore

    module.ADOPT_ON_START = False  # tests never adopt (or hash) files outside their own temp directories
    module.MANAGEMENT_TOKEN_PATH = token_file
    module._store = FileSecretStore(secrets_dir)
    return module
