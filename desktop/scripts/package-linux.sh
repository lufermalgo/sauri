#!/usr/bin/env bash
# Builds desktop/out/Sauri-<version>-linux-amd64.deb, then Sauri-<version>-linux-x86_64.AppImage from the same unpacked
# app (package-appimage.mjs), each with its .sha256, on Ubuntu 22.04 from a Linux runtime made by build-runtime-linux.sh
# (SAURI_RUNTIME_DIR, default desktop/runtime). The speaker component (components/diar) is left out, as on macOS: it
# is downloaded on first use.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DESKTOP="$ROOT/desktop"
RUNTIME="${SAURI_RUNTIME_DIR:-$DESKTOP/runtime}"
OUT="$DESKTOP/out"

die() { printf '[package-linux] ERROR: %s\n' "$*" >&2; exit 1; }
[[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]] || die "requires Linux x86_64"
[[ -f "$RUNTIME/runtime-manifest.json" ]] || die "no runtime at $RUNTIME; run desktop/scripts/build-runtime-linux.sh"

cd "$ROOT"
VITE_API_BASE_URL= npm run build -w frontend
npm run build -w desktop
node desktop/scripts/stage.mjs --runtime "$RUNTIME" --portal frontend/dist

# fpm resolves script paths from its own working folder, so the prerm goes in with an absolute path.
node -e '
  const fs = require("node:fs");
  const [base, prerm, target] = process.argv.slice(1);
  const config = JSON.parse(fs.readFileSync(base, "utf8"));
  config.deb = { ...config.deb, fpm: ["--before-remove", prerm] };
  fs.writeFileSync(target, JSON.stringify(config, null, 2));
' "$DESKTOP/electron-builder.json" "$DESKTOP/linux/before-remove.sh" "$DESKTOP/.stage/electron-builder-linux.json"

rm -rf "$OUT"
(cd "$DESKTOP" && npx --no-install electron-builder --linux deb --x64 --config .stage/electron-builder-linux.json \
  --publish never)

deb="$(ls "$OUT"/Sauri-*-linux-amd64.deb)"
contents="$(dpkg-deb -c "$deb")"
grep -q './opt/Sauri/resources/runtime/python/bin/python3' <<<"$contents" || die "the package has no runtime"
grep -q './opt/Sauri/resources/linux/reserved-ports.sh' <<<"$contents" || die "the package has no port script"
grep -q './opt/Sauri/resources/apparmor-profile' <<<"$contents" || die "the package has no AppArmor profile"
! grep -q '/site-packages/torch/\|/components/torch/' <<<"$contents" || die "the package contains torch"
! grep -q './opt/Sauri/resources/runtime/components/diar/' <<<"$contents" || die "the speaker component must not ship"
dpkg-deb -I "$deb" | grep -E '^ (Package|Version|Architecture|Depends|Installed-Size):'
(cd "$OUT" && sha256sum "$(basename "$deb")" >"$(basename "$deb").sha256")

node "$DESKTOP/scripts/package-appimage.mjs"
rm -rf "$OUT/linux-unpacked" "$OUT"/builder-*.yml "$DESKTOP/.stage"
ls -l "$OUT"
