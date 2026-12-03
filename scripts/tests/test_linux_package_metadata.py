"""The Linux packages name a maintainer people can reach, not a placeholder (desktop/electron-builder.json)."""

from __future__ import annotations

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_deb_maintainer_is_a_reachable_address() -> None:
    config = json.loads((ROOT / "desktop" / "electron-builder.json").read_text(encoding="utf-8"))
    maintainer = config["linux"]["maintainer"]
    match = re.fullmatch(r"Sauri <([^<>@\s]+@[^<>@\s]+)>", maintainer)
    assert match, maintainer
    assert not match.group(1).endswith(("@example.com", ".example.com", ".invalid", ".test")), maintainer
