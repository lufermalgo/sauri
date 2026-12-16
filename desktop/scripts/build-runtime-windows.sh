#!/usr/bin/env bash
# Build the Sauri desktop runtime for Windows x64 (Windows/Linux spec, unit W3; design D7, D8).
#
# Runs in Git Bash on a GitHub windows-latest machine (Visual Studio 2022 and CMake come with it). ffmpeg is
# cross-compiled on Linux by build-ffmpeg-windows.sh and passed in with FFMPEG_DIR.
#
# Usage:
#   build-runtime-windows.sh [PIECE ...]   pieces: python pg ffmpeg engines cuda components diar-models vcrt manifest
#                                          (default: all but cuda)
#   build-runtime-windows.sh --lock        regenerate desktop/requirements/windows/*.txt (any OS with uv)
#
# Environment:
#   SAURI_RUNTIME_DIR   output folder (default desktop/runtime-windows)
#   SAURI_RUNTIME_WORK  downloads and build folders (default $RUNNER_TEMP/sauri-runtime-build or ~/.cache/…)
#   FFMPEG_DIR          folder with ffmpeg.exe, ffprobe.exe and licenses/ from build-ffmpeg-windows.sh
#   VULKAN_SDK          set by the Vulkan SDK installer; needed by `engines`
#   SAURI_DIAR_MODELS_DIR  the two ONNX speaker models exported on Linux (CI job diar-models); needed by `diar-models`
#   (the `cuda` piece downloads its own pinned CUDA Toolkit archives)
#
# Every download is HTTPS and checked against the SHA-256 pinned below before it is used; git sources are fetched
# by commit (the same commits as the macOS runtime). whisper.cpp and llama.cpp load their backends (CPU variants,
# Vulkan, and CUDA when the component is installed) as separate libraries at start (GGML_BACKEND_DL). No torch.
set -euo pipefail
umask 022

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DESKTOP="$ROOT/desktop"
OUT="${SAURI_RUNTIME_DIR:-$DESKTOP/runtime-windows}"
WORK="${SAURI_RUNTIME_WORK:-${RUNNER_TEMP:-$HOME/.cache}/sauri-runtime-build}"
CUDA_OUT="${SAURI_CUDA_COMPONENT_DIR:-$WORK/gpu-cuda}"
# The runner hands Windows paths (D:\a\...); GNU tar and friends read "D:" as a remote host, so use POSIX form here.
if command -v cygpath >/dev/null; then
  OUT="$(cygpath -u "$OUT")"; WORK="$(cygpath -u "$WORK")"; CUDA_OUT="$(cygpath -u "$CUDA_OUT")"
fi
DOWNLOADS="$WORK/downloads"
LOCKS="$DESKTOP/requirements/windows"
HASHES="$ROOT/scripts/engines/engine-hashes.json"

# ---- Pins ---------------------------------------------------------------------------------------------
CPYTHON_VERSION="3.11.18+20261026"
CPYTHON_URL="https://github.com/astral-sh/python-build-standalone/releases/download/20261026/cpython-3.11.18%2B20261026-x86_64-pc-windows-msvc-install_only.tar.gz"
CPYTHON_SHA256="75cb501dc11c7b55c6b447c58e4910bce5b1f609f1017328b4f3a858dfaf5428"

# The same PostgreSQL release as the macOS runtime, as EnterpriseDB's Windows binaries.
PG_VERSION="16.16"
PG_URL="https://get.enterprisedb.com/postgresql/postgresql-16.16-1-windows-x64-binaries.zip"
PG_SHA256="5c0d06f3d26a929ecb36dd931409f1e51a4181355794a259b90aae8bffc57a9f"

WHISPER_VERSION="v1.9.5"
WHISPER_REPO="https://github.com/ggml-org/whisper.cpp.git"
WHISPER_COMMIT="d1be6fde11ac6e0407606b4e42fe72d34add8037"
LLAMA_REPO="https://github.com/ggml-org/llama.cpp.git"  # commit: engine-hashes.json llm.llama_cpp_commit

# Pascal (GTX 10xx) to Blackwell (RTX 50xx); PTX for the newest keeps later cards working through the driver.
CUDA_ARCHITECTURES="61-real;75-real;86-real;89-real;120"
# CUDA 12.8.1 from NVIDIA's redistributable archives (redistrib_12.8.1.json), each pinned by its SHA-256.
CUDA_REDIST="https://developer.download.nvidia.com/compute/cuda/redist"
CUDA_ARCHIVES=(
  "cuda_cudart/windows-x86_64/cuda_cudart-windows-x86_64-12.8.90-archive.zip 4a39058fd8519444a81cfc7ae055d136f48d1a31ffa41ae255b35b2edd61e13b"
  "cuda_nvcc/windows-x86_64/cuda_nvcc-windows-x86_64-12.8.93-archive.zip 9fdc70b4271ed9aad4d64cd7076a7d96ec36512d074b9995fe638de669197391"
  "cuda_nvrtc/windows-x86_64/cuda_nvrtc-windows-x86_64-12.8.93-archive.zip a63302a077f0248a743a1a7caa7dbd80d0fac56c6cfa9c41fa05fac9b7e5eda5"
  "libcublas/windows-x86_64/libcublas-windows-x86_64-12.8.4.1-archive.zip 57a470112cec7e112c95253dde8b3c7184d795dbd92b0bde77a4cb7f8c94c8aa"
  "cuda_cccl/windows-x86_64/cuda_cccl-windows-x86_64-12.8.90-archive.zip bd8548fa1ae82f92910bebc3079e14bd58c5a92aa64596d46bd610a478cb39d7"
  "cuda_nvtx/windows-x86_64/cuda_nvtx-windows-x86_64-12.8.90-archive.zip 38dbd5941537fcb359137f26fe31b4e3528c504cc2a55fa10a9baaf0ff006187"
  "cuda_profiler_api/windows-x86_64/cuda_profiler_api-windows-x86_64-12.8.90-archive.zip 0a9d628d2582bd58c78ba92827cd9613d62790924cde1178719f677fc03b6ee2"
)
# What ggml upstream builds its CUDA 12 release with (fetched by its CMake at that tag).
CCCL_VERSION="v3.4.3"

GGML_COMMON=(-DGGML_BACKEND_DL=ON -DGGML_CPU_ALL_VARIANTS=ON -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF
  -DBUILD_SHARED_LIBS=ON -DCMAKE_BUILD_TYPE=Release)
# Ninja with the MSVC environment of the job (ilammy/msvc-dev-cmd), as ggml upstream builds for Windows.
CMAKE_GENERATOR_ARGS=(-G Ninja)

COMPONENTS=(core host-engine asr-engine llm-engine diar)

# ---- Helpers ------------------------------------------------------------------------------------------
log() { printf '[build-runtime-windows %s] %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { printf '[build-runtime-windows] ERROR: %s\n' "$*" >&2; exit 1; }
# From stdin: with a Windows path (backslashes) sha256sum escapes its output with a leading backslash.
sha256_of() { sha256sum <"$1" | cut -d' ' -f1; }
PY="$OUT/python/python.exe"
rpy() { "$PY" -I -B "$@"; }
win() { cygpath -w "$1"; }

fetch() {  # fetch <url> <sha256> -> prints the verified local path
  local url="$1" expected="$2" name dest
  [[ "$url" == https://* ]] || die "refusing non-HTTPS download: $url"
  name="$(basename "${url%%\?*}")"; name="${name//%2B/+}"
  dest="$DOWNLOADS/$name"
  mkdir -p "$DOWNLOADS"
  if [[ -f "$dest" && "$(sha256_of "$dest")" == "$expected" ]]; then echo "$dest"; return; fi
  rm -f "$dest" "$dest.part"
  curl --proto '=https' --tlsv1.2 --fail --location --retry 3 --silent --show-error "$url" -o "$dest.part" >&2
  local actual; actual="$(sha256_of "$dest.part")"
  if [[ "$actual" != "$expected" ]]; then
    rm -f "$dest.part"
    die "SHA-256 mismatch for $name (expected $expected, got $actual); artifact not used"
  fi
  mv "$dest.part" "$dest"
  echo "$dest"
}

git_checkout() {  # git_checkout <https repo> <commit> <dir>
  local repo="$1" commit="$2" dir="$3"
  [[ "$repo" == https://* ]] || die "refusing non-HTTPS git remote: $repo"
  rm -rf "$dir"
  git init -q "$dir"
  git -C "$dir" remote add origin "$repo"
  git -C "$dir" -c protocol.file.allow=never fetch -q --depth 1 origin "$commit"
  git -C "$dir" checkout -q --detach FETCH_HEAD
  [[ "$(git -C "$dir" rev-parse HEAD)" == "$commit" ]] || die "$repo is not at pinned commit $commit"
}

pin() {  # pin <section> <field> from scripts/engines/engine-hashes.json
  python -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]][sys.argv[3]])' "$HASHES" "$1" "$2"
}

fresh_dir() { rm -rf "$1"; mkdir -p "$1"; }

# The runner image's Git Bash has no unzip; Python's zipfile is on every runner (pin uses it too).
unzip_to() {  # unzip_to <zip> <dir>
  python -I -B -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$(win "$1")" "$(win "$2")"
}

# ---- Pieces -------------------------------------------------------------------------------------------
build_python() {
  local tarball; tarball="$(fetch "$CPYTHON_URL" "$CPYTHON_SHA256")" || exit 1
  local tmp="$WORK/python-unpack"; fresh_dir "$tmp"
  tar -xzf "$tarball" -C "$tmp"
  [[ -f "$tmp/python/python.exe" ]] || die "unexpected CPython archive layout"
  rm -rf "$OUT/python"; mkdir -p "$OUT"; mv "$tmp/python" "$OUT/python"; rm -rf "$tmp"
  # Headers, static libraries, the test suite and IDLE are never used at run time.
  rm -rf "$OUT/python/include" "$OUT/python/libs" "$OUT/python/Lib/test" "$OUT/python/Lib/idlelib" \
    "$OUT/python/Lib/tkinter" "$OUT/python/tcl" "$OUT/python/Scripts"
  rpy -c 'import sys, ssl, sqlite3; assert sys.version_info[:2] == (3, 11); print(sys.version)'
  log "python: $CPYTHON_VERSION installed"
}

build_pg() {
  local zip; zip="$(fetch "$PG_URL" "$PG_SHA256")" || exit 1
  local tmp="$WORK/pg-unpack"; fresh_dir "$tmp"
  unzip_to "$zip" "$tmp"
  local src="$tmp/pgsql"
  [[ -f "$src/bin/postgres.exe" ]] || die "unexpected PostgreSQL archive layout"
  rm -rf "$OUT/pg"; mkdir -p "$OUT/pg/bin" "$OUT/licenses/postgresql"
  # The server and the client tools the app runs, with their libraries; no pgAdmin, StackBuilder or test tools.
  local keep=(postgres initdb pg_ctl pg_isready psql createdb pg_dump pg_restore pg_controldata pg_resetwal)
  local name
  for name in "${keep[@]}"; do cp "$src/bin/$name.exe" "$OUT/pg/bin/"; done
  for name in "$src"/bin/*.dll; do
    case "$(basename "$name")" in wx*|testplug.dll) continue ;; esac
    cp "$name" "$OUT/pg/bin/"
  done
  cp -R "$src/lib" "$OUT/pg/lib"
  find "$OUT/pg/lib" \( -name '*.lib' -o -name '*.pdb' -o -name '*.a' \) -delete
  # Sauri uses PL/pgSQL only: the Perl, Python and Tcl languages would need interpreters it does not ship.
  find "$OUT/pg/lib" \( -iname '*plperl*' -o -iname '*plpython*' -o -iname '*pltcl*' \) -delete
  rm -rf "$OUT/pg/lib/pgxs"
  cp -R "$src/share" "$OUT/pg/share"
  rm -rf "$OUT/pg/share/doc" "$OUT/pg/share/locale"
  cp "$src/server_license.txt" "$src/commandlinetools_3rd_party_licenses.txt" "$OUT/licenses/postgresql/"
  printf 'Source: %s\nSHA-256: %s\n' "$PG_URL" "$PG_SHA256" >"$OUT/licenses/postgresql/SOURCE"
  rm -rf "$tmp"
  "$OUT/pg/bin/postgres.exe" --version
  log "pg: $PG_VERSION installed"
}

# build_ggml_project <name> <repo> <commit> <dest> <targets...>: one whisper.cpp or llama.cpp build with the CPU
# variants and Vulkan; the CUDA backend comes from build_cuda.
build_ggml_project() {
  local name="$1" repo="$2" commit="$3" dest="$4"; shift 4
  local src="$WORK/$name-src" build="$WORK/$name-build"
  [[ -n "${VULKAN_SDK:-}" ]] || die "VULKAN_SDK is not set; install the pinned Vulkan SDK first"
  git_checkout "$repo" "$commit" "$src"; rm -rf "$build"
  log "$name: configuring ($commit) with CPU variants and Vulkan"
  local extra=()
  [[ "$name" == whisper ]] && extra=(-DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF -DWHISPER_SDL2=OFF
    -DWHISPER_FFMPEG=OFF -DWHISPER_CURL=OFF)
  [[ "$name" == llama ]] && extra=(-DLLAMA_OPENSSL=OFF -DLLAMA_CURL=OFF -DLLAMA_BUILD_TESTS=OFF)
  cmake -S "$src" -B "$build" "${CMAKE_GENERATOR_ARGS[@]}" "${GGML_COMMON[@]}" -DGGML_VULKAN=ON "${extra[@]}" \
    >"$WORK/$name-configure.log" 2>&1 || { tail -40 "$WORK/$name-configure.log" >&2; die "$name configure failed"; }
  local targets=() target
  for target in "$@"; do targets+=(--target "$target"); done
  log "$name: compiling ${*}"
  cmake --build "$build" --config Release -j "$(nproc)" "${targets[@]}" ggml-vulkan \
    >"$WORK/$name-build.log" 2>&1 || { tail -60 "$WORK/$name-build.log" >&2; die "$name build failed"; }
  # With GGML_BACKEND_DL the CPU variants are built by their own targets; build what is left (all DLLs).
  cmake --build "$build" --config Release -j "$(nproc)" >>"$WORK/$name-build.log" 2>&1 \
    || { tail -60 "$WORK/$name-build.log" >&2; die "$name build (libraries) failed"; }
  fresh_dir "$dest"
  local bin="$build/bin"
  for target in "$@"; do cp "$bin/$target.exe" "$dest/"; done
  cp "$bin"/*.dll "$dest/"
  mkdir -p "$OUT/licenses/$name.cpp"; cp "$src/LICENSE" "$OUT/licenses/$name.cpp/"
  ls "$dest"
}

build_engines() {
  build_ggml_project whisper "$WHISPER_REPO" "$WHISPER_COMMIT" "$OUT/bin/whisper" \
    whisper-cli whisper-vad-speech-segments
  build_ggml_project llama "$LLAMA_REPO" "$(pin llm llama_cpp_commit)" "$OUT/bin/llama" llama-server
  local help; help="$("$OUT/bin/llama/llama-server.exe" --help 2>/dev/null)" || die "llama-server --help failed"
  grep -q -- '--reasoning-budget' <<<"$help" && grep -q -- '--no-context-shift' <<<"$help" \
    || die "llama-server lacks --reasoning-budget/--no-context-shift"
  "$OUT/bin/llama/llama-server.exe" --list-devices || true
  log "engines: installed"
}

# The CUDA backend of both projects plus the CUDA runtime libraries they load: the downloadable component
# gpu-cuda-windows-x64 (design D7), installed by the app into components\cuda (DECISIONS.md#d-012).
install_cuda_toolkit() {  # prints the toolkit folder
  local cuda="$WORK/cuda-12.8" entry
  [[ -x "$cuda/bin/nvcc.exe" ]] && { echo "$cuda"; return; }
  fresh_dir "$cuda"
  for entry in "${CUDA_ARCHIVES[@]}"; do
    local rel="${entry%% *}" sha="${entry##* }" zip tmp="$WORK/cuda-unpack"
    zip="$(fetch "$CUDA_REDIST/$rel" "$sha")" || exit 1
    fresh_dir "$tmp"; unzip_to "$zip" "$tmp" || exit 1
    cp -R "$tmp"/*/. "$cuda/"
  done
  rm -rf "$WORK/cuda-unpack"
  echo "$cuda"
}

build_cuda() {
  local cuda; cuda="$(install_cuda_toolkit)" || die "CUDA Toolkit archives could not be installed"
  "$cuda/bin/nvcc.exe" --version | tail -2
  export CUDA_PATH; CUDA_PATH="$(win "$cuda")"
  fresh_dir "$CUDA_OUT"
  local name repo commit
  # SAURI_CUDA_PROJECTS lets CI build whisper.cpp and llama.cpp on two machines at once.
  for name in ${SAURI_CUDA_PROJECTS:-whisper llama}; do
    if [[ "$name" == whisper ]]; then repo="$WHISPER_REPO"; commit="$WHISPER_COMMIT"
    else repo="$LLAMA_REPO"; commit="$(pin llm llama_cpp_commit)"; fi
    local src="$WORK/$name-cuda-src" build="$WORK/$name-cuda-build"
    git_checkout "$repo" "$commit" "$src"; rm -rf "$build"
    log "cuda: building ggml-cuda for $name ($commit), architectures $CUDA_ARCHITECTURES"
    # Only the CUDA backend: the CPU variants come with the runtime (and cannot be built with GGML_CPU=OFF).
    cmake -S "$src" -B "$build" "${CMAKE_GENERATOR_ARGS[@]}" -DGGML_BACKEND_DL=ON -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF \
      -DBUILD_SHARED_LIBS=ON -DCMAKE_BUILD_TYPE=Release -DGGML_CUDA=ON -DGGML_CPU=OFF \
      "-DCMAKE_CUDA_ARCHITECTURES=$CUDA_ARCHITECTURES" "-DCMAKE_CUDA_COMPILER=$(win "$cuda/bin/nvcc.exe")" \
      "-DCUDAToolkit_ROOT=$(win "$cuda")" "-DGGML_CUDA_CCCL_VERSION=$CCCL_VERSION" -DLLAMA_CURL=OFF -DWHISPER_CURL=OFF \
      >"$WORK/$name-cuda-configure.log" 2>&1 \
      || { tail -40 "$WORK/$name-cuda-configure.log" >&2; die "$name CUDA configure failed"; }
    cmake --build "$build" --config Release -j "$(nproc)" --target ggml-cuda >"$WORK/$name-cuda-build.log" 2>&1 \
      || { tail -60 "$WORK/$name-cuda-build.log" >&2; die "$name CUDA build failed"; }
    mkdir -p "$CUDA_OUT/$name"
    cp "$build/bin/ggml-cuda.dll" "$CUDA_OUT/$name/"
  done
  local dll
  for dll in cudart64_12.dll cublas64_12.dll cublasLt64_12.dll; do
    cp "$cuda/bin/$dll" "$CUDA_OUT/" || die "missing $dll in the CUDA Toolkit"
  done
  mkdir -p "$CUDA_OUT/licenses"
  find "$cuda" -maxdepth 1 -iname 'LICENSE*' -exec cp {} "$CUDA_OUT/licenses/" \;
  ls -la "$CUDA_OUT" "$CUDA_OUT"/*/
  log "cuda: component staged in $CUDA_OUT"
}

install_ffmpeg() {
  [[ -n "${FFMPEG_DIR:-}" && -f "$FFMPEG_DIR/ffmpeg.exe" ]] || die "FFMPEG_DIR must hold ffmpeg.exe (build-ffmpeg-windows.sh)"
  mkdir -p "$OUT/bin" "$OUT/licenses"
  cp "$FFMPEG_DIR/ffmpeg.exe" "$FFMPEG_DIR/ffprobe.exe" "$OUT/bin/"
  cp -R "$FFMPEG_DIR/licenses/." "$OUT/licenses/"
  "$OUT/bin/ffmpeg.exe" -hide_banner -version | head -1
}

lock_requirements() {
  command -v uv >/dev/null || die "uv is required"
  mkdir -p "$LOCKS"
  local pair tmp="$WORK/lock"; fresh_dir "$tmp"
  for pair in host-engine:backend/host-engine/requirements-native.txt \
              asr-engine:scripts/engines/requirements-native-asr.txt \
              llm-engine:backend/llm-engine/requirements-native.txt \
              diar:backend/diar-engine/requirements-native-onnx.txt; do
    local name="${pair%%:*}" source="${pair#*:}"
    # senko is the macOS speaker pipeline (torch); the Windows one runs its models on ONNX Runtime instead.
    grep -E '^[A-Za-z0-9_.-]+==' "$DESKTOP/requirements/$name.txt" | grep -v '^senko' | sed 's/ .*//' \
      >"$tmp/$name.constraints"
    uv pip compile "$ROOT/$source" -c "$tmp/$name.constraints" --generate-hashes --python-version 3.11 \
      --python-platform x86_64-pc-windows-msvc --no-header --no-annotate --quiet -o "$tmp/$name.txt"
    { echo "# Generated by desktop/scripts/build-runtime-windows.sh --lock from $source,"
      echo "# constrained to the versions of desktop/requirements/$name.txt (the tested macOS set); do not edit."
      cat "$tmp/$name.txt"; } >"$LOCKS/$name.txt"
  done
  rm -rf "$tmp"
  grep -qi '^torch' "$LOCKS"/*.txt && die "a Windows lock contains torch"
  log "lock: wrote ${LOCKS#"$ROOT"/}/*.txt"
}

build_components() {
  command -v uv >/dev/null || die "uv is required"
  local name
  for name in "${COMPONENTS[@]}"; do
    # The core lock is the universal export of backend/uv.lock (it carries its own platform markers).
    local lock="$LOCKS/$name.txt"; [[ "$name" == core ]] && lock="$DESKTOP/requirements/core.txt"
    local target="$OUT/components/$name"
    [[ -f "$lock" ]] || die "missing ${lock#"$ROOT"/}"
    log "component $name: installing from ${lock#"$ROOT"/}"
    rm -rf "$target"
    UV_PYTHON_DOWNLOADS=never UV_NO_CONFIG=1 uv pip install --quiet --target "$(win "$target")" --python "$(win "$PY")" \
      --python-platform x86_64-pc-windows-msvc --no-deps --compile-bytecode --require-hashes --no-build \
      -r "$(win "$lock")" >"$WORK/component-$name.log" 2>&1 \
      || { tail -30 "$WORK/component-$name.log" >&2; die "component $name failed"; }
    rm -rf "$target/bin" "$target/Scripts"
    if find "$target" -maxdepth 1 -iname 'torch*' | grep -q .; then die "component $name pulled in torch"; fi
  done
}

# The two ONNX speaker models (components/diar/sauri-onnx-models). Exporting them needs torch, so the CI job
# diar-models does it once on Linux (build-runtime-linux.sh's way); here they are checked again against their pins.
install_diar_models() {
  local from="${SAURI_DIAR_MODELS_DIR:-}" pins="$ROOT/backend/diar-engine/onnx_diarizer/models.json"
  [[ -n "$from" && -d "$from" ]] || die "SAURI_DIAR_MODELS_DIR must hold the exported ONNX speaker models"
  [[ -d "$OUT/components/diar" ]] || die "install the diar component first (piece: components)"
  local dest="$OUT/components/diar/sauri-onnx-models"
  fresh_dir "$dest"
  rpy - "$(win "$pins")" "$(win "$(cygpath -u "$from")")" "$(win "$dest")" <<'PY'
import hashlib, json, os, shutil, sys
pins, source, dest = json.load(open(sys.argv[1])), sys.argv[2], sys.argv[3]
for key in ("segmentation", "embedding"):
    name, pinned = pins[key]["file"], pins[key]["sha256"]
    with open(os.path.join(source, name), "rb") as f:
        digest = hashlib.file_digest(f, "sha256").hexdigest()
    if digest != pinned:
        sys.exit(f"{name}: got {digest}, pinned {pinned}")
    shutil.copyfile(os.path.join(source, name), os.path.join(dest, name))
print("diar-models: both models match onnx_diarizer/models.json")
PY
}

# The Visual C++ runtime next to every native binary that needs it (app-local deployment): a clean Windows may
# not have it, and the EDB PostgreSQL binaries and our MSVC builds link to it.
install_vcrt() {
  local redist
  redist="$(find "/c/Program Files/Microsoft Visual Studio/2022" -type d -path '*VC/Redist/MSVC/*/x64/Microsoft.VC143.CRT' 2>/dev/null | sort | tail -1)"
  [[ -n "$redist" ]] || die "Visual C++ redistributable folder not found"
  local dir
  for dir in "$OUT/pg/bin" "$OUT/bin/whisper" "$OUT/bin/llama"; do
    [[ -d "$dir" ]] && cp "$redist"/{msvcp140.dll,vcruntime140.dll,vcruntime140_1.dll} "$dir/"
  done
  # Python extensions (onnxruntime among them) find the C++ library next to python.exe; CPython ships only vcruntime.
  local dll
  for dll in msvcp140.dll msvcp140_1.dll msvcp140_2.dll; do
    [[ -f "$OUT/python/$dll" ]] || cp "$redist/$dll" "$OUT/python/"
  done
  log "vcrt: Visual C++ runtime copied from ${redist}"
}

write_manifest() {
  local llama_commit; llama_commit="$(pin llm llama_cpp_commit)"
  rpy - "$OUT" "$DESKTOP/runtime-manifest-windows-x64.json" "$LOCKS" "$DESKTOP/requirements/core.txt" \
    "$ROOT/backend/diar-engine/onnx_diarizer/models.json" <<PY
import hashlib, json, os, sys
root, manifest, locks, core_lock, diar_models = sys.argv[1:6]
def file_sha(path):
    with open(path, "rb") as f: return hashlib.file_digest(f, "sha256").hexdigest()
def mb(n): return round(n / 1_000_000, 1)
def tree(rel):
    base = os.path.join(root, rel); lines = []; size = 0
    for dirpath, dirs, files in os.walk(base):
        dirs.sort()
        for name in sorted(files):
            path = os.path.join(dirpath, name); size += os.path.getsize(path)
            lines.append(f"{os.path.relpath(path, base).replace(os.sep, '/')}\0{file_sha(path)}\n")
    return hashlib.sha256("".join(lines).encode()).hexdigest(), len(lines), size
def binaries(rel):
    base = os.path.join(root, rel); out = {}; total = 0
    for name in sorted(os.listdir(base)):
        path = os.path.join(base, name)
        if os.path.isfile(path) and name.lower().endswith((".exe", ".dll")):
            total += os.path.getsize(path); out[name] = {"sha256": file_sha(path), "size": os.path.getsize(path)}
    return out, total
artifacts = []
def tree_entry(entry, rel):
    digest, count, size = tree(rel)
    entry.update(path=rel, tree_sha256=digest, file_count=count, size_mb=mb(size)); artifacts.append(entry)
tree_entry({"name": "cpython", "version": "$CPYTHON_VERSION", "license": "PSF-2.0",
            "source_url": "$CPYTHON_URL", "source_sha256": "$CPYTHON_SHA256"}, "python")
tree_entry({"name": "postgresql", "version": "$PG_VERSION", "license": "PostgreSQL",
            "source_url": "$PG_URL", "source_sha256": "$PG_SHA256"}, "pg")
for name, version, commit, url, rel in (
    ("whisper.cpp", "$WHISPER_VERSION", "$WHISPER_COMMIT", "$WHISPER_REPO", "bin/whisper"),
    ("llama.cpp", None, "$llama_commit", "$LLAMA_REPO", "bin/llama"),
):
    bins, total = binaries(rel)
    artifacts.append({"name": name, "version": version, "commit": commit, "source_url": url, "source_pin": "git commit",
                      "backends": "GGML_BACKEND_DL: CPU variants and Vulkan; CUDA in the gpu-cuda component",
                      "path": rel, "binaries": bins, "size_mb": mb(total)})
bins, total = binaries("bin")
artifacts.append({"name": "ffmpeg", "license": "LGPL-2.1-or-later (no GPL, no nonfree)",
                  "built_by": "desktop/scripts/build-ffmpeg-windows.sh", "path": "bin",
                  "binaries": {k: v for k, v in bins.items() if k.startswith("ff")},
                  "size_mb": mb(sum(v["size"] for k, v in bins.items() if k.startswith("ff")))})
for name in ("core", "host-engine", "asr-engine", "llm-engine", "diar"):
    lock = core_lock if name == "core" else os.path.join(locks, name + ".txt")
    # The speaker component is downloaded on first use, as on macOS and Linux (left out of the installer).
    entry = {"name": "component-" + name, "requirements_sha256": file_sha(lock),
             "python": "$CPYTHON_VERSION", "distribution": "downloadable" if name == "diar" else "base"}
    if name == "diar":
        entry["onnx_models"] = json.load(open(diar_models))
    tree_entry(entry, "components/" + name)
doc = {"schema": 1, "platform": "windows-x64", "minimum_windows": "10.0.19045",
       "built_by": "desktop/scripts/build-runtime-windows.sh",
       "base_size_mb": round(sum(a["size_mb"] for a in artifacts if a.get("distribution") != "downloadable"), 1),
       "downloadable_size_mb": round(sum(a["size_mb"] for a in artifacts if a.get("distribution") == "downloadable"), 1),
       "artifacts": artifacts}
text = json.dumps(doc, indent=2) + "\n"
for path in (manifest, os.path.join(root, "runtime-manifest.json")):
    with open(path + ".tmp", "w", newline="\n") as f: f.write(text)
    os.replace(path + ".tmp", path)
for a in artifacts: print(f"  {a['name']:<22} {a['size_mb']:>8} MB")
print(f"  {'base total':<22} {doc['base_size_mb']:>8} MB")
PY
}

# ---- Main ---------------------------------------------------------------------------------------------
case "${1:-}" in
  --lock) lock_requirements; exit 0 ;;
esac
[[ "$(uname -s)" == MINGW64* || "$(uname -s)" == MSYS* ]] || die "run in Git Bash on Windows x64"
mkdir -p "$OUT" "$WORK"

PIECES=("$@")
[[ ${#PIECES[@]} -gt 0 ]] || PIECES=(python pg ffmpeg engines components diar-models vcrt manifest)
started=$SECONDS
for piece in "${PIECES[@]}"; do
  case "$piece" in
    python) build_python ;;
    pg) build_pg ;;
    ffmpeg) install_ffmpeg ;;
    engines) build_engines ;;
    cuda) build_cuda ;;
    components) [[ -f "$PY" ]] || build_python; build_components ;;
    diar-models) install_diar_models ;;
    vcrt) install_vcrt ;;
    manifest) write_manifest ;;
    *) die "unknown piece: $piece" ;;
  esac
done
log "finished in $(( (SECONDS - started) / 60 )) min"
