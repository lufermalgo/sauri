#!/usr/bin/env bash
# Cross-compile ffmpeg.exe and ffprobe.exe for Windows x64 on Ubuntu with MinGW-w64 (unit W3).
#
# The same sources, version and configuration as the macOS runtime (desktop/scripts/build-runtime.sh: LGPL, no GPL,
# no nonfree, static libopus), linked statically so the two executables need nothing but Windows itself.
#
# Usage: build-ffmpeg-windows.sh <output folder>
# Needs: mingw-w64 (x86_64-w64-mingw32-gcc), nasm, make, pkg-config, curl.
set -euo pipefail
umask 022

OUT="${1:?usage: build-ffmpeg-windows.sh <output folder>}"
WORK="${SAURI_FFMPEG_WORK:-${RUNNER_TEMP:-/tmp}/sauri-ffmpeg-windows}"
HOST=x86_64-w64-mingw32
JOBS="$(nproc)"

OPUS_VERSION="1.6.1"
OPUS_URL="https://downloads.xiph.org/releases/opus/opus-1.6.1.tar.gz"
OPUS_SHA256="6ffcb593207be92584df15b32466ed64bbec99109f007c82205f0194572411a1"
FFMPEG_VERSION="9.0.2"
FFMPEG_URL="https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz"
FFMPEG_SHA256="8c3850283eb25fa026482078a04051e0be17347b09ef81a0849bec15a96e002e"

log() { printf '[build-ffmpeg-windows %s] %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { printf '[build-ffmpeg-windows] ERROR: %s\n' "$*" >&2; exit 1; }

fetch() {  # fetch <url> <sha256> <dest>
  curl --proto '=https' --tlsv1.2 --fail --location --retry 3 --silent --show-error "$1" -o "$3"
  [[ "$(sha256sum "$3" | cut -d' ' -f1)" == "$2" ]] || die "SHA-256 mismatch for $1; artifact not used"
}

command -v "$HOST-gcc" >/dev/null || die "missing $HOST-gcc (apt install mingw-w64)"
rm -rf "$WORK"; mkdir -p "$WORK/opus-src" "$WORK/ffmpeg-src" "$WORK/prefix" "$OUT/licenses/ffmpeg" "$OUT/licenses/opus"
fetch "$OPUS_URL" "$OPUS_SHA256" "$WORK/opus.tar.gz"
fetch "$FFMPEG_URL" "$FFMPEG_SHA256" "$WORK/ffmpeg.tar.xz"

log "libopus $OPUS_VERSION (static)"
tar -xzf "$WORK/opus.tar.gz" -C "$WORK/opus-src" --strip-components 1
# No stack protector or fortify: with MinGW they need libssp, which the static link would not find.
(cd "$WORK/opus-src" && CFLAGS="-O2 -D_FORTIFY_SOURCE=0" ./configure --host="$HOST" --prefix="$WORK/prefix" \
    --disable-shared --enable-static --disable-stack-protector --disable-doc --disable-extra-programs \
    >"$WORK/opus.log" 2>&1 && make -j "$JOBS" >>"$WORK/opus.log" 2>&1 \
    && make install >>"$WORK/opus.log" 2>&1) || { tail -30 "$WORK/opus.log" >&2; die "libopus build failed"; }

log "ffmpeg $FFMPEG_VERSION (LGPL, no --enable-gpl, no --enable-nonfree)"
tar -xJf "$WORK/ffmpeg.tar.xz" -C "$WORK/ffmpeg-src" --strip-components 1
# Same component list as the macOS build: decode WebM/Matroska, MP4/MOV and plain audio uploads; encode 16 kHz WAV,
# JPEG thumbnails and Ogg/Opus for external providers.
(cd "$WORK/ffmpeg-src" && PKG_CONFIG_LIBDIR="$WORK/prefix/lib/pkgconfig" ./configure \
    --prefix="$WORK/ffmpeg-install" --target-os=mingw32 --arch=x86_64 --cross-prefix="$HOST-" \
    --pkg-config=pkg-config --pkg-config-flags=--static --extra-ldflags=-static \
    --disable-everything --disable-autodetect --disable-doc --disable-debug --disable-ffplay \
    --disable-shared --enable-static --enable-ffmpeg --enable-ffprobe \
    --enable-libopus --enable-network --enable-w32threads \
    --enable-protocol=file,pipe,http,tcp \
    --enable-demuxer=matroska,mov,ogg,wav,mp3,aac,flac \
    --enable-muxer=wav,mjpeg,ogg,null \
    --enable-decoder=opus,vorbis,vp8,vp9,h264,aac,mp3,mp3float,flac,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le \
    --enable-encoder=pcm_s16le,mjpeg,libopus,wrapped_avframe \
    --enable-parser=opus,vorbis,vp8,vp9,h264,aac,mpegaudio,flac \
    --enable-filter=scale,format,aformat,aresample,anull,null,trim,atrim,setpts,asetpts,buffer,buffersink,abuffer,abuffersink \
    >"$WORK/ffmpeg-configure.log" 2>&1) || { tail -30 "$WORK/ffmpeg-configure.log" >&2
    tail -40 "$WORK/ffmpeg-src/ffbuild/config.log" >&2; die "ffmpeg configure failed"; }
grep -q -- '--enable-gpl' "$WORK/ffmpeg-src/ffbuild/config.mak" && die "ffmpeg was configured with --enable-gpl"
(cd "$WORK/ffmpeg-src" && make -j "$JOBS" >"$WORK/ffmpeg-build.log" 2>&1) \
  || { tail -30 "$WORK/ffmpeg-build.log" >&2; die "ffmpeg build failed"; }

install -m 755 "$WORK/ffmpeg-src/ffmpeg.exe" "$WORK/ffmpeg-src/ffprobe.exe" "$OUT/"
"$HOST-strip" "$OUT/ffmpeg.exe" "$OUT/ffprobe.exe"
cp "$WORK/ffmpeg-src/COPYING.LGPLv2.1" "$WORK/ffmpeg-src/COPYING.LGPLv3" "$WORK/ffmpeg-src/LICENSE.md" "$OUT/licenses/ffmpeg/"
printf 'Source: %s\nSHA-256: %s\nBuilt by: desktop/scripts/build-ffmpeg-windows.sh\n' "$FFMPEG_URL" "$FFMPEG_SHA256" \
  >"$OUT/licenses/ffmpeg/SOURCE"
cp "$WORK/opus-src/COPYING" "$OUT/licenses/opus/"
# Nothing outside Windows itself: only system DLLs may be imported.
for exe in "$OUT/ffmpeg.exe" "$OUT/ffprobe.exe"; do
  deps="$("$HOST-objdump" -p "$exe" | awk '/DLL Name:/ {print tolower($3)}' | sort -u)"
  echo "$(basename "$exe") imports: $(echo $deps)"
  bad="$(grep -vE '^(kernel32|user32|advapi32|bcrypt|ws2_32|shell32|ole32|secur32|psapi|msvcrt|ucrtbase|api-ms-win-.*)\.dll$' <<<"$deps" || true)"
  [[ -z "$bad" ]] || die "$(basename "$exe") needs non-system DLLs: $bad"
done
rm -rf "$WORK"
log "done: $OUT"
