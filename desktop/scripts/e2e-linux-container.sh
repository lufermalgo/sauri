#!/usr/bin/env bash
# Runs e2e-linux.mjs against the AppImage inside a clean container of another distribution, as a person (not root),
# with only what a minimal desktop of that distribution brings (GTK 3, NSS, ALSA, GBM, CUPS, fonts, a display).
# Usage: e2e-linux-container.sh <image> <AppImage file>   (on a GitHub runner: needs RUNNER_TEMP, Docker and Node)
#
# Containers have no /dev/fuse, so the AppImage runs with APPIMAGE_EXTRACT_AND_RUN=1 (the FUSE mount is tested on
# the host). Docker's default seccomp profile blocks the user namespaces Chrome's sandbox needs, so the container
# runs with seccomp=unconfined, like a normal desktop; the app itself is never started with --no-sandbox.
set -euo pipefail

image="$1"
appimage="$(readlink -f "$2")"
repo="$(cd "$(dirname "$0")/../.." && pwd)"
node_dir="$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")"
work="${RUNNER_TEMP:?}/container-e2e"
name="sauri-e2e-$$"
uid="$(id -u)"

case "$image" in
  fedora*)
    install="dnf -y -q install gtk3 nss alsa-lib mesa-libgbm cups-libs xorg-x11-server-Xvfb procps-ng util-linux-core \
      shadow-utils libstdc++ ca-certificates dejavu-sans-fonts" ;;
  debian*)
    install="apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends \
      libgtk-3-0 libnss3 libasound2 libgbm1 libcups2 xvfb procps ca-certificates fonts-dejavu-core" ;;
  ubuntu*)
    install="apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends \
      libgtk-3-0t64 libnss3 libasound2t64 libgbm1 libcups2t64 xvfb procps ca-certificates fonts-dejavu-core" ;;
  archlinux*)
    install="pacman -Syu --noconfirm --needed gtk3 nss alsa-lib mesa libcups xorg-server-xvfb procps-ng ttf-dejavu" ;;
  opensuse*)
    install="zypper -n -q install libgtk-3-0 mozilla-nss libasound2 libgbm1 libcups2 xorg-x11-server-Xvfb procps \
      util-linux shadow libstdc++6 ca-certificates-mozilla dejavu-fonts" ;;
  *) echo "no package list for $image" >&2; exit 2 ;;
esac

mkdir -p "$work/app-home"
# The engine evidence reads the runtime's own tools from an extracted copy, as on the host.
(cd "$work" && "$appimage" --appimage-extract >/dev/null)

docker pull -q "$image" >/dev/null
digest="$(docker image inspect --format '{{index .RepoDigests 0}}' "$image")"
echo "image: $digest"
[ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "Container image for this run: \`$digest\`" >> "$GITHUB_STEP_SUMMARY"

docker run -d --name "$name" --security-opt seccomp=unconfined --shm-size=1g \
  -v "$RUNNER_TEMP:$RUNNER_TEMP" -v "$repo:$repo:ro" -v "$node_dir:/opt/node:ro" \
  "$image" sleep infinity >/dev/null
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT

docker exec "$name" sh -c "$install"
docker exec "$name" sh -c "id -u $uid >/dev/null 2>&1 || useradd -m -u $uid person"

docker exec --user "$uid" -w "$work" \
  -e HOME="$work/app-home" -e LANG=C.UTF-8 -e APPIMAGE_EXTRACT_AND_RUN=1 \
  -e SAURI_E2E_APP="$appimage" -e SAURI_E2E_RUNTIME="$work/squashfs-root/resources/runtime" \
  -e SAURI_E2E_HOME="$work/app-home" -e SAURI_E2E_FIXTURE -e SAURI_E2E_SCRIPT -e SAURI_E2E_LABEL \
  -e GITHUB_STEP_SUMMARY -e REPO="$repo" \
  "$name" bash -c 'Xvfb :99 -screen 0 1280x800x24 -nolisten tcp >/dev/null 2>&1 &
    for _ in $(seq 50); do [ -e /tmp/.X11-unix/X99 ] && break; sleep 0.2; done
    export DISPLAY=:99
    exec /opt/node/bin/node "$REPO/desktop/scripts/e2e-linux.mjs"'
