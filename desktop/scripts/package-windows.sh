#!/usr/bin/env bash
# Builds desktop/out/Sauri-<version>-win-x64.exe (per-user NSIS installer) and Sauri-<version>-win-x64.zip (what the
# updater downloads), each with its .sha256, in Git Bash on Windows x64, from a runtime made by
# build-runtime-windows.sh. The speaker component (components/diar) is left out, as on macOS: it is downloaded on
# first use. Then the checks of Requirement 17.5: the packaged runtime is the staged one and every binary equals the
# manifest, no torch, and the longest installed path measured from %LOCALAPPDATA% fits 200 characters.
#
# Usage: desktop/scripts/package-windows.sh <runtime folder>   (or SAURI_RUNTIME_DIR)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DESKTOP="$ROOT/desktop"
OUT="$DESKTOP/out"
BUDGET=200

die() { printf '[package-windows] ERROR: %s\n' "$*" >&2; exit 1; }
log() { printf '[package-windows %s] %s\n' "$(date +%H:%M:%S)" "$*"; }
[[ "$(uname -s)" == MINGW64* || "$(uname -s)" == MSYS* ]] || die "run in Git Bash on Windows x64"
RUNTIME="$(cygpath -u "${1:-${SAURI_RUNTIME_DIR:-}}")"
[[ -n "$RUNTIME" && -f "$RUNTIME/runtime-manifest.json" ]] || die "no runtime at '$RUNTIME'; run build-runtime-windows.sh"
grep -q '"platform": "windows-x64"' "$RUNTIME/runtime-manifest.json" || die "$RUNTIME is not a Windows x64 runtime"

cd "$ROOT"
log "portal"
VITE_API_BASE_URL= npm run build -w frontend
log "app code"
npm run build -w desktop
log "stage"
node desktop/scripts/stage.mjs --runtime "$(cygpath -w "$RUNTIME")" --portal frontend/dist

log "electron-builder"
rm -rf "$OUT"
(cd "$DESKTOP" && npx --no-install electron-builder --win --x64 --publish never)

version="$(node -p 'require("./desktop/package.json").version')"
exe="$OUT/Sauri-$version-win-x64.exe"
zip="$OUT/Sauri-$version-win-x64.zip"
unpacked="$OUT/win-unpacked"
[[ -f "$exe" && -f "$zip" && -f "$unpacked/Sauri.exe" ]] || { ls -la "$OUT"; die "electron-builder did not make the installer and the zip"; }

log "checks"
node desktop/scripts/verify-package.mjs "$(cygpath -w "$unpacked")" "$(cygpath -w "$RUNTIME")"
[[ -d "$unpacked/resources/runtime/python" ]] || die "the package has no runtime"
[[ ! -e "$unpacked/resources/runtime/components/diar" ]] || die "the speaker component must not ship"
# Installed as %LOCALAPPDATA%\Programs\Sauri\…; the speaker component as %LOCALAPPDATA%\Sauri\components\diar\….
node - "$(cygpath -w "$unpacked")" "$(cygpath -w "$RUNTIME/components/diar")" "$BUDGET" <<'JS'
const fs = require("node:fs");
const path = require("node:path");
const [unpacked, diar, budget] = process.argv.slice(2);
const problems = [];
let longest = "";
function walk(base, prefix, dir = base) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(base, prefix, full);
    else {
      const rel = prefix + path.relative(base, full);
      if (rel.length > longest.length) longest = rel;
      // torch itself at a package root; scipy and scikit-learn carry harmless array_api_compat\torch shims.
      if (/(^|\\)(components\\[^\\]+|site-packages)\\torch(-[^\\]*)?(\\|$)/i.test(rel)) problems.push(`torch found: ${rel}`);
    }
  }
}
walk(unpacked, "Programs\\Sauri\\");
if (fs.existsSync(diar)) walk(diar, "Sauri\\components\\diar\\");
console.log(`longest path under %LOCALAPPDATA%: ${longest.length} characters (${longest})`);
if (longest.length > Number(budget)) problems.push(`the longest path has ${longest.length} characters (budget ${budget})`);
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
JS

# The format the updater parses: "<hex>  <file name>".
for file in "$exe" "$zip"; do
  printf '%s  %s\n' "$(sha256sum <"$file" | cut -d' ' -f1)" "$(basename "$file")" >"$file.sha256"
done
du_mb() { du -sm "$1" | cut -f1; }
summary="installer $(du_mb "$exe") MB, zip $(du_mb "$zip") MB, installed $(du_mb "$unpacked") MB"
log "$summary"
[[ -z "${GITHUB_STEP_SUMMARY:-}" ]] || printf '### Windows package\n\n%s\n' "$summary" >>"$GITHUB_STEP_SUMMARY"

rm -rf "$unpacked" "$OUT"/builder-*.yml "$OUT"/*.blockmap "$DESKTOP/.stage"
ls -l "$OUT"
