"""The landing's release.js: which system a visitor has and when a system's download is real (run through Node)."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

LANDING = Path(__file__).resolve().parents[2] / "landing"
NODE = shutil.which("node")

pytestmark = pytest.mark.skipif(NODE is None, reason="needs Node to load landing/release.js")


def call(expression: str) -> object:
    script = f"const api = require({json.dumps(str(LANDING / 'release.js'))}); console.log(JSON.stringify({expression}));"
    done = subprocess.run([NODE, "-e", script], capture_output=True, text=True, check=True)
    return json.loads(done.stdout)


def detect(navigator: dict) -> object:
    return call(f"api.detectPlatform({json.dumps(navigator)})")


@pytest.mark.parametrize(
    ("navigator", "expected"),
    [
        ({"userAgentData": {"platform": "macOS"}, "platform": "MacIntel"}, "mac"),
        ({"platform": "MacIntel", "maxTouchPoints": 0}, "mac"),
        ({"userAgentData": {"platform": "Windows"}}, "windows"),
        ({"platform": "Win32", "userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}, "windows"),
        ({"userAgentData": {"platform": "Linux"}}, "linux"),
        ({"platform": "Linux x86_64", "userAgent": "Mozilla/5.0 (X11; Linux x86_64)"}, "linux"),
        # Phones, tablets and ChromeOS have no download of their own.
        ({"userAgentData": {"platform": "Android"}, "platform": "Linux armv8l"}, None),
        ({"platform": "Linux armv8l", "userAgent": "Mozilla/5.0 (Linux; Android 14)"}, None),
        ({"platform": "iPhone", "userAgent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)"}, None),
        ({"platform": "MacIntel", "maxTouchPoints": 5}, None),
        ({"userAgentData": {"platform": "Chrome OS"}, "platform": "Linux x86_64"}, None),
        ({"platform": "Linux x86_64", "userAgent": "Mozilla/5.0 (X11; CrOS x86_64 16000.0.0)"}, None),
        ({}, None),
        (None, None),
    ],
)
def test_detects_the_visitors_desktop_system(navigator: dict | None, expected: str | None) -> None:
    assert detect(navigator) == expected


def release(config: dict, platform: str) -> dict:
    return call(f"api.platformRelease({json.dumps(config)}, {json.dumps(platform)})")  # type: ignore[return-value]


SHA = "ab" * 32


def test_the_mac_keeps_the_top_level_keys() -> None:
    config = {"version": "1.2.3", "downloadUrl": "https://github.com/acme/app/releases/download/v1.2.3/App.dmg",
              "fileSize": "272 MB", "sha256": SHA.upper(), "windows": {"downloadUrl": ""}}
    mac = release(config, "mac")
    assert mac["ready"] is True
    assert (mac["version"], mac["fileSize"], mac["sha256"]) == ("1.2.3", "272 MB", SHA)
    assert release(config, "windows")["ready"] is False


@pytest.mark.parametrize(
    "url",
    ["", "   ", "http://github.com/acme/app/App.exe", "https://example.com/App.exe", "https://downloads.acme.invalid/App.exe",
     "https://localhost/App.exe", "not a url", None],
)
def test_a_system_without_a_real_https_download_is_coming_soon(url: str | None) -> None:
    windows = release({"windows": {"downloadUrl": url, "sha256": SHA}}, "windows")
    assert windows["ready"] is False
    assert windows["downloadUrl"] is None


def test_a_system_with_a_real_download_is_available_and_keeps_only_a_well_formed_checksum() -> None:
    url = "https://github.com/acme/app/releases/download/v1.2.3/App-Setup.exe"
    windows = release({"windows": {"version": "1.2.3", "downloadUrl": url, "fileSize": "300 MB", "sha256": "abc"}}, "windows")
    assert windows["ready"] is True
    assert windows["downloadUrl"] == url
    assert windows["sha256"] == ""
    assert release({"linux": "broken"}, "linux")["ready"] is False


def appimage(config: object) -> dict:
    return call(f"api.linuxAppImage({json.dumps(config)})")  # type: ignore[return-value]


def test_the_appimage_is_a_second_linux_option_read_from_its_own_entry() -> None:
    url = "https://github.com/acme/app/releases/download/v1.2.3/App-1.2.3-linux-x86_64.AppImage"
    config = {"linux": {"downloadUrl": "https://github.com/acme/app/releases/download/v1.2.3/App.deb",
                        "appImage": {"version": "1.2.3", "downloadUrl": url, "fileSize": "270 MB", "sha256": "B" * 64}}}
    found = appimage(config)
    assert found["ready"] is True
    assert found["downloadUrl"] == url
    assert (found["version"], found["fileSize"], found["sha256"]) == ("1.2.3", "270 MB", "b" * 64)
    # The .deb's own entry is unchanged by it.
    assert release(config, "linux")["downloadUrl"].endswith("App.deb")


@pytest.mark.parametrize("config", [{}, {"linux": {}}, {"linux": "broken"}, {"linux": {"appImage": "broken"}},
                                    {"linux": {"appImage": {"downloadUrl": ""}}},
                                    {"linux": {"appImage": {"downloadUrl": "http://example.com/App.AppImage"}}}])
def test_an_appimage_without_a_real_https_download_stays_hidden(config: object) -> None:
    assert appimage(config)["ready"] is False


@pytest.mark.parametrize("page", ["index.html", "en/index.html"])
def test_each_page_names_every_system_in_its_release_config(page: str) -> None:
    html = (LANDING / page).read_text()
    block = re.search(r'<script id="sauri-release" type="application/json">(.*?)</script>', html, re.S)
    assert block
    config = json.loads(block.group(1))
    assert set(config["windows"]) == {"version", "downloadUrl", "fileSize", "sha256"}
    assert set(config["linux"]) == {"version", "downloadUrl", "fileSize", "sha256", "appImage"}
    assert set(config["linux"]["appImage"]) == {"version", "downloadUrl", "fileSize", "sha256"}
    # The AppImage sits inside the Linux card, under the .deb, with its own download and fingerprint.
    card = html[html.index('data-platform="linux"'):]
    card = card[:card.index("</article>")]
    for hook in ("data-appimage-ready", "data-appimage-download", "data-appimage-file", "data-appimage-sha-value"):
        assert hook in card
    assert html.count("data-appimage-download") == 1
    for platform in ("mac", "windows", "linux"):
        # One download card per system, and every system in both split-button menus (hero and closing).
        assert html.count(f'data-platform="{platform}"') == 1
        assert html.count(f'data-split-item="{platform}"') == 2
        # The first-use guide has a tab per system, and each tab controls a panel.
        assert html.count(f'data-os="{platform}"') == 1
        for controlled in re.findall(rf'aria-controls="([^"]+)"[^>]*data-os="{platform}"', html):
            assert f'id="{controlled}" role="tabpanel"' in html
    # Each split button names a menu that exists.
    for menu in re.findall(r'aria-haspopup="menu" aria-expanded="false" aria-controls="([^"]+)"', html):
        assert f'id="{menu}"' in html
