"""Downloadable components (design D9): the speaker runtime as a release archive.

A loopback server plays the configured repository's GitHub Releases with a small synthetic component. Nothing
here reaches GitHub. Covered: the host allow-list (only that repository's release path and GitHub's release-asset
host; loopback only with the test switch), the listing when no download place exists yet, a verified install that
unpacks atomically, and every refusal leaving no partial file, staging folder or half component behind.
"""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import random
import socket
import tarfile
import threading
import time
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import local_models
import pytest
from fastapi.testclient import TestClient
from sauri_engine_common.recommend import RELEASE_URL_TEMPLATE, parse_catalog

from tests.host_engine.host_support import MANAGEMENT_TOKEN

AUTH = {"Authorization": f"Bearer {MANAGEMENT_TOKEN}"}
REPO = "owner/sauri-releases"
REVISION = "a" * 40
COMPONENT_ID, ENGINE_ID = "test-diar-runtime", "test-senko"
VERSION = "1.2.3"
ARCHIVE = f"diar-{VERSION}-mac-arm64.tar.gz"
TAG = f"diar-{VERSION}"
CONTENT = {
    "diar/pkg/__init__.py": b"VALUE = 1\n",
    "diar/pkg/weights.bin": random.Random(3).randbytes(400_000),
    "diar/tool": b"#!/bin/sh\necho ok\n",
}


def tar_gz(members: list[tuple[tarfile.TarInfo, bytes | None]]) -> bytes:
    raw = io.BytesIO()
    with gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as gz, tarfile.open(fileobj=gz, mode="w") as tar:
        for info, data in members:
            tar.addfile(info, io.BytesIO(data) if data is not None else None)
    return raw.getvalue()


def file_member(name: str, data: bytes, mode: int = 0o644) -> tuple[tarfile.TarInfo, bytes]:
    info = tarfile.TarInfo(name)
    info.size, info.mode = len(data), mode
    return info, data


def dir_member(name: str) -> tuple[tarfile.TarInfo, None]:
    info = tarfile.TarInfo(name)
    info.type, info.mode = tarfile.DIRTYPE, 0o755
    return info, None


def link_member(name: str, target: str) -> tuple[tarfile.TarInfo, None]:
    info = tarfile.TarInfo(name)
    info.type, info.linkname = tarfile.SYMTYPE, target
    return info, None


def good_members() -> list[tuple[tarfile.TarInfo, bytes | None]]:
    members: list[tuple[tarfile.TarInfo, bytes | None]] = [dir_member("diar"), dir_member("diar/pkg")]
    for name, data in CONTENT.items():
        members.append(file_member(name, data, 0o755 if name.endswith("tool") else 0o644))
    return members


def tree_of(tmp: Path, members: list[tuple[tarfile.TarInfo, bytes | None]]) -> tuple[str, int]:
    """The tree digest and size of what an archive unpacks to, computed the way host-engine checks it."""
    archive = tmp / "probe.tar.gz"
    archive.write_bytes(tar_gz(members))
    out = tmp / "probe"
    with tarfile.open(archive) as tar:
        tar.extractall(out, filter="data")
    digest, _count, size = local_models.tree_sha256(out / "diar")
    return digest, size


GOOD = tar_gz(good_members())


def catalog_raw(archive: bytes, tree: str, unpacked: int) -> dict[str, Any]:
    return {
        "catalog_version": 1,
        "models": [
            {
                "id": ENGINE_ID, "process": "diarization", "kind": "managed_engine", "engine": "senko",
                "repo": "test/senko", "revision": REVISION, "managed_by": "scripts/engines/install-diar-engine.sh",
                "min_ram_gib": 0, "requires": [], "rank": 1, "status": "measured", "default": True,
            },
            {
                "id": COMPONENT_ID, "process": "diarization", "kind": "component", "engine": "senko",
                "component": "diar", "replaces": ENGINE_ID, "repo": "test/senko", "revision": REVISION,
                "version": VERSION, "release_tag": TAG, "url_template": RELEASE_URL_TEMPLATE, "file": ARCHIVE,
                "size": len(archive), "sha256": hashlib.sha256(archive).hexdigest(), "tree_sha256": tree,
                "unpacked_size": unpacked, "min_ram_gib": 0, "requires": [], "rank": 1, "status": "measured",
                "default": True,
            },
        ],
    }  # fmt: skip


class FakeReleases:
    """Serves ``/<repo>/releases/download/<tag>/<file>`` from 127.0.0.1, with scriptable failures."""

    def __init__(self) -> None:
        self.archive = GOOD
        self.mode = "normal"
        self.cut_once = True
        self.requests: list[dict[str, str | None]] = []
        self.lock = threading.Lock()
        releases = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args: Any) -> None:
                return

            def do_GET(self) -> None:  # noqa: N802
                releases.handle(self)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def handle(self, handler: BaseHTTPRequestHandler) -> None:
        with self.lock:
            headers = handler.headers
            seen = {"path": handler.path, "range": headers.get("Range"), "auth": headers.get("Authorization")}
            self.requests.append(seen)
        if handler.path != f"/{REPO}/releases/download/{TAG}/{ARCHIVE}":
            self.reply(handler, 404, b"missing")
            return
        if self.mode == "redirect_elsewhere":
            handler.send_response(302)
            handler.send_header("Location", f"http://localhost:{self.port}/cdn/{ARCHIVE}")
            handler.send_header("Content-Length", "0")
            handler.end_headers()
            return
        data = self.archive
        if self.mode == "tampered":
            data = bytes(b ^ 1 for b in data[:50]) + data[50:]
        start, status = 0, 200
        if (value := handler.headers.get("Range")) is not None:
            start, status = int(value.split("=")[1].rstrip("-")), 206
        body = data[start:]
        handler.send_response(status)
        handler.send_header("Content-Length", str(len(body)))
        if status == 206:
            handler.send_header("Content-Range", f"bytes {start}-{len(data) - 1}/{len(data)}")
        handler.end_headers()
        if self.mode == "cut" and self.cut_once:
            self.cut_once = False
            handler.wfile.write(body[: len(body) // 2])
            handler.wfile.flush()
            handler.close_connection = True
            handler.connection.shutdown(socket.SHUT_RDWR)
            return
        handler.wfile.write(body)

    def reply(self, handler: BaseHTTPRequestHandler, status: int, body: bytes) -> None:
        handler.send_response(status)
        handler.send_header("Content-Length", str(len(body)))
        handler.end_headers()
        handler.wfile.write(body)


@pytest.fixture
def releases() -> Iterator[FakeReleases]:
    fake = FakeReleases()
    yield fake
    fake.server.shutdown()
    fake.server.server_close()


ServiceFactory = Callable[..., local_models.LocalModelService]


@pytest.fixture
def make_service(
    tmp_path: Path, releases: FakeReleases, monkeypatch: pytest.MonkeyPatch
) -> ServiceFactory:
    monkeypatch.setattr(local_models, "RETRY_DELAY_S", 0.0)
    tree, unpacked = tree_of(tmp_path, good_members())

    def build(archive: bytes = GOOD, *, repo: str = REPO, components: bool = True, tree_digest: str = tree,
              unpacked_size: int = unpacked) -> local_models.LocalModelService:  # fmt: skip
        releases.archive = archive
        service = local_models.LocalModelService(
            models_dir=tmp_path / "models",
            catalog=parse_catalog(catalog_raw(archive, tree_digest, unpacked_size)),
            token_path=tmp_path / "hf_token",
            managed_dirs={},
            components_dir=(tmp_path / "components") if components else None,
            release_policy=local_models.ReleasePolicy(repo=repo, loopback_base=releases.base),
        )
        monkeypatch.setattr(local_models, "_service", service)
        return service

    return build


@pytest.fixture
def client(host: Any) -> Iterator[TestClient]:
    with TestClient(host.app, base_url="http://127.0.0.1:8005", raise_server_exceptions=False) as test_client:
        yield test_client


def post(client: TestClient, path: str) -> Any:
    return client.post(path, headers=AUTH)


def wait_job(client: TestClient, job_id: str, timeout: float = 30.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        job: dict[str, Any] = client.get(f"/v1/local/jobs/{job_id}", headers=AUTH).json()
        if job["state"] != "running":
            return job
        time.sleep(0.02)
    raise AssertionError("job did not finish")


def install(client: TestClient) -> dict[str, Any]:
    response = post(client, f"/v1/local/models/{COMPONENT_ID}/install")
    assert response.status_code == 202, response.text
    return wait_job(client, response.json()["id"])


def listing(client: TestClient) -> dict[str, Any]:
    body: dict[str, Any] = client.get("/v1/local/models", headers=AUTH).json()
    return body


def view(client: TestClient, model_id: str = COMPONENT_ID) -> dict[str, Any]:
    return next(model for model in listing(client)["models"] if model["id"] == model_id)


def leftovers(service: local_models.LocalModelService) -> list[str]:
    root = service.components_dir
    assert root is not None
    return sorted(path.name for path in root.iterdir()) if root.exists() else []


# --- allow-list -------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("url", "allowed"),
    [
        (f"https://github.com/{REPO}/releases/download/{TAG}/{ARCHIVE}", True),
        ("https://release-assets.githubusercontent.com/github-production-release-asset/1/abc?sig=x", True),
        (f"https://github.com:443/{REPO}/releases/download/{TAG}/{ARCHIVE}", True),
        (f"https://github.com/other/repo/releases/download/{TAG}/{ARCHIVE}", False),
        (f"https://github.com/{REPO}/archive/refs/heads/main.zip", False),
        (f"https://github.com/{REPO}/releases/download/../../../evil", False),
        ("https://github.com/login", False),
        ("https://objects.githubusercontent.com/github-production-release-asset-2e65be/1/abc", False),
        ("https://raw.githubusercontent.com/owner/sauri-releases/main/x", False),
        ("https://huggingface.co/test/repo/resolve/main/x", False),
        (f"http://github.com/{REPO}/releases/download/{TAG}/{ARCHIVE}", False),
        (f"https://github.com:8443/{REPO}/releases/download/{TAG}/{ARCHIVE}", False),
        (f"https://user:pw@github.com/{REPO}/releases/download/{TAG}/{ARCHIVE}", False),
        (f"https://github.com.evil.example/{REPO}/releases/download/{TAG}/{ARCHIVE}", False),
        ("https://evil.release-assets.githubusercontent.com/x", False),
        (f"http://127.0.0.1:9/{REPO}/releases/download/{TAG}/{ARCHIVE}", False),
        (f"http://localhost:9/{REPO}/releases/download/{TAG}/{ARCHIVE}", False),
    ],
)
def test_only_the_configured_release_path_and_githubs_asset_host_are_allowed(url: str, allowed: bool) -> None:
    assert local_models.ReleasePolicy(repo=REPO).allows(url) is allowed


def test_loopback_needs_the_switch_the_exact_port_and_the_release_path() -> None:
    policy = local_models.ReleasePolicy(repo=REPO, loopback_base="http://127.0.0.1:9000")
    assert policy.allows(f"http://127.0.0.1:9000/{REPO}/releases/download/{TAG}/{ARCHIVE}")
    assert not policy.allows(f"http://127.0.0.1:9001/{REPO}/releases/download/{TAG}/{ARCHIVE}")
    assert not policy.allows("http://127.0.0.1:9000/cdn/x")
    assert not policy.allows(f"http://localhost:9000/{REPO}/releases/download/{TAG}/{ARCHIVE}")
    assert not local_models.ReleasePolicy(repo="").allows(f"https://github.com/{REPO}/releases/download/{TAG}/x")
    assert not policy.sends_token(f"http://127.0.0.1:9000/{REPO}/releases/download/{TAG}/{ARCHIVE}")


def test_the_policy_from_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("SAURI_RELEASES_REPO", "SAURI_ALLOW_LOOPBACK_DOWNLOADS", "SAURI_RELEASES_BASE_URL"):
        monkeypatch.delenv(name, raising=False)
    assert local_models.release_policy_from_env() == local_models.ReleasePolicy(repo="", loopback_base=None)
    monkeypatch.setenv("SAURI_RELEASES_REPO", "not a repo/../x")
    assert local_models.release_policy_from_env().repo == ""
    monkeypatch.setenv("SAURI_RELEASES_REPO", REPO)
    monkeypatch.setenv("SAURI_RELEASES_BASE_URL", "http://127.0.0.1:9000")
    assert local_models.release_policy_from_env().loopback_base is None  # no switch, no loopback
    monkeypatch.setenv("SAURI_ALLOW_LOOPBACK_DOWNLOADS", "1")
    assert local_models.release_policy_from_env() == local_models.ReleasePolicy(REPO, "http://127.0.0.1:9000")
    for other in ("http://localhost:9000", "https://evil.example", "http://10.0.0.1:80", "http://127.0.0.1:9000/x"):
        monkeypatch.setenv("SAURI_RELEASES_BASE_URL", other)
        assert local_models.release_policy_from_env().loopback_base is None


# --- listing ------------------------------------------------------------------------------------------


def test_outside_the_desktop_app_the_component_is_hidden(make_service: ServiceFactory, client: TestClient) -> None:
    make_service(components=False)
    ids = [model["id"] for model in listing(client)["models"]]
    assert ids == [ENGINE_ID]
    assert post(client, f"/v1/local/models/{COMPONENT_ID}/install").status_code == 404


def test_in_the_desktop_app_the_component_replaces_the_managed_engine(
    make_service: ServiceFactory, client: TestClient
) -> None:
    make_service()
    body = listing(client)
    assert [model["id"] for model in body["models"]] == [COMPONENT_ID]
    component = body["models"][0]
    assert component["kind"] == "component" and component["version"] == VERSION
    assert component["state"] == "not_installed" and component["availability"] == "available"
    assert component["install"]["method"] == "download" and component["install"]["source_available"] is True
    assert component["install"]["disk_required_bytes"] >= component["size"]
    assert component["recommended"] and body["recommendations"]["diarization"]["model_id"] == COMPONENT_ID
    # The first run downloads the component on its own: it is in the setup plan.
    assert body["setup_plan"] == [COMPONENT_ID]


def test_without_a_download_place_the_listing_says_so_and_install_is_refused(
    make_service: ServiceFactory, client: TestClient, releases: FakeReleases
) -> None:
    service = make_service(repo="")
    assert view(client)["install"]["source_available"] is False
    response = post(client, f"/v1/local/models/{COMPONENT_ID}/install")
    assert response.status_code == 409 and response.json()["error"]["code"] == "component_not_published"
    assert releases.requests == [] and leftovers(service) == []


# --- install --------------------------------------------------------------------------------------------


def test_install_downloads_checks_and_unpacks_atomically(
    make_service: ServiceFactory, client: TestClient, releases: FakeReleases
) -> None:
    service = make_service()
    job = install(client)
    assert job["state"] == "done" and job["result"] == "installed", job
    root = service.components_dir
    assert root is not None
    assert leftovers(service) == ["diar", "diar.component.json"]
    for name, data in CONTENT.items():
        assert (root / name).read_bytes() == data
    assert (root / "diar/tool").stat().st_mode & 0o100
    manifest = json.loads((root / "diar.component.json").read_text())
    assert manifest["status"] == "installed" and manifest["version"] == VERSION
    installed = view(client)
    assert installed["state"] == "installed" and installed["availability"] == "installed" and installed["active"]
    assert [request["auth"] for request in releases.requests] == [None]
    assert post(client, f"/v1/local/models/{COMPONENT_ID}/install").json()["error"]["code"] == "already_installed"


def test_a_cut_download_resumes_with_a_range_request(
    make_service: ServiceFactory, client: TestClient, releases: FakeReleases
) -> None:
    make_service()
    releases.mode = "cut"
    assert install(client)["state"] == "done"
    ranges = [request["range"] for request in releases.requests]
    assert ranges[0] is None and ranges[1] is not None and ranges[1].startswith("bytes=")


def test_a_tampered_archive_is_refused_and_leaves_nothing(
    make_service: ServiceFactory, client: TestClient, releases: FakeReleases
) -> None:
    service = make_service()
    releases.mode = "tampered"
    job = install(client)
    assert job["state"] == "failed" and job["error"] == "hash_mismatch"
    assert leftovers(service) == [] and view(client)["state"] == "not_installed"


def test_a_redirect_off_the_allow_list_is_refused(
    make_service: ServiceFactory, client: TestClient, releases: FakeReleases
) -> None:
    service = make_service()
    releases.mode = "redirect_elsewhere"
    job = install(client)
    assert job["state"] == "failed" and job["error"] == "redirect_not_allowed"
    assert [request["path"] for request in releases.requests if "/cdn/" in (request["path"] or "")] == []
    assert leftovers(service) == []


@pytest.mark.parametrize(
    "members",
    [
        [dir_member("diar"), file_member("diar/../escape.txt", b"x")],
        [dir_member("diar"), file_member("other/file.txt", b"x")],
        [dir_member("diar"), file_member("/abs/file.txt", b"x")],
        [dir_member("diar"), link_member("diar/link", "/etc/passwd")],
        [file_member("diar", b"not a folder")],
    ],
    ids=["dotdot", "outside", "absolute", "symlink", "not-a-folder"],
)
def test_an_archive_that_would_write_outside_its_folder_is_refused(
    make_service: ServiceFactory,
    client: TestClient,
    tmp_path: Path,
    members: list[tuple[tarfile.TarInfo, bytes | None]],
) -> None:
    archive = tar_gz(members)
    service = make_service(archive)  # the catalog vouches for this very archive: only the unpacking can refuse it
    job = install(client)
    assert job["state"] == "failed" and job["error"] == "archive_invalid", job
    assert leftovers(service) == []
    assert not (tmp_path / "escape.txt").exists() and not (tmp_path / "components" / "escape.txt").exists()


def test_an_archive_bigger_than_the_catalog_says_is_refused(make_service: ServiceFactory, client: TestClient) -> None:
    service = make_service(unpacked_size=1000)
    job = install(client)
    assert job["state"] == "failed" and job["error"] == "archive_too_large"
    assert leftovers(service) == []


def test_an_unpacked_tree_that_differs_from_the_catalog_is_refused(
    make_service: ServiceFactory, client: TestClient
) -> None:
    service = make_service(tree_digest="0" * 64)
    job = install(client)
    assert job["state"] == "failed" and job["error"] == "tree_mismatch"
    assert leftovers(service) == []


def test_verify_rehashes_the_tree_and_removal_follows_the_in_use_rule(
    make_service: ServiceFactory, client: TestClient
) -> None:
    service = make_service()
    assert install(client)["state"] == "done"
    verified = wait_job(client, post(client, f"/v1/local/models/{COMPONENT_ID}/verify").json()["id"])
    assert verified["result"] == "verified"
    root = service.components_dir
    assert root is not None
    (root / "diar/pkg/__init__.py").write_bytes(b"VALUE = 2\n")
    corrupt = wait_job(client, post(client, f"/v1/local/models/{COMPONENT_ID}/verify").json()["id"])
    assert corrupt["result"] == "corrupt" and view(client)["state"] == "corrupt"
    # The default diarization option runs the process: it cannot be removed from under it.
    removed = client.delete(f"/v1/local/models/{COMPONENT_ID}", headers=AUTH)
    assert removed.status_code == 409 and removed.json()["error"]["code"] == "model_in_use"
    # A corrupt one can be installed again over itself.
    assert install(client)["state"] == "done" and view(client)["state"] == "installed"


def test_an_older_version_on_disk_can_be_replaced(make_service: ServiceFactory, client: TestClient) -> None:
    service = make_service()
    assert install(client)["state"] == "done"
    root = service.components_dir
    assert root is not None
    record = json.loads((root / "diar.component.json").read_text())
    record.update(version="0.0.1", sha256="1" * 64)
    (root / "diar.component.json").write_text(json.dumps(record))
    outdated = view(client)
    assert outdated["state"] == "unverified" and outdated["reason"] == "outdated"
    assert install(client)["state"] == "done" and view(client)["state"] == "installed"


def test_a_component_the_runtime_carries_counts_as_installed_and_is_not_ours_to_remove(
    make_service: ServiceFactory, client: TestClient, tmp_path: Path
) -> None:
    service = make_service()
    bundled = tmp_path / "runtime-components"
    (bundled / "diar").mkdir(parents=True)
    service.bundled_components_dir = bundled
    carried = view(client)
    assert carried["state"] == "installed" and carried["location"] == "legacy"
    assert post(client, f"/v1/local/models/{COMPONENT_ID}/install").json()["error"]["code"] == "already_installed"


def test_tree_digest_names_nested_files_with_forward_slashes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A component's tree digest is the same on Windows, where ``relpath`` joins with backslashes."""
    (tmp_path / "lib" / "pkg").mkdir(parents=True)
    (tmp_path / "lib" / "pkg" / "mod.py").write_bytes(b"x = 1\n")
    (tmp_path / "top.txt").write_bytes(b"top\n")
    top, mod = hashlib.sha256(b"top\n").hexdigest(), hashlib.sha256(b"x = 1\n").hexdigest()
    lines = f"top.txt\0{top}\nlib/pkg/mod.py\0{mod}\n"
    expected = hashlib.sha256(lines.encode()).hexdigest()
    assert local_models.tree_sha256(tmp_path)[0] == expected
    real_relpath = local_models.os.path.relpath
    monkeypatch.setattr(local_models.os, "sep", "\\")
    monkeypatch.setattr(local_models.os.path, "relpath", lambda p, b: real_relpath(p, b).replace("/", "\\"))
    assert local_models.tree_sha256(tmp_path)[0] == expected


# --- an accelerator (the CUDA backend, design D7) --------------------------------------------------------------

ACCELERATOR_ID = "test-gpu-cuda"
CUDA_CONTENT = {"cuda/whisper/ggml-cuda.dll": b"whisper backend", "cuda/llama/ggml-cuda.dll": b"llama backend",
                "cuda/cudart64_12.dll": b"runtime"}  # fmt: skip


def cuda_members() -> list[tuple[tarfile.TarInfo, bytes | None]]:
    members: list[tuple[tarfile.TarInfo, bytes | None]] = [
        dir_member("cuda"), dir_member("cuda/llama"), dir_member("cuda/whisper"),
    ]
    return members + [file_member(name, data) for name, data in CUDA_CONTENT.items()]


@pytest.fixture
def accelerator(
    tmp_path: Path, releases: FakeReleases, monkeypatch: pytest.MonkeyPatch
) -> Iterator[tuple[local_models.LocalModelService, list[str]]]:
    import platform

    from sauri_engine_common.recommend import HardwareProfile, platform_id

    archive = tar_gz(cuda_members())
    releases.archive = archive
    out = tmp_path / "probe"
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        tar.extractall(out, filter="data")
    tree, _count, unpacked = local_models.tree_sha256(out / "cuda")
    entry = {
        "id": ACCELERATOR_ID, "process": "transcription", "kind": "accelerator", "engine": "ggml-cuda",
        "component": "cuda", "replaces": None, "repo": "test/ggml", "revision": REVISION, "version": VERSION,
        "release_tag": TAG, "url_template": RELEASE_URL_TEMPLATE, "file": ARCHIVE, "size": len(archive),
        "sha256": hashlib.sha256(archive).hexdigest(), "tree_sha256": tree, "unpacked_size": unpacked,
        "min_ram_gib": 0, "requires": ["cuda"], "rank": 0, "status": "measured", "default": False,
        "platforms": [platform_id(platform.system(), platform.machine())],
    }  # fmt: skip
    probes_forgotten: list[str] = []
    monkeypatch.setattr(local_models, "forget_acceleration", lambda: probes_forgotten.append("forgotten"))
    # The card NVML reports can run CUDA; the backend is not installed yet, so the engines still use Vulkan.
    profile = HardwareProfile(arch=platform.machine(), memory_gib=32, cores=8, metal=False, disk_free_bytes=10**12,
                              system=platform.system(), accel="vulkan", vram_gib=12, cuda_capable=True)  # fmt: skip
    monkeypatch.setattr(local_models, "detect_hardware", lambda _models_dir: profile)
    service = local_models.LocalModelService(
        models_dir=tmp_path / "models",
        catalog=parse_catalog({"catalog_version": 1, "models": [entry]}),
        token_path=tmp_path / "hf_token",
        managed_dirs={},
        components_dir=tmp_path / "components",
        release_policy=local_models.ReleasePolicy(repo=REPO, loopback_base=releases.base),
    )
    monkeypatch.setattr(local_models, "_service", service)
    yield service, probes_forgotten


def test_a_cuda_capable_card_plans_the_accelerator_which_installs_like_a_component(
    accelerator: tuple[local_models.LocalModelService, list[str]], client: TestClient
) -> None:
    service, probes_forgotten = accelerator
    before = listing(client)
    assert before["setup_plan"] == [ACCELERATOR_ID]
    assert all(rec["model_id"] != ACCELERATOR_ID for rec in before["recommendations"].values())
    response = post(client, f"/v1/local/models/{ACCELERATOR_ID}/install")
    assert response.status_code == 202, response.text
    job = wait_job(client, response.json()["id"])
    assert job["state"] == "done" and job["result"] == "installed", job
    root = service.components_dir
    assert root is not None
    for name, data in CUDA_CONTENT.items():
        assert (root / name).read_bytes() == data
    assert probes_forgotten == ["forgotten"]  # the next listing probes the card again, with the backend in place
    installed = view(client, ACCELERATOR_ID)
    assert installed["state"] == "installed" and installed["kind"] == "accelerator"
    assert installed["in_use_by"] == ["transcription", "summary"] and not installed["active"]


def test_the_accelerator_cannot_be_removed_from_under_the_programs_that_load_it(
    accelerator: tuple[local_models.LocalModelService, list[str]], client: TestClient
) -> None:
    assert wait_job(client, post(client, f"/v1/local/models/{ACCELERATOR_ID}/install").json()["id"])["state"] == "done"
    removed = client.delete(f"/v1/local/models/{ACCELERATOR_ID}", headers=AUTH)
    assert removed.status_code == 409 and removed.json()["error"]["code"] == "model_in_use"


def test_the_component_packer_writes_an_archive_the_host_unpacks_and_checks(tmp_path: Path) -> None:
    """desktop/scripts/pack-component.py, which packs the CUDA backend in CI, against host-engine's own checks."""
    import subprocess
    import sys

    folder = tmp_path / "gpu-cuda"
    for name, data in CUDA_CONTENT.items():
        (folder / name.removeprefix("cuda/")).parent.mkdir(parents=True, exist_ok=True)
        (folder / name.removeprefix("cuda/")).write_bytes(data)
    script = Path(__file__).resolve().parents[3] / "desktop" / "scripts" / "pack-component.py"
    archive = tmp_path / "gpu-cuda-0.1.0-windows-x64.tar.gz"
    printed = subprocess.run([sys.executable, "-I", str(script), str(folder), "cuda", str(archive)],
                             check=True, capture_output=True, text=True).stdout  # fmt: skip
    numbers = json.loads(printed)
    assert numbers["sha256"] == hashlib.sha256(archive.read_bytes()).hexdigest()
    assert numbers["size"] == archive.stat().st_size
    entry = {
        "id": ACCELERATOR_ID, "process": "transcription", "kind": "accelerator", "engine": "ggml-cuda",
        "component": "cuda", "replaces": None, "repo": "test/ggml", "revision": REVISION, "version": "0.1.0",
        "release_tag": "gpu-cuda-0.1.0", "url_template": RELEASE_URL_TEMPLATE, "min_ram_gib": 0, "requires": ["cuda"],
        "rank": 0, "status": "measured", "default": False, "platforms": ["windows-x64"], **numbers,
    }  # fmt: skip
    model = parse_catalog({"catalog_version": 1, "models": [entry]}).models[0]
    staging = tmp_path / "staging"
    local_models.LocalModelService._unpack_component(model, archive, staging, threading.Event())
    for name, data in CUDA_CONTENT.items():
        assert (staging / name).read_bytes() == data
    # Packing the same folder again gives the same bytes.
    again = tmp_path / "again.tar.gz"
    subprocess.run([sys.executable, "-I", str(script), str(folder), "cuda", str(again)],
                   check=True, capture_output=True)  # fmt: skip
    assert again.read_bytes() == archive.read_bytes()
