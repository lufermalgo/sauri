# Third-party notices

Sauri ships for three platforms, and each package redistributes the components below:

- **macOS** (Apple silicon): `Sauri.app` in a `.dmg` and a `.zip`, built by `make package`.
- **Windows** (x64): the per-user NSIS installer `Sauri-<version>-win-x64.exe`, built by
  `desktop/scripts/package-windows.sh` from the runtime of `desktop/scripts/build-runtime-windows.sh`.
- **Linux** (x64): `Sauri-<version>-linux-amd64.deb` and `Sauri-<version>-linux-x86_64.AppImage`, built by
  `desktop/scripts/package-linux.sh` and `desktop/scripts/package-appimage.mjs` from the runtime of
  `desktop/scripts/build-runtime-linux.sh`.

The Chrome extension is published separately on the Chrome Web Store as `sauri-extension.zip`, built by
`npm run build -w extension`; its bundled JavaScript is listed under "Chrome extension" below.

Some parts are not inside any package and are downloaded later, each pinned by SHA-256: see "Downloadable
components" and "Models" below.

Each license was read from the component's own license file (copied into the app from the exact source that was
built or installed) or from its project page; nothing here is assumed. Inside the macOS app, the license texts are in
`Contents/Resources/runtime/licenses/` (native tools), `Contents/Resources/runtime/python/lib/python3.11/LICENSE.txt`
(CPython), each Python package's `*.dist-info` folder under `Contents/Resources/runtime/components/`, and
`Contents/Resources/LICENSE.electron.txt` and `LICENSES.chromium.html` (Electron and Chromium). On Windows and Linux
the runtime sits in the app's `resources/runtime/` folder, with the native tools' license texts in
`resources/runtime/licenses/` and each Python package's in its `*.dist-info` folder under
`resources/runtime/components/`.

Sauri's own code is not covered by this file.

## macOS: native components in the app

| Component | Version | License | Source | How it is shipped |
|---|---|---|---|---|
| Electron | 44.10.2 | MIT | https://github.com/electron/electron | App shell (`Sauri.app/Contents/Frameworks`). Chromium and its bundled libraries (FFmpeg among them) are listed in `LICENSES.chromium.html`. |
| CPython (python-build-standalone) | 3.11.18+20261026 | PSF-2.0 (plus the third-party licenses listed in CPython's `LICENSE.txt`) | https://github.com/astral-sh/python-build-standalone/releases/tag/20261026 | `runtime/python`. Built against libedit, not GNU readline; `_gdbm` is not built (python-build-standalone documentation), so no GPL code. |
| PostgreSQL | 16.16 | PostgreSQL License | https://ftp.postgresql.org/pub/source/v16.16/postgresql-16.16.tar.bz2 | `runtime/pg`, built from source (`--without-icu --without-readline --disable-rpath`). |
| FFmpeg (`ffmpeg`, `ffprobe`) | 9.0.2 | LGPL-2.1-or-later (built without `--enable-gpl` and without `--enable-nonfree`) | https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz | `runtime/bin`, separate executables. See "FFmpeg source" below. |
| libopus | 1.6.1 | BSD-3-Clause | https://downloads.xiph.org/releases/opus/opus-1.6.1.tar.gz | Linked statically into `ffmpeg`. |
| whisper.cpp (`whisper-cli`, `whisper-vad-speech-segments`) | v1.9.5 (commit d1be6fde11ac6e0407606b4e42fe72d34add8037) | MIT | https://github.com/ggml-org/whisper.cpp | `runtime/bin`. |
| llama.cpp (`llama-server`) | commit af76639f728c69c74c873cc45f038aaa17afd09e | MIT | https://github.com/ggml-org/llama.cpp | `runtime/bin`. |
| FluidAudio (`fluidaudiocli`) | commit 16780f04d2ece24f67d0fc00efccd0296491c1a8 | Apache-2.0 | https://github.com/FluidInference/FluidAudio | `runtime/bin`. Compiled-in parts listed in FluidAudio's `ThirdPartyLicenses/` at that commit: NemoTextProcessing (text-processing-rs v0.3.0, Apache-2.0), VBx (Apache-2.0) and fastcluster (BSD-2-Clause, notice below). |

FluidAudio's LuxTTS lexicon bundle (`FluidAudio_LuxTtsG2pResources.bundle`) is **not** shipped: it is espeak-ng output
(GPL-3.0-or-later) and CC-BY-SA-4.0 word lists, outside FluidAudio's Apache-2.0
(`ThirdPartyLicenses/LuxTtsEnglishG2P-LICENSE.md`). Sauri does not use text-to-speech, and transcription with
`fluidaudiocli transcribe` was checked to work without it.

### FFmpeg source (all platforms)

The `ffmpeg` and `ffprobe` programs on every platform were built from the unmodified FFmpeg 9.0.2 release:

- Source: https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz
- SHA-256: `8c3850283eb25fa026482078a04051e0be17347b09ef81a0849bec15a96e002e`
- Release signature key: `FCF986EA15E6E293A5644F10B4322F04D67658D8`
- Build recipes (the exact `configure` options, static libopus 1.6.1, no GPL and no nonfree parts): macOS,
  `build_ffmpeg` in `desktop/scripts/build-runtime.sh`; Linux, `build_ffmpeg` in `desktop/scripts/build-runtime-linux.sh`;
  Windows, `desktop/scripts/build-ffmpeg-windows.sh`. `ffmpeg -buildconf` prints the options of the shipped binary.
- Windows and Linux use the same component list: `--disable-everything --disable-autodetect --disable-doc
  --disable-debug --disable-ffplay --disable-shared --enable-static --enable-ffmpeg --enable-ffprobe --enable-libopus
  --enable-network`, the protocols `file,pipe,http,tcp`, the demuxers `matroska,mov,ogg,wav,mp3,aac,flac`, the muxers
  `wav,mjpeg,ogg,null`, the encoders `pcm_s16le,mjpeg,libopus,wrapped_avframe`, and a short list of decoders, parsers
  and filters. Windows adds `--target-os=mingw32 --cross-prefix=x86_64-w64-mingw32- --extra-ldflags=-static
  --enable-w32threads`; Linux adds `--enable-zlib`. Both build scripts stop if `--enable-gpl` is set, and the Linux
  one also if `--enable-nonfree` is.
- The license files (`COPYING.LGPLv2.1`, `COPYING.LGPLv3`, `LICENSE.md`) and a `SOURCE` file with the URL and
  SHA-256 above are copied to `runtime/licenses/ffmpeg/`, and libopus's `COPYING` to `runtime/licenses/opus/`.

To obtain the source, download the tarball above and check its SHA-256.

### fastcluster (compiled into `fluidaudiocli`)

Copyright:
  * Until package version 1.1.23: © 2011 Daniel Müllner <https://danifold.net>
  * All changes from version 1.1.24 on: © Google Inc. <https://www.google.com>
All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

  * Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
  * Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

## Windows: native components in the app

The same source versions as macOS where both build the same tool. Built on a GitHub `windows-latest` machine
(`.github/workflows/package-windows.yml`); every download is checked against the SHA-256 pinned in the build script.

| Component | Version | License | Source | How it is shipped |
|---|---|---|---|---|
| Electron | 44.10.2 | MIT | https://github.com/electron/electron | App shell (`Sauri.exe` and its folder). Chromium and its bundled libraries are listed in `LICENSES.chromium.html`, which comes with Electron. |
| NSIS (installer stub, from electron-builder 26.18.1's default toolset `nsis-3.0.4.1` and `nsis-resources-3.4.1`) | 3.0.4.1 | zlib/libpng license; NSIS's compression modules: zlib (zlib/libpng), bzip2 (bzip2 license), LZMA (CPL-1.0 with a linking exception) | https://nsis.sourceforge.io/License | The installer `Sauri-<version>-win-x64.exe` (also what the updater downloads). |
| CPython (python-build-standalone, `x86_64-pc-windows-msvc`) | 3.11.18+20261026 | PSF-2.0 (plus the third-party licenses listed in CPython's `LICENSE.txt`) | https://github.com/astral-sh/python-build-standalone/releases/tag/20261026 | `runtime/python`, without headers, the test suite, IDLE and Tcl/Tk. |
| PostgreSQL (EnterpriseDB Windows binaries) | 16.16 (`postgresql-16.16-1-windows-x64-binaries.zip`) | PostgreSQL License; the DLLs that come with EDB's binaries keep their own licenses, listed in EDB's `commandlinetools_3rd_party_licenses.txt` | https://get.enterprisedb.com/postgresql/postgresql-16.16-1-windows-x64-binaries.zip | `runtime/pg`: the server, the client tools the app runs and their DLLs; no pgAdmin, StackBuilder, PL/Perl, PL/Python or PL/Tcl. `server_license.txt` and `commandlinetools_3rd_party_licenses.txt` are copied to `runtime/licenses/postgresql/`. |
| FFmpeg (`ffmpeg.exe`, `ffprobe.exe`) | 9.0.2 | LGPL-2.1-or-later (built without `--enable-gpl` and without `--enable-nonfree`) | https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz | `runtime/bin`, separate executables, cross-compiled with MinGW-w64 and linked statically by `desktop/scripts/build-ffmpeg-windows.sh`. See "FFmpeg source" below. |
| libopus | 1.6.1 | BSD-3-Clause | https://downloads.xiph.org/releases/opus/opus-1.6.1.tar.gz | Linked statically into `ffmpeg.exe`. |
| whisper.cpp (`whisper-cli`, `whisper-vad-speech-segments`, ggml) | v1.9.5 (commit d1be6fde11ac6e0407606b4e42fe72d34add8037) | MIT | https://github.com/ggml-org/whisper.cpp | `runtime/bin/whisper`, with ggml's CPU backends (one per CPU variant) and Vulkan backend as separate DLLs (`GGML_BACKEND_DL`). The CUDA backend is a separate download (below). |
| llama.cpp (`llama-server`, ggml) | commit af76639f728c69c74c873cc45f038aaa17afd09e | MIT | https://github.com/ggml-org/llama.cpp | `runtime/bin/llama`, with the same CPU and Vulkan backends as whisper.cpp. |
| Microsoft Visual C++ runtime (`msvcp140.dll`, `vcruntime140.dll`, `vcruntime140_1.dll`; `msvcp140_1.dll` and `msvcp140_2.dll` next to `python.exe`) | The newest `Microsoft.VC143.CRT` of Visual Studio 2022 on the build machine | Distributable code under the Microsoft Visual Studio license terms | https://visualstudio.microsoft.com/license-terms/ | Copied next to `runtime/pg/bin`, `runtime/bin/whisper`, `runtime/bin/llama` and `runtime/python` (app-local deployment), because a clean Windows may not have it. |

electron-builder also puts its `elevate.exe` helper into the installer and into `resources/` (its default for NSIS
targets).

Not shipped on Windows: the Vulkan loader (`vulkan-1.dll`) and `nvcuda.dll` come from the graphics driver. The Vulkan
SDK is used only to build ggml's Vulkan backend. Nothing from FluidAudio, Core ML or Senko's PyTorch code is in the
Windows package.

## Linux: native components in the app

The same source versions as macOS (`build-runtime-linux.sh` reads the PostgreSQL, opus, FFmpeg and whisper.cpp pins
from `build-runtime.sh`), built on Ubuntu 22.04 (`.github/workflows/package-linux.yml`). The `.deb` and the AppImage
carry the same app; the AppImage adds the parts at the end of the table.

| Component | Version | License | Source | How it is shipped |
|---|---|---|---|---|
| Electron | 44.10.2 | MIT | https://github.com/electron/electron | App shell (`/opt/Sauri` in the `.deb`). Chromium and its bundled libraries are listed in `LICENSES.chromium.html`, which comes with Electron. The `.deb` depends on the system's GTK, NSS, libsecret, `libvulkan1` and other desktop libraries instead of shipping them. |
| CPython (python-build-standalone, `x86_64-unknown-linux-gnu`) | 3.11.18+20261026 | PSF-2.0 (plus the third-party licenses listed in CPython's `LICENSE.txt`) | https://github.com/astral-sh/python-build-standalone/releases/tag/20261026 | `runtime/python`. Linux builds link against libedit, not GNU readline, and `_gdbm` is not built (python-build-standalone documentation), so no GPL code. |
| PostgreSQL | 16.16 | PostgreSQL License | https://ftp.postgresql.org/pub/source/v16.16/postgresql-16.16.tar.bz2 | `runtime/pg`, built from source (`--without-icu --without-readline --disable-rpath --without-openssl --without-gssapi --without-ldap`). |
| FFmpeg (`ffmpeg`, `ffprobe`) | 9.0.2 | LGPL-2.1-or-later (built without `--enable-gpl` and without `--enable-nonfree`) | https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz | `runtime/bin`, separate executables. Built with `--enable-zlib` against the system's zlib, which is not shipped. See "FFmpeg source" below. |
| libopus | 1.6.1 | BSD-3-Clause | https://downloads.xiph.org/releases/opus/opus-1.6.1.tar.gz | Linked statically into `ffmpeg`. |
| whisper.cpp (`whisper-cli`, `whisper-vad-speech-segments`, ggml) | v1.9.5 (commit d1be6fde11ac6e0407606b4e42fe72d34add8037) | MIT | https://github.com/ggml-org/whisper.cpp | `runtime/bin/whisper`, with ggml's CPU backends and Vulkan backend as separate libraries (`GGML_BACKEND_DL`). No CUDA backend in the release build. |
| llama.cpp (`llama-server`, ggml) | commit af76639f728c69c74c873cc45f038aaa17afd09e | MIT | https://github.com/ggml-org/llama.cpp | `runtime/bin/llama`, with the same CPU and Vulkan backends. |
| AppImage only: type2-runtime (the AppImage's own start-up program) | 20251108, from electron-builder's AppImage toolset 1.0.3 (`appimage-tools-runtime-20251108.tar.gz`, pinned by SHA-256 inside electron-builder 26.18.1) | MIT | https://github.com/AppImage/type2-runtime/tree/20251108 | The first part of the `.AppImage` file. Unmodified release binary. |
| AppImage only: libfuse, inside type2-runtime | 3.15.0, modified by type2-runtime's `patches/libfuse/mount.c.diff` | LGPL-2.1 (`lib/`) | https://github.com/libfuse/libfuse/releases/download/fuse-3.15.0/fuse-3.15.0.tar.xz | Linked statically into type2-runtime. Complete source and build scripts: the type2-runtime tag above. |
| AppImage only: squashfuse, inside type2-runtime | 0.5.2 | BSD-2-Clause | https://github.com/vasi/squashfuse/archive/0.5.2.tar.gz | Linked statically into type2-runtime. |
| AppImage only: musl, zstd, zlib and mimalloc, inside type2-runtime | musl 1.2.5, zstd 1.5.6, zlib 1.3.1, mimalloc 2.1.7 (Alpine Linux 3.21 packages) | musl: MIT; zstd: BSD-3-Clause; zlib: Zlib; mimalloc: MIT | https://pkgs.alpinelinux.org/packages?branch=v3.21 | Linked statically into type2-runtime. Versions as listed in electron-builder-binaries' `packages/appimage/assets/runtime-licenses.tsv` for type2-runtime 20251108. |
| AppImage only: `secret-tool` and `libsecret-1.so.0` | The Ubuntu 22.04 `libsecret-tools` and `libsecret-1-0` packages of the build machine | LGPL-2.1 | https://gitlab.gnome.org/GNOME/libsecret | `runtime/bin/secret-tool` and `runtime/lib/libsecret-1.so.0` (an AppImage cannot depend on the system's `libsecret-tools`). The Debian `copyright` files of both packages are copied to `runtime/licenses/libsecret/`. |

The Vulkan loader is not shipped on Linux: the app uses the system's `libvulkan.so.1` (the `.deb` depends on
`libvulkan1`). The LunarG Vulkan SDK is used only at build time.

The AppImage also carries the libraries that electron-builder's AppImage toolset 1.0.3 copies into `usr/lib` (copied
from its Ubuntu 18.04 build image by its `build-appimage.sh`): `libXss.so.1`, `libXtst.so.6`, `libnotify.so.4`,
`libgconf-2.so.4`, `libappindicator.so.1` (from `libappindicator3`) and `libindicator.so.7` (from `libindicator3`).
Their licenses are those of the Ubuntu 18.04 packages they come from.

## Python packages in the app (all platforms)

Installed with `uv pip install --target` from the pinned files in `desktop/requirements/`. License names come from
each package's metadata and were checked against its license file in `*.dist-info`. The "Notes" column lists the
components that carry the package.

Windows and Linux install the same packages at the same versions: their locks in `desktop/requirements/windows/` and
`desktop/requirements/linux/` are resolved for those platforms and constrained to the macOS versions, and the core
uses the shared `desktop/requirements/core.txt`. The one difference in the app itself: `uvloop` is not installed on
Windows (`core.txt` marks it `sys_platform != 'win32'`, and the Windows engine locks leave it out). The speaker
component differs per platform; see "Downloadable components".

| Package | Version | License | Source | Notes |
|---|---|---|---|---|
| alembic | 1.20.1 | MIT | https://alembic.sqlalchemy.org | core |
| annotated-doc | 0.0.6 | MIT | https://github.com/fastapi/annotated-doc | asr-engine, core, host-engine, llm-engine |
| annotated-types | 0.8.0 | MIT | https://github.com/annotated-types/annotated-types | asr-engine, core, host-engine, llm-engine |
| anyio | 4.16.0 | MIT | https://github.com/agronholm/anyio | asr-engine, core, host-engine, llm-engine |
| argon2-cffi | 25.1.0 | MIT | https://github.com/hynek/argon2-cffi | core |
| argon2-cffi-bindings | 26.2.0 | MIT | https://github.com/hynek/argon2-cffi-bindings | core |
| asyncpg | 0.32.0 | Apache-2.0 | https://github.com/MagicStack/asyncpg | core |
| certifi | 2026.10.23 | MPL-2.0 | https://github.com/certifi/python-certifi | asr-engine, core, host-engine, llm-engine; MPL-2.0 (file-level copyleft; shipped unmodified, source at the URL) |
| cffi | 2.1.1 | MIT-0 | https://github.com/python-cffi/cffi | core |
| click | 8.5.1 | BSD-3-Clause | https://github.com/pallets/click/ | asr-engine, core, host-engine, llm-engine |
| fastapi | 0.163.0 | MIT | https://github.com/fastapi/fastapi | asr-engine, core, llm-engine |
| fastapi | 0.163.1 | MIT | https://github.com/fastapi/fastapi | host-engine |
| greenlet | 3.5.6 | MIT AND PSF-2.0 | https://greenlet.readthedocs.io | core |
| h11 | 0.16.0 | MIT | https://github.com/python-hyper/h11 | asr-engine, core, host-engine, llm-engine |
| httpcore | 1.0.9 | BSD-3-Clause | https://www.encode.io/httpcore/ | asr-engine, core, host-engine, llm-engine |
| httptools | 0.9.0 | MIT | https://github.com/MagicStack/httptools | asr-engine, core, host-engine, llm-engine |
| httpx | 0.28.1 | BSD-3-Clause | https://github.com/encode/httpx | asr-engine, core, host-engine, llm-engine |
| idna | 3.20 | BSD-3-Clause | https://github.com/kjd/idna | asr-engine, core, host-engine, llm-engine |
| Mako | 1.4.3 | MIT | https://www.makotemplates.org/ | core |
| MarkupSafe | 3.0.4 | BSD-3-Clause | https://github.com/pallets/markupsafe/ | core |
| opentelemetry-api | 1.45.2 | Apache-2.0 | https://github.com/open-telemetry/opentelemetry-python/tree/main/opentelemetry-api | asr-engine, core, host-engine, llm-engine |
| pycparser | 3.12 | BSD-3-Clause | https://github.com/eliben/pycparser | core |
| pydantic | 2.14.3 | MIT | https://github.com/pydantic/pydantic | asr-engine, core, host-engine, llm-engine |
| pydantic_core | 2.50.4 | MIT | https://github.com/pydantic | asr-engine, core, host-engine, llm-engine |
| PyJWT | 2.15.1 | MIT | https://github.com/jpadilla/pyjwt | core |
| python-dotenv | 1.2.4 | BSD-3-Clause | https://github.com/theskumar/python-dotenv | asr-engine, core, host-engine, llm-engine |
| python-multipart | 0.0.33 | Apache-2.0 | https://github.com/Kludex/python-multipart | core |
| PyYAML | 6.0.3 | MIT | https://github.com/yaml/pyyaml | asr-engine, core, host-engine, llm-engine |
| SQLAlchemy | 2.1.8 | MIT | https://www.sqlalchemy.org | core |
| starlette | 1.10.0 | BSD-3-Clause | https://github.com/Kludex/starlette | asr-engine, core, host-engine, llm-engine |
| typing-inspection | 0.4.5 | MIT | https://github.com/pydantic/typing-inspection | asr-engine, core, host-engine, llm-engine |
| typing_extensions | 4.16.0 | PSF-2.0 | https://github.com/python/typing_extensions | asr-engine, core, host-engine, llm-engine |
| uvicorn | 0.54.0 | BSD-3-Clause | https://uvicorn.dev/ | asr-engine, core, host-engine, llm-engine |
| uvloop | 0.23.0 | MIT OR Apache-2.0 | https://github.com/MagicStack/uvloop | asr-engine, core, host-engine, llm-engine |
| watchfiles | 1.3.0 | MIT | https://github.com/samuelcolvin/watchfiles | asr-engine, core, host-engine, llm-engine |
| websockets | 17.4 | BSD-3-Clause | https://github.com/python-websockets/websockets | asr-engine, core, host-engine, llm-engine |

## Downloadable components

Not inside any package. Each is published separately as a release asset, listed in `scripts/engines/model-catalog.json`
with its SHA-256, and downloaded by the app when needed (decision D-006 in `rules/DECISIONS.md`).

### macOS speaker runtime (`diar-runtime`, `components/diar`)

Not inside the `.dmg` or `.zip`; downloaded during setup. It carries the web-service packages of the app table above
that `desktop/requirements/diar.txt` pins, plus these:

| Package | Version | License | Source | Notes |
|---|---|---|---|---|
| attrs | 26.1.0 | MIT | https://github.com/python-attrs/attrs |  |
| cattrs | 26.2.1 | MIT | https://catt.rs |  |
| cloudpickle | 3.1.2 | BSD-3-Clause | https://github.com/cloudpipe/cloudpickle |  |
| colour-science | 0.4.7 | BSD-3-Clause | https://www.colour-science.org |  |
| coremltools | 9.0 | BSD-3-Clause | https://github.com/apple/coremltools |  |
| hdbscan | 0.8.44 | BSD-3-Clause | http://github.com/scikit-learn-contrib/hdbscan |  |
| joblib | 1.6.0 | BSD-3-Clause | https://joblib.readthedocs.io |  |
| llvmlite | 0.50.0 | BSD-2-Clause AND Apache-2.0 WITH LLVM-exception | https://github.com/numba/llvmlite | bundles LLVM (Apache-2.0 WITH LLVM-exception) |
| mpmath | 1.3.0 | BSD-3-Clause | https://github.com/fredrik-johansson/mpmath |  |
| narwhals | 2.28.0 | MIT | https://github.com/narwhals-dev/narwhals |  |
| numba | 0.68.1 | BSD-2-Clause | https://numba.pydata.org |  |
| numpy | 2.4.6 | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 | https://numpy.org |  |
| packaging | 26.3 | Apache-2.0 OR BSD-2-Clause | https://github.com/pypa/packaging |  |
| protobuf | 7.36.2 | BSD-3-Clause | https://developers.google.com/protocol-buffers/ |  |
| psutil | 7.2.2 | BSD-3-Clause | https://github.com/giampaolo/psutil |  |
| pyaml | 26.7.0 | WTFPL | https://github.com/mk-fg/pretty-yaml | permissive (WTFPL) |
| pynndescent | 0.7.0 | BSD-2-Clause | http://github.com/lmcinnes/pynndescent |  |
| scikit-learn | 1.9.1 | BSD-3-Clause | https://scikit-learn.org | bundles libomp (Apache-2.0 WITH LLVM-exception) |
| scipy | 1.17.1 | BSD-3-Clause | https://scipy.org/ | bundles libgfortran/libgcc_s (GPL-3.0-or-later WITH GCC-exception-3.1) and libquadmath (LGPL-2.1-or-later) as separate dylibs |
| senko | 0.1.0 | MIT | https://github.com/narcotic-sh/senko | bundles model weights: pyannote segmentation-3.0 (MIT, gated on Hugging Face) and CAM++ (Apache-2.0) |
| soundfile | 0.14.0 | BSD-3-Clause | https://github.com/bastibe/python-soundfile | bundles libsndfile (LGPL-2.1-or-later) as a separate dylib |
| sympy | 1.14.0 | BSD-3-Clause | https://github.com/sympy/sympy |  |
| termcolor | 3.3.0 | MIT | https://github.com/termcolor/termcolor |  |
| threadpoolctl | 3.8.0 | BSD-3-Clause | https://github.com/joblib/threadpoolctl |  |
| tqdm | 4.70.1 | MPL-2.0 AND MIT | https://tqdm.github.io | MPL-2.0 part shipped unmodified |
| umap-learn | 0.6.0 | BSD-3-Clause | http://github.com/lmcinnes/umap |  |

Senko also ships CoreML and PyTorch weights: pyannote `segmentation-3.0` (MIT; https://huggingface.co/pyannote/segmentation-3.0)
and CAM++ `speech_campplus_sv_zh_en_16k-common_advanced` (Apache-2.0; listed in Senko's `THIRD_PARTY_LICENSES`).

### Windows and Linux speaker runtime (`diar-runtime-windows-x64`, `diar-runtime-linux-x64`, `components/diar`)

Not inside the installer, the `.deb` or the AppImage (the package scripts stop if it is there); downloaded on first
use. It runs Senko's pipeline on ONNX Runtime on the CPU, without torch and without the `senko` package
(`backend/diar-engine/onnx_diarizer`, decision D-009). It is installed from `desktop/requirements/{windows,linux}/diar.txt`
and carries, at the versions of the app table above: annotated-doc, annotated-types, anyio, certifi, click,
fastapi 0.163.0, h11, httpcore, httptools, httpx, idna, opentelemetry-api, pydantic, pydantic_core, python-dotenv,
PyYAML, starlette, typing-inspection, typing_extensions, uvicorn, watchfiles, websockets, and `uvloop` on Linux only. At the versions of the macOS speaker table: cloudpickle, hdbscan, joblib, llvmlite, narwhals, numba, numpy, packaging, protobuf, pynndescent,
scikit-learn, scipy, threadpoolctl, tqdm and umap-learn. The native libraries that wheels bundle differ per platform;
each package's license files are in its `*.dist-info` folder. It does not carry attrs, cattrs, cffi, colour-science,
coremltools, mpmath, psutil, pyaml, pycparser, senko, soundfile, sympy or termcolor. It adds:

| Package | Version | License | Source | Notes |
|---|---|---|---|---|
| onnxruntime | 1.32.0 | MIT | https://github.com/microsoft/onnxruntime | Windows and Linux; runs the two speaker models on the CPU. |
| flatbuffers | 25.12.19 | Apache-2.0 | https://github.com/google/flatbuffers | Windows and Linux; a dependency of onnxruntime. |
| colorama | 0.4.6 | BSD-3-Clause | https://github.com/tartley/colorama | Windows only. |

It also ships two model files in `components/diar/sauri-onnx-models/`, exported to ONNX (opset 17) from the weights
in Senko's repository at commit 1bcb09041bfa170b4a5a4b0af92f66eff76204d5 by `backend/diar-engine/tools/export_onnx.py`,
and checked against the SHA-256 pinned in `backend/diar-engine/onnx_diarizer/models.json`:

| File | Derived from | License | Source | Change made |
|---|---|---|---|---|
| `pyannote-segmentation-3.0.onnx` | pyannote `segmentation-3.0` | MIT | https://huggingface.co/pyannote/segmentation-3.0 | Converted from PyTorch to ONNX; weights not changed. |
| `campplus-sv-zh-en-16k-common-advanced.onnx` | CAM++ `speech_campplus_sv_zh_en_16k-common_advanced` (3D-Speaker) | Apache-2.0 | https://modelscope.cn/models/iic/speech_campplus_sv_zh_en_16k-common_advanced | Converted from PyTorch to ONNX, from the Core ML friendly variant Senko uses (`CAMPPlusCoreML`); weights not changed. |

Both licenses are as listed in Senko's `LICENSE` (MIT) and `THIRD_PARTY_LICENSES` at that commit.

### Windows CUDA accelerator (`gpu-cuda-windows-x64`, `components\cuda`)

Built by the `cuda` piece of `desktop/scripts/build-runtime-windows.sh` and packed by `.github/workflows/package-windows.yml`
as `gpu-cuda-<version>-windows-x64.tar.gz` (version 0.1.0 in the workflow). Not in the catalog until the asset is
published (decision D-012); the app offers it only to machines with an NVIDIA card and driver that can run it.

| Component | Version | License | Source | How it is shipped |
|---|---|---|---|---|
| whisper.cpp CUDA backend (`whisper\ggml-cuda.dll`) | v1.9.5 (commit d1be6fde11ac6e0407606b4e42fe72d34add8037) | MIT | https://github.com/ggml-org/whisper.cpp | Built with `-DGGML_CUDA=ON` for the architectures `61-real;75-real;86-real;89-real;120`. |
| llama.cpp CUDA backend (`llama\ggml-cuda.dll`) | commit af76639f728c69c74c873cc45f038aaa17afd09e | MIT | https://github.com/ggml-org/llama.cpp | Same build options. |
| NVIDIA CUDA C++ Core Libraries (CCCL), compiled into both `ggml-cuda.dll` | v3.4.3 | Thrust: Apache-2.0 (with the exceptions listed in its `LICENSE`); libcu++: Apache-2.0 WITH LLVM-exception | https://github.com/NVIDIA/cccl/tree/v3.4.3 | Header libraries, fetched by ggml's CMake at that tag (`GGML_CUDA_CCCL_VERSION`). |
| NVIDIA CUDA runtime (`cudart64_12.dll`) | 12.8.90 (CUDA 12.8.1, `cuda_cudart-windows-x86_64-12.8.90-archive.zip`) | NVIDIA CUDA Toolkit End User License Agreement (redistributable under Attachment A) | https://docs.nvidia.com/cuda/eula/ | Unmodified, from NVIDIA's redistributable archive pinned by SHA-256. |
| NVIDIA cuBLAS and cuBLASLt (`cublas64_12.dll`, `cublasLt64_12.dll`) | 12.8.4.1 (`libcublas-windows-x86_64-12.8.4.1-archive.zip`) | NVIDIA CUDA Toolkit End User License Agreement (redistributable under Attachment A) | https://docs.nvidia.com/cuda/eula/ | Unmodified, from NVIDIA's redistributable archive pinned by SHA-256. |

The license files at the root of NVIDIA's archives are copied to the component's `licenses\` folder. The rest of the
CUDA Toolkit (nvcc, NVRTC, NVTX and the profiler API headers) is used only to build and is not shipped. No CUDA
component exists for Linux or macOS.

## Code adapted from other projects (all platforms)

The backend sources shipped in `app-sources/` include `backend/diar-engine/onnx_diarizer/`, which runs on Windows
and Linux:

| File | Taken from | License | Source |
|---|---|---|---|
| `clustering.py` | Copied unchanged from Senko's `senko/cluster/cluster_cpu.py` at commit 1bcb09041bfa170b4a5a4b0af92f66eff76204d5, itself adapted from 3D-Speaker's `speakerlab/process/cluster.py` | MIT (Senko); Apache-2.0 (3D-Speaker) | https://github.com/narcotic-sh/senko, https://github.com/modelscope/3D-Speaker |
| `conf/spectral.yaml`, `conf/umap_hdbscan.yaml` | Adapted from 3D-Speaker's `egs/3dspeaker/speaker-diarization/conf/diar.yaml` | Apache-2.0 | https://github.com/modelscope/3D-Speaker |
| `features.py` | A numpy port of Senko's C++ filterbank extractor (`senko/fbank_extractor`) | MIT (Senko) | https://github.com/narcotic-sh/senko |

## Portal (JavaScript bundled into `portal/assets`, all platforms)

| Package | Version | License | Source |
|---|---|---|---|
| react | 18.3.1 | MIT | https://github.com/facebook/react |
| react-dom | 18.3.1 | MIT | https://github.com/facebook/react |
| scheduler | 0.23.2 | MIT | https://github.com/facebook/react |
| loose-envify | 1.4.0 | MIT | https://github.com/zertosh/loose-envify |
| js-tokens | 4.0.0 | MIT | https://github.com/lydell/js-tokens |
| use-sync-external-store | 1.7.0 | MIT | https://github.com/facebook/react |
| i18next | 26.7.2 | MIT | https://github.com/i18next/i18next |
| react-i18next | 17.1.13 | MIT | https://github.com/i18next/react-i18next |
| html-parse-stringify | 4.0.1 | MIT | https://github.com/i18next/html-parse-stringify |
| @babel/runtime | 7.29.7 | MIT | https://github.com/babel/babel |
| lucide-react | 1.66.0 | ISC | https://github.com/lucide-icons/lucide |

## Chrome extension (JavaScript bundled into `sauri-extension.zip`)

The packages the extension's runtime code imports (`extension/package.json` dependencies and what they pull in), as
found in the built bundle. Licenses from each package's `package.json`.

| Package | Version | License | Source |
|---|---|---|---|
| react | 18.3.1 | MIT | https://github.com/facebook/react |
| react-dom | 18.3.1 | MIT | https://github.com/facebook/react |
| scheduler | 0.23.2 | MIT | https://github.com/facebook/react |
| use-sync-external-store | 1.7.0 | MIT | https://github.com/facebook/react |
| i18next | 26.7.2 | MIT | https://github.com/i18next/i18next |
| react-i18next | 17.1.13 | MIT | https://github.com/i18next/react-i18next |
| html-parse-stringify | 4.0.1 | MIT | https://github.com/i18next/html-parse-stringify |
| lucide | 1.66.0 | ISC | https://github.com/lucide-icons/lucide |
| lucide-react | 1.66.0 | ISC | https://github.com/lucide-icons/lucide |

## Models: downloaded by the user, not redistributed

Apart from the speaker models inside the speaker runtime components (above), Sauri does not ship any model. The user
downloads the models below from Hugging Face during setup; each download is checked
against the SHA-256 pinned in `scripts/engines/model-catalog.json`. Licenses as declared on each model card
(checked on 2026-11-18):

| Model (catalog id) | Hugging Face repository | License | Notes |
|---|---|---|---|
| whisper-large-v3-turbo-q5_0, whisper-small-q5_1 | ggerganov/whisper.cpp | MIT | GGML conversions of OpenAI Whisper. |
| silero-vad-v6.2.0 | ggml-org/whisper-vad | MIT | GGML conversion of Silero VAD. |
| parakeet-tdt-0.6b-v3-ultra-coreml | FluidInference/parakeet-ultra-coreml | CC-BY-4.0 | macOS only (catalog `platforms`). Core ML conversion of moondream/parakeet-ultra (CC-BY-4.0), a post-training of nvidia/parakeet-tdt-0.6b-v3 (CC-BY-4.0). Attribution is required; the portal shows it from the catalog. |
| qwen3.5-9b-q4_k_m | unsloth/Qwen3.5-9B-GGUF | Apache-2.0 | Quantization of Qwen/Qwen3.5-9B (Apache-2.0). |
| qwen3.5-4b-q4_k_m | unsloth/Qwen3.5-4B-GGUF | Apache-2.0 | Quantization of Qwen/Qwen3.5-4B. |
