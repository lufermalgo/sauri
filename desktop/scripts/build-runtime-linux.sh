#!/usr/bin/env bash
# Build the relocatable Sauri desktop runtime for Linux x64 on Ubuntu 22.04 (glibc 2.35, so it also runs on 24.04).
#
# Usage:
#   build-runtime-linux.sh [PIECE ...]    build the named pieces (default: all) into desktop/runtime/
#   build-runtime-linux.sh --lock         regenerate desktop/requirements/linux/*.txt (any host with uv)
#   build-runtime-linux.sh --verify [DIR] copy the runtime to a temp folder and exercise it with `env -i`
#
# Pieces: python pg ffmpeg whisper llama components diar-models manifest
#
# Same sources and pins as the macOS runtime (PostgreSQL, opus, ffmpeg and whisper.cpp are read from
# build-runtime.sh, llama.cpp from engine-hashes.json). whisper.cpp and llama.cpp use GGML_BACKEND_DL: one set of
# binaries that loads the best backend at start (CPU variants and Vulkan; CUDA when SAURI_GGML_CUDA=1 and the CUDA
# toolkit is installed). Each tool keeps its own ggml libraries in bin/<tool>/ because the two projects pin different
# ggml versions; bin/<name> is a symlink, and ggml finds its backends next to the resolved executable.
# The speaker component uses Senko's pipeline on ONNX Runtime (backend/diar-engine/onnx_diarizer), without torch.
set -euo pipefail
umask 022

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DESKTOP="$ROOT/desktop"
OUT="${SAURI_RUNTIME_DIR:-$DESKTOP/runtime}"
WORK="${SAURI_RUNTIME_WORK:-${XDG_CACHE_HOME:-$HOME/.cache}/sauri-runtime-build}"
DOWNLOADS="$WORK/downloads"
LOCKS="$DESKTOP/requirements/linux"
MANIFEST="$DESKTOP/runtime-manifest-linux.json"
HASHES="$ROOT/scripts/engines/engine-hashes.json"
MAC_SCRIPT="$DESKTOP/scripts/build-runtime.sh"
JOBS="$(nproc 2>/dev/null || echo 4)"
PLATFORM_TAG="x86_64-manylinux_2_28"
MAX_GLIBC="2.35"

# ---- Pins ---------------------------------------------------------------------------------------------
CPYTHON_VERSION="3.11.18+20261026"
CPYTHON_URL="https://github.com/astral-sh/python-build-standalone/releases/download/20261026/cpython-3.11.18%2B20261026-x86_64-unknown-linux-gnu-install_only.tar.gz"
CPYTHON_SHA256="a87ee63646c8f8438b7af3954b2135ed2af91d033c631f12a8f20af903046d06"

# One source of truth with the macOS runtime for every other source pin.
eval "$(grep -E '^(PG|OPUS|FFMPEG|WHISPER)_(VERSION|URL|SHA256|REPO|COMMIT)=' "$MAC_SCRIPT")"
LLAMA_REPO="https://github.com/ggml-org/llama.cpp.git"

# Headers, loader stub and glslc for ggml's Vulkan backend (Ubuntu 22.04's are too old and it has no glslc). Build
# time only: the app uses the system's libvulkan.so.1 loader (linked against libvulkan-dev). Hash published by LunarG.
VULKAN_SDK_VERSION="1.4.363.1"
VULKAN_SDK_URL="https://sdk.lunarg.com/sdk/download/1.4.363.1/linux/vulkansdk-linux-x86_64-1.4.363.1.tar.xz"
VULKAN_SDK_SHA256="b7867d8ca658563813af666f34b93db87f1b1c7d9d69d97e924c210c7ba33eb8"

GGML_FLAGS=(-DGGML_NATIVE=OFF -DGGML_BACKEND_DL=ON -DGGML_CPU_ALL_VARIANTS=ON -DGGML_VULKAN=ON -DGGML_OPENMP=OFF
  -DBUILD_SHARED_LIBS=ON)
if [[ "${SAURI_GGML_CUDA:-0}" == 1 ]]; then
  # Pascal to Blackwell; later GPUs run the embedded PTX.
  GGML_FLAGS+=(-DGGML_CUDA=ON "-DCMAKE_CUDA_ARCHITECTURES=${SAURI_CUDA_ARCHS:-61-virtual;75-real;86-real;89-real;120}")
fi
CMAKE_COMMON=(-DCMAKE_BUILD_TYPE=Release "-DCMAKE_INSTALL_RPATH=\$ORIGIN" -DCMAKE_BUILD_WITH_INSTALL_RPATH=ON)

COMPONENTS=(core host-engine asr-engine llm-engine diar)

# ---- Helpers ------------------------------------------------------------------------------------------
log() { printf '[build-runtime-linux %s] %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { printf '[build-runtime-linux] ERROR: %s\n' "$*" >&2; exit 1; }
sha256_of() { sha256sum "$1" | cut -d' ' -f1; }
PY="$OUT/python/bin/python3"
rpy() { "$PY" -I -B "$@"; }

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
  [[ "$actual" == "$expected" ]] || { rm -f "$dest.part"; die "SHA-256 mismatch for $name (expected $expected, got $actual)"; }
  mv "$dest.part" "$dest"
  echo "$dest"
}

git_checkout() {  # git_checkout <https repo> <commit> <dir>
  local repo="$1" commit="$2" dir="$3"
  [[ "$repo" == https://* ]] || die "refusing non-HTTPS git remote: $repo"
  rm -rf "$dir"; git init -q "$dir"
  git -C "$dir" remote add origin "$repo"
  git -C "$dir" -c protocol.file.allow=never fetch -q --depth 1 origin "$commit"
  git -C "$dir" checkout -q --detach FETCH_HEAD
  [[ "$(git -C "$dir" rev-parse HEAD)" == "$commit" ]] || die "$repo is not at pinned commit $commit"
}

pin() { rpy -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]][sys.argv[3]])' "$HASHES" "$1" "$2"; }
stamp_ok() { [[ -f "$OUT/.stamps/$1" && "$(cat "$OUT/.stamps/$1")" == "$2" ]]; }
stamp_set() { mkdir -p "$OUT/.stamps"; printf '%s' "$2" >"$OUT/.stamps/$1"; }
fresh_dir() { rm -rf "$1"; mkdir -p "$1"; }

# ---- Pieces -------------------------------------------------------------------------------------------
build_python() {
  local key="$CPYTHON_VERSION $CPYTHON_SHA256"
  stamp_ok python "$key" && [[ -x "$PY" ]] && { log "python: up to date"; return; }
  local tarball; tarball="$(fetch "$CPYTHON_URL" "$CPYTHON_SHA256")"
  local tmp="$WORK/python-unpack"; fresh_dir "$tmp"
  tar -xzf "$tarball" -C "$tmp"
  [[ -x "$tmp/python/bin/python3" ]] || die "unexpected CPython archive layout"
  rm -rf "$OUT/python"; mv "$tmp/python" "$OUT/python"; rm -rf "$tmp"
  rpy -c 'import sys, ssl, sqlite3; assert sys.version_info[:2] == (3, 11); print(sys.version)'
  stamp_set python "$key"
  log "python: $CPYTHON_VERSION installed"
}

relocate_pg() {  # $ORIGIN search paths so bin/ and lib/postgresql/ reach lib/ wherever the runtime is unpacked
  local file
  while IFS= read -r -d '' file; do
    [[ "$(head -c 4 "$file")" == $'\x7fELF' ]] || continue
    case "$file" in
      "$OUT/pg/bin/"*) patchelf --set-rpath '$ORIGIN/../lib' "$file" ;;
      "$OUT/pg/lib/postgresql/"*) patchelf --set-rpath '$ORIGIN/..' "$file" ;;
      *) patchelf --set-rpath '$ORIGIN' "$file" ;;
    esac
  done < <(find "$OUT/pg/bin" "$OUT/pg/lib" -type f -print0)
}

build_pg() {
  local key="$PG_VERSION $PG_SHA256 icu=no readline=no rpath=origin"
  stamp_ok pg "$key" && [[ -x "$OUT/pg/bin/postgres" ]] && { log "pg: up to date"; return; }
  local tarball; tarball="$(fetch "$PG_URL" "$PG_SHA256")"
  local src="$WORK/pg-src"; fresh_dir "$src"
  tar -xjf "$tarball" -C "$src" --strip-components 1
  rm -rf "$OUT/pg"
  log "pg: configuring $PG_VERSION"
  (cd "$src" && ./configure --prefix="$OUT/pg" \
      --without-icu --without-readline --disable-rpath --without-openssl --without-gssapi --without-ldap \
      >"$WORK/pg-configure.log" 2>&1) \
    || { tail -30 "$WORK/pg-configure.log" >&2; die "PostgreSQL configure failed"; }
  log "pg: compiling"
  (cd "$src" && make -j "$JOBS" >"$WORK/pg-build.log" 2>&1 && make install-strip >>"$WORK/pg-build.log" 2>&1) \
    || { tail -30 "$WORK/pg-build.log" >&2; die "PostgreSQL build failed"; }
  rm -rf "$OUT/pg/include" "$OUT/pg/lib/pkgconfig" "$OUT/pg/lib/postgresql/pgxs"
  find "$OUT/pg/lib" -name '*.a' -delete
  relocate_pg
  mkdir -p "$OUT/licenses/postgresql"; cp "$src/COPYRIGHT" "$OUT/licenses/postgresql/"
  rm -rf "$src"
  stamp_set pg "$key"
  log "pg: $PG_VERSION installed"
}

build_ffmpeg() {
  local key="$FFMPEG_VERSION $FFMPEG_SHA256 opus=$OPUS_VERSION $OPUS_SHA256 lgpl"
  stamp_ok ffmpeg "$key" && [[ -x "$OUT/bin/ffmpeg" && -x "$OUT/bin/ffprobe" ]] && { log "ffmpeg: up to date"; return; }
  local opus_tar ff_tar; opus_tar="$(fetch "$OPUS_URL" "$OPUS_SHA256")"; ff_tar="$(fetch "$FFMPEG_URL" "$FFMPEG_SHA256")"
  local opus_src="$WORK/opus-src" opus_prefix="$WORK/opus-install" ff_src="$WORK/ffmpeg-src"
  fresh_dir "$opus_src"; fresh_dir "$opus_prefix"; fresh_dir "$ff_src"
  tar -xzf "$opus_tar" -C "$opus_src" --strip-components 1
  log "ffmpeg: building static libopus $OPUS_VERSION"
  (cd "$opus_src" && ./configure --prefix="$opus_prefix" --disable-shared --enable-static --with-pic \
      --disable-doc --disable-extra-programs >"$WORK/opus-build.log" 2>&1 \
    && make -j "$JOBS" >>"$WORK/opus-build.log" 2>&1 && make install >>"$WORK/opus-build.log" 2>&1) \
    || { tail -30 "$WORK/opus-build.log" >&2; die "libopus build failed"; }
  tar -xJf "$ff_tar" -C "$ff_src" --strip-components 1
  log "ffmpeg: configuring $FFMPEG_VERSION (LGPL, no --enable-gpl, no --enable-nonfree)"
  # The same decoders, encoders and filters as the macOS runtime (see build-runtime.sh).
  (cd "$ff_src" && PKG_CONFIG_LIBDIR="$opus_prefix/lib/pkgconfig" ./configure \
      --prefix="$WORK/ffmpeg-install" --arch=x86_64 --pkg-config-flags=--static \
      --disable-everything --disable-autodetect --disable-doc --disable-debug --disable-ffplay \
      --disable-shared --enable-static --enable-ffmpeg --enable-ffprobe \
      --enable-zlib --enable-libopus --enable-network \
      --enable-protocol=file,pipe,http,tcp \
      --enable-demuxer=matroska,mov,ogg,wav,mp3,aac,flac \
      --enable-muxer=wav,mjpeg,ogg,null \
      --enable-decoder=opus,vorbis,vp8,vp9,h264,aac,mp3,mp3float,flac,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le \
      --enable-encoder=pcm_s16le,mjpeg,libopus,wrapped_avframe \
      --enable-parser=opus,vorbis,vp8,vp9,h264,aac,mpegaudio,flac \
      --enable-filter=scale,format,aformat,aresample,anull,null,trim,atrim,setpts,asetpts,buffer,buffersink,abuffer,abuffersink \
      >"$WORK/ffmpeg-configure.log" 2>&1) \
    || { tail -30 "$WORK/ffmpeg-configure.log" >&2; die "ffmpeg configure failed"; }
  log "ffmpeg: compiling"
  (cd "$ff_src" && make -j "$JOBS" >"$WORK/ffmpeg-build.log" 2>&1) \
    || { tail -30 "$WORK/ffmpeg-build.log" >&2; die "ffmpeg build failed"; }
  mkdir -p "$OUT/bin" "$OUT/licenses/ffmpeg" "$OUT/licenses/opus"
  install -m 755 -s "$ff_src/ffmpeg" "$OUT/bin/ffmpeg"
  install -m 755 -s "$ff_src/ffprobe" "$OUT/bin/ffprobe"
  cp "$ff_src/COPYING.LGPLv2.1" "$ff_src/COPYING.LGPLv3" "$ff_src/LICENSE.md" "$OUT/licenses/ffmpeg/"
  printf 'Source: %s\nSHA-256: %s\n' "$FFMPEG_URL" "$FFMPEG_SHA256" >"$OUT/licenses/ffmpeg/SOURCE"
  cp "$opus_src/COPYING" "$OUT/licenses/opus/"
  local config; config="$("$OUT/bin/ffmpeg" -hide_banner -buildconf)"
  grep -q -- '--enable-gpl' <<<"$config" && die "ffmpeg was configured with --enable-gpl"
  grep -q -- '--enable-nonfree' <<<"$config" && die "ffmpeg was configured with --enable-nonfree"
  rm -rf "$opus_src" "$opus_prefix" "$ff_src"
  stamp_set ffmpeg "$key"
  log "ffmpeg: $FFMPEG_VERSION installed"
}

use_vulkan_sdk() {
  [[ -n "${VULKAN_SDK:-}" && -x "$VULKAN_SDK/bin/glslc" ]] && return
  local tarball dest="$WORK/vulkan-sdk-$VULKAN_SDK_VERSION"
  if [[ ! -x "$dest/x86_64/bin/glslc" ]]; then
    tarball="$(fetch "$VULKAN_SDK_URL" "$VULKAN_SDK_SHA256")"
    fresh_dir "$dest"; tar -xJf "$tarball" -C "$dest" --strip-components 1
  fi
  export VULKAN_SDK="$dest/x86_64" PATH="$dest/x86_64/bin:$PATH"
  log "vulkan: SDK $VULKAN_SDK_VERSION ($("$VULKAN_SDK/bin/glslc" --version | head -1))"
}

install_ggml_tool() {  # install_ggml_tool <build dir> <tool dir name> <executables...>
  local build="$1" tool="$2"; shift 2
  local dest="$OUT/bin/$tool"; fresh_dir "$dest"
  local exe lib
  for exe in "$@"; do
    install -m 755 -s "$build/bin/$exe" "$dest/$exe"
    ln -sfn "$tool/$exe" "$OUT/bin/$exe"
  done
  # Shared libraries (libggml*, libwhisper/libllama) and the dynamically loaded backends.
  while IFS= read -r -d '' lib; do cp -P "$lib" "$dest/"; done \
    < <(find "$build/bin" "$build/src" "$build/ggml/src" -maxdepth 3 -name '*.so*' \( -type f -o -type l \) -print0 2>/dev/null)
  find "$dest" -maxdepth 1 -name '*.so*' -type f -exec strip --strip-unneeded {} +
  ls "$dest"/libggml-cpu*.so >/dev/null 2>&1 || die "$tool: no CPU backend libraries were built"
  ls "$dest"/libggml-vulkan.so >/dev/null 2>&1 || die "$tool: no Vulkan backend was built"
}

build_whisper() {
  local key="$WHISPER_COMMIT ${GGML_FLAGS[*]}"
  stamp_ok whisper "$key" && [[ -x "$OUT/bin/whisper/whisper-cli" ]] && { log "whisper: up to date"; return; }
  local src="$WORK/whisper-src" build="$WORK/whisper-build"
  use_vulkan_sdk
  git_checkout "$WHISPER_REPO" "$WHISPER_COMMIT" "$src"; rm -rf "$build"
  log "whisper: building $WHISPER_VERSION ($WHISPER_COMMIT) with dynamic backends"
  { cmake -S "$src" -B "$build" "${CMAKE_COMMON[@]}" "${GGML_FLAGS[@]}" \
      -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF -DWHISPER_SDL2=OFF -DWHISPER_FFMPEG=OFF \
      -DWHISPER_CURL=OFF -DWHISPER_COREML=OFF \
    && cmake --build "$build" --config Release -j "$JOBS"
  } >"$WORK/whisper-build.log" 2>&1 || { tail -40 "$WORK/whisper-build.log" >&2; die "whisper.cpp build failed"; }
  install_ggml_tool "$build" whisper whisper-cli whisper-vad-speech-segments
  mkdir -p "$OUT/licenses/whisper.cpp"; cp "$src/LICENSE" "$OUT/licenses/whisper.cpp/"
  rm -rf "$src" "$build"
  stamp_set whisper "$key"
  log "whisper: installed"
}

build_llama() {
  local commit; commit="$(pin llm llama_cpp_commit)"
  local key="$commit ${GGML_FLAGS[*]}"
  stamp_ok llama "$key" && [[ -x "$OUT/bin/llama/llama-server" ]] && { log "llama: up to date"; return; }
  local src="$WORK/llama-src" build="$WORK/llama-build"
  use_vulkan_sdk
  git_checkout "$LLAMA_REPO" "$commit" "$src"; rm -rf "$build"
  log "llama: building llama-server ($commit) with dynamic backends"
  { cmake -S "$src" -B "$build" "${CMAKE_COMMON[@]}" "${GGML_FLAGS[@]}" -DLLAMA_OPENSSL=OFF -DLLAMA_CURL=OFF \
      -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF \
    && cmake --build "$build" --config Release -j "$JOBS"
  } >"$WORK/llama-build.log" 2>&1 || { tail -40 "$WORK/llama-build.log" >&2; die "llama.cpp build failed"; }
  local help; help="$("$build/bin/llama-server" --help 2>/dev/null)" || die "llama-server --help failed"
  grep -q -- '--reasoning-budget' <<<"$help" && grep -q -- '--no-context-shift' <<<"$help" \
    || die "llama-server lacks --reasoning-budget/--no-context-shift"
  install_ggml_tool "$build" llama llama-server
  mkdir -p "$OUT/licenses/llama.cpp"; cp "$src/LICENSE" "$OUT/licenses/llama.cpp/"
  rm -rf "$src" "$build"
  stamp_set llama "$key"
  log "llama: installed"
}

component_source() {
  case "$1" in
    host-engine) echo "$ROOT/backend/host-engine/requirements-native.txt" ;;
    asr-engine) echo "$ROOT/scripts/engines/requirements-native-asr.txt" ;;
    llm-engine) echo "$ROOT/backend/llm-engine/requirements-native.txt" ;;
    diar) echo "$ROOT/backend/diar-engine/requirements-native-onnx.txt" ;;
  esac
}

lock_requirements() {  # the same versions as the macOS locks, resolved for manylinux x86_64
  command -v uv >/dev/null || die "uv is required"
  mkdir -p "$LOCKS"
  local name tmp; tmp="$(mktemp -d)"
  for name in host-engine asr-engine llm-engine diar; do
    local source mac="$DESKTOP/requirements/$name.txt"
    source="$(component_source "$name")"
    grep -Eo '^[A-Za-z0-9_.-]+==[^ ;\]+' "$mac" | grep -v '^senko' >"$tmp/$name.constraints"
    log "lock: $name from ${source#"$ROOT"/}, constrained to the macOS lock"
    uv pip compile "$source" -c "$tmp/$name.constraints" --generate-hashes --python-version 3.11 \
      --python-platform "$PLATFORM_TAG" --no-header --no-annotate --quiet -o "$tmp/$name.txt"
    { echo "# Generated by desktop/scripts/build-runtime-linux.sh --lock from ${source#"$ROOT"/},"
      echo "# constrained to desktop/requirements/$name.txt (the macOS lock); do not edit."
      cat "$tmp/$name.txt"; } >"$LOCKS/$name.txt"
  done
  rm -rf "$tmp"
  grep -qi '^torch' "$LOCKS"/*.txt && die "a Linux lock contains torch"
  log "lock: wrote ${LOCKS#"$ROOT"/}/*.txt"
}

component_lock() { [[ "$1" == core ]] && echo "$DESKTOP/requirements/core.txt" || echo "$LOCKS/$1.txt"; }

build_components() {
  command -v uv >/dev/null || die "uv is required"
  local name
  for name in "${COMPONENTS[@]}"; do
    local lock target="$OUT/components/$name"; lock="$(component_lock "$name")"
    [[ -f "$lock" ]] || die "missing ${lock#"$ROOT"/}; run $0 --lock"
    local key; key="$(sha256_of "$lock") $CPYTHON_VERSION"
    stamp_ok "component-$name" "$key" && [[ -d "$target" ]] && { log "component $name: up to date"; continue; }
    log "component $name: installing from ${lock#"$ROOT"/}"
    rm -rf "$target"
    UV_PYTHON_DOWNLOADS=never UV_NO_CONFIG=1 uv pip install --quiet --target "$target" --python "$PY" \
      --python-platform "$PLATFORM_TAG" --no-deps --compile-bytecode --require-hashes --no-build -r "$lock" \
      >"$WORK/component-$name.log" 2>&1 || { tail -30 "$WORK/component-$name.log" >&2; die "component $name failed"; }
    rm -rf "$target/bin"  # console scripts carry absolute shebangs; the app runs `python -m` instead
    [[ ! -d "$target/torch" ]] || die "component $name contains torch"
    stamp_set "component-$name" "$key"
  done
}

build_diar_models() {  # the two ONNX models, exported from Senko's pinned weights (torch only in a throwaway venv)
  local pins="$ROOT/backend/diar-engine/onnx_diarizer/models.json" dest="$OUT/components/diar/sauri-onnx-models"
  local key; key="$(sha256_of "$pins")"
  stamp_ok diar-models "$key" && [[ -d "$dest" ]] && { log "diar-models: up to date"; return; }
  local senko commit venv="$WORK/export-venv" src="$WORK/senko-src"
  senko="$(grep -Eo 'senko\.git@[0-9a-f]{40}' "$ROOT/backend/diar-engine/requirements-native.txt")"
  commit="${senko##*@}"
  git_checkout "https://github.com/narcotic-sh/senko.git" "$commit" "$src"
  rm -rf "$venv"; "$PY" -m venv "$venv"
  log "diar-models: exporting with a throwaway torch (not part of the runtime)"
  "$venv/bin/pip" install -q --extra-index-url https://download.pytorch.org/whl/cpu \
    -r "$ROOT/backend/diar-engine/tools/requirements-export.txt" >"$WORK/export.log" 2>&1 \
    || { tail -30 "$WORK/export.log" >&2; die "export environment failed"; }
  fresh_dir "$dest"
  "$venv/bin/python" "$ROOT/backend/diar-engine/tools/export_onnx.py" --senko-src "$src" --out "$dest" \
    >"$WORK/export.json" 2>>"$WORK/export.log" || { tail -30 "$WORK/export.log" >&2; die "ONNX export failed"; }
  rpy - "$pins" "$dest" <<'PY'
import hashlib, json, os, sys
pins, dest = json.load(open(sys.argv[1])), sys.argv[2]
for key in ("segmentation", "embedding"):
    path = os.path.join(dest, pins[key]["file"])
    with open(path, "rb") as f:
        digest = hashlib.file_digest(f, "sha256").hexdigest()
    if digest != pins[key]["sha256"]:
        sys.exit(f"{pins[key]['file']}: exported {digest}, pinned {pins[key]['sha256']}")
print("diar-models: both exports match onnx_diarizer/models.json")
PY
  rm -rf "$venv" "$src"
  stamp_set diar-models "$key"
}

# Every ELF file may only need system libraries or libraries found through an $ORIGIN search path, and may
# not require a glibc newer than Ubuntu 22.04's.
check_linkage() {
  rpy - "$OUT" "$MAX_GLIBC" <<'PY'
import os, re, subprocess, sys
root, max_glibc = sys.argv[1], tuple(int(p) for p in sys.argv[2].split("."))
# Libraries every supported Ubuntu has, plus GPU loaders that only the matching backend needs.
SYSTEM = re.compile(r"^(libc|libm|libdl|librt|libpthread|libutil|libresolv|libz|libstdc\+\+|libgcc_s|ld-linux-x86-64|"
                    r"libvulkan|libcuda|libcudart|libcublas|libcublasLt|libgomp|libcrypt|libnsl)\.so")
bad, warn, count, newest = set(), set(), 0, (0, 0)
for dirpath, _, files in os.walk(root):
    for name in files:
        path = os.path.join(dirpath, name)
        if os.path.islink(path):
            continue
        with open(path, "rb") as f:
            if f.read(4) != b"\x7fELF":
                continue
        count += 1
        rel = os.path.relpath(path, root)
        dyn = subprocess.run(["readelf", "-dW", path], capture_output=True, text=True).stdout
        needed = re.findall(r"\(NEEDED\).*\[(.+?)\]", dyn)
        search = re.findall(r"\((?:RUNPATH|RPATH)\).*\[(.+?)\]", dyn)
        for entry in ":".join(search).split(":"):
            if entry and not entry.startswith("$ORIGIN"):
                # Third-party wheels and python-build-standalone keep dead paths from their own build machines
                # (only root could create them); anything we compile must not.
                (warn if rel.startswith(("components/", "python/")) else bad).add(f"{rel}: absolute search path {entry}")
        dirs = [os.path.normpath(e.replace("$ORIGIN", dirpath)) for e in ":".join(search).split(":") if e]
        for lib in needed:
            if SYSTEM.match(lib):
                continue
            if not any(os.path.exists(os.path.join(d, lib)) for d in dirs + [dirpath]):
                # Python extension modules resolve their bundled libraries through the wheel's own .libs folder.
                if not rel.startswith(("components/", "python/")):
                    bad.add(f"{rel} needs {lib}, not in the runtime")
        versions = subprocess.run(["objdump", "-T", path], capture_output=True, text=True).stdout
        for major, minor in re.findall(r"GLIBC_(\d+)\.(\d+)", versions):
            newest = max(newest, (int(major), int(minor)))
            if (int(major), int(minor)) > max_glibc:
                bad.add(f"{rel} needs GLIBC_{major}.{minor}")
for w in sorted(warn): print("warning:", w)
if bad:
    print("\n".join(sorted(bad)), file=sys.stderr)
    sys.exit(f"linkage check failed: {len(bad)} problems")
print(f"linkage check: {count} ELF files, newest glibc symbol {newest[0]}.{newest[1]} ({len(warn)} warnings)")
PY
}

write_manifest() {
  local llama_commit; llama_commit="$(pin llm llama_cpp_commit)"
  rpy - "$OUT" "$MANIFEST" <<PY
import hashlib, json, os, sys
root, manifest = sys.argv[1], sys.argv[2]
def file_sha(path):
    with open(path, "rb") as f: return hashlib.file_digest(f, "sha256").hexdigest()
def tree(rel):
    base = os.path.join(root, rel); lines = []; size = 0
    for dirpath, dirs, files in os.walk(base):
        dirs.sort()
        for name in sorted(files):
            path = os.path.join(dirpath, name)
            if os.path.islink(path):
                lines.append(f"{os.path.relpath(path, base)}\0link:{os.readlink(path)}\n"); continue
            size += os.path.getsize(path)
            lines.append(f"{os.path.relpath(path, base)}\0{file_sha(path)}\n")
    return hashlib.sha256("".join(lines).encode()).hexdigest(), len(lines), size
def mb(n): return round(n / 1_000_000, 1)
def lock_sha(name):
    path = "$DESKTOP/requirements/core.txt" if name == "core" else os.path.join("$LOCKS", name + ".txt")
    return file_sha(path)
artifacts = []
def tree_entry(entry, rel):
    digest, count, size = tree(rel)
    entry.update(path=rel, tree_sha256=digest, file_count=count, size_mb=mb(size)); artifacts.append(entry)
def binaries(names):
    return {n: {"sha256": file_sha(os.path.join(root, "bin", n)),
                "size_mb": mb(os.path.getsize(os.path.join(root, "bin", n)))} for n in names}
tree_entry({"name": "cpython", "version": "$CPYTHON_VERSION", "license": "PSF-2.0",
            "source_url": "$CPYTHON_URL", "source_sha256": "$CPYTHON_SHA256"}, "python")
tree_entry({"name": "postgresql", "version": "$PG_VERSION", "license": "PostgreSQL",
            "source_url": "$PG_URL", "source_sha256": "$PG_SHA256",
            "configure": "--without-icu --without-readline --disable-rpath; RUNPATH \$ORIGIN/../lib"}, "pg")
for name, version, commit, url, rel in (
    ("whisper.cpp", "$WHISPER_VERSION", "$WHISPER_COMMIT", "$WHISPER_REPO", "bin/whisper"),
    ("llama.cpp", None, "$llama_commit", "$LLAMA_REPO", "bin/llama"),
):
    backends = sorted(f for f in os.listdir(os.path.join(root, rel)) if f.startswith("libggml-") and f.endswith(".so"))
    tree_entry({"name": name, "version": version, "commit": commit, "source_url": url, "source_sha256": None,
                "source_pin": "git commit", "ggml_backends": backends}, rel)
artifacts.append({"name": "ffmpeg", "version": "$FFMPEG_VERSION", "license": "LGPL-2.1-or-later (no GPL, no nonfree)",
                  "source_url": "$FFMPEG_URL", "source_sha256": "$FFMPEG_SHA256",
                  "static_libraries": [{"name": "libopus", "version": "$OPUS_VERSION", "license": "BSD-3-Clause",
                                        "source_url": "$OPUS_URL", "source_sha256": "$OPUS_SHA256"}],
                  "binaries": binaries(["ffmpeg", "ffprobe"])})
artifacts[-1]["size_mb"] = round(sum(b["size_mb"] for b in artifacts[-1]["binaries"].values()), 1)
for name in ("core", "host-engine", "asr-engine", "llm-engine", "diar"):
    lock = "desktop/requirements/core.txt" if name == "core" else "desktop/requirements/linux/%s.txt" % name
    entry = {"name": "component-" + name, "requirements": lock, "requirements_sha256": lock_sha(name),
             "python": "$CPYTHON_VERSION", "distribution": "downloadable" if name == "diar" else "base"}
    if name == "diar":
        entry["onnx_models"] = json.load(open("$ROOT/backend/diar-engine/onnx_diarizer/models.json"))
    tree_entry(entry, "components/" + name)
base = sum(a["size_mb"] for a in artifacts if a.get("distribution") != "downloadable")
doc = {"schema": 1, "platform": "linux-x64", "minimum_glibc": "$MAX_GLIBC",
       "built_by": "desktop/scripts/build-runtime-linux.sh", "base_size_mb": round(base, 1),
       "downloadable_size_mb": round(sum(a["size_mb"] for a in artifacts if a.get("distribution") == "downloadable"), 1),
       "artifacts": artifacts}
text = json.dumps(doc, indent=2) + "\n"
for path in (manifest, os.path.join(root, "runtime-manifest.json")):
    with open(path + ".tmp", "w") as f: f.write(text)
    os.replace(path + ".tmp", path)
for a in artifacts: print(f"  {a['name']:<22} {a['size_mb']:>8} MB")
print(f"  {'base total':<22} {doc['base_size_mb']:>8} MB")
PY
}

# ---- Relocation check ---------------------------------------------------------------------------------
verify_runtime() {
  local source="${1:-$OUT}"
  [[ -x "$source/python/bin/python3" ]] || die "no runtime at $source"
  local tmp; tmp="$(mktemp -d /tmp/sauri-runtime-verify.XXXXXX)"
  log "verify: copying $source to $tmp/runtime"
  cp -a "$source" "$tmp/runtime"
  mkdir -p "$tmp/media"
  cp "$ROOT/extension/src/fixtures/synthetic-av.webm" "$tmp/media/vp8-opus.webm"
  cp "$ROOT/landing/assets/follow.webm" "$tmp/media/vp9.webm"
  cp "$ROOT/backend/tests/diar_engine/fixtures/two-voices-es.opus" "$tmp/media/dialogue.opus"
  cp -r "$ROOT/backend/diar-engine/onnx_diarizer" "$tmp/onnx_diarizer"
  env -i PATH=/usr/bin:/bin HOME="$tmp" TMPDIR="$tmp" /bin/bash -euo pipefail -c '
    R="$1/runtime"; M="$1/media"; D="$1/pgdata"; S="$1/run"; mkdir -p "$S"
    echo "--- python"; "$R/python/bin/python3" -I -c "import sys; print(sys.version.split()[0], sys.prefix)"
    for c in core:fastapi,sqlalchemy,asyncpg,alembic,uvicorn,argon2,jwt,aio_pika host-engine:fastapi,uvicorn,httpx \
             asr-engine:fastapi,uvicorn,pydantic,boto3,httpx llm-engine:fastapi,uvicorn,httpx \
             diar:fastapi,onnxruntime,umap,hdbscan,sklearn; do
      name="${c%%:*}"; mods="${c#*:}"
      PYTHONPATH="$R/components/$name" PYTHONNOUSERSITE=1 PYTHONSAFEPATH=1 "$R/python/bin/python3" -c "import $mods" \
        && echo "component $name: import $mods ok"
    done
    ! PYTHONPATH="$R/components/diar" "$R/python/bin/python3" -c "import torch" 2>/dev/null || { echo "torch found"; exit 1; }
    echo "--- postgresql"
    "$R/pg/bin/initdb" -D "$D" -U sauri --auth=trust -E UTF8 --locale=C >/dev/null && echo "initdb ok"
    "$R/pg/bin/pg_ctl" -D "$D" -o "-c listen_addresses= -k $S" -l "$1/pg.log" -w start
    "$R/pg/bin/psql" -h "$S" -U sauri -d postgres -Atc "select version()"
    "$R/pg/bin/pg_ctl" -D "$D" -m fast -w stop
    echo "--- whisper-cli --help"; "$R/bin/whisper-cli" --help >/dev/null 2>&1 && echo "whisper-cli ok"
    "$R/bin/whisper-vad-speech-segments" --help >/dev/null 2>&1 && echo "whisper-vad-speech-segments ok"
    echo "--- llama-server --version"; "$R/bin/llama-server" --version 2>&1 | grep -E "^version|^built with"
    "$R/bin/llama-server" --list-devices 2>&1 | head -5 || true
    echo "--- ffmpeg"
    "$R/bin/ffmpeg" -nostdin -v error -y -i "$M/vp8-opus.webm" -vn -ac 1 -ar 16000 -c:a pcm_s16le "$1/a.wav" && echo "webm(opus) -> wav16k ok"
    "$R/bin/ffmpeg" -nostdin -v error -i "$M/vp9.webm" -map 0:v:0 -frames:v 1 -vf scale=320:-2 -f mjpeg "$1/vp9.jpg" && echo "vp9 -> jpeg ok"
    "$R/bin/ffmpeg" -nostdin -v error -y -i "$1/a.wav" -c:a libopus -b:a 24000 -f ogg "$1/a.ogg" && echo "wav -> ogg/libopus ok"
    echo "--- speakers (ONNX)"
    "$R/bin/ffmpeg" -nostdin -v error -y -i "$M/dialogue.opus" -ac 1 -ar 16000 -c:a pcm_s16le "$1/d.wav"
    PYTHONPATH="$1:$R/components/diar" SAURI_DIAR_ONNX_MODELS="$R/components/diar/sauri-onnx-models" \
      NUMBA_CACHE_DIR="$1/numba" "$R/python/bin/python3" -c "
import sys
from onnx_diarizer import OnnxDiarizer
r = OnnxDiarizer(mer_cos=0.78, min_duration_on=0.0, min_duration_off=0.0, warmup=False).diarize(sys.argv[1], accurate=True)
n = len({s[\"speaker\"] for s in r[\"raw_segments\"]}); print(\"speakers:\", n); sys.exit(n != 2)" "$1/d.wav"
  ' verify "$tmp"
  rm -rf "$tmp"
  log "verify: done"
}

# ---- Main ---------------------------------------------------------------------------------------------
case "${1:-}" in
  --lock) lock_requirements; exit 0 ;;
esac
[[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]] || die "requires Linux x86_64 (Ubuntu 22.04 for releases)"
mkdir -p "$OUT" "$WORK"
case "${1:-}" in
  --verify) verify_runtime "${2:-}"; exit 0 ;;
esac

PIECES=("$@")
[[ ${#PIECES[@]} -gt 0 ]] || PIECES=(python pg ffmpeg whisper llama components diar-models manifest)
started=$SECONDS
for piece in "${PIECES[@]}"; do
  [[ -x "$PY" || "$piece" == python ]] || build_python
  case "$piece" in
    python) build_python ;;
    pg) build_pg ;;
    ffmpeg) build_ffmpeg ;;
    whisper) build_whisper ;;
    llama) build_llama ;;
    components) build_components ;;
    diar-models) build_diar_models ;;
    manifest) check_linkage; write_manifest ;;
    *) die "unknown piece: $piece" ;;
  esac
done
log "done in $((SECONDS - started)) s"
