#!/usr/bin/env bash
# Exercise a built Windows runtime with nothing but itself and Windows (unit W3; Requirements 1.6, 17.5).
#
#   verify-runtime-windows.sh <runtime folder>
#
# Checks: every Python component imports; PostgreSQL starts on 127.0.0.1 with a password and stops in order;
# whisper.cpp, llama.cpp and ffmpeg run; the speaker component finds the 2 voices of the synthetic recording on ONNX
# Runtime; every DLL a binary imports is in the runtime or in Windows itself; no torch; the longest path of the
# installed app and of the speaker component fits the 200-character budget measured from %LOCALAPPDATA%.
set -euo pipefail

R="$(cd "$(cygpath -u "${1:?usage: verify-runtime-windows.sh <runtime folder>}")" && pwd)"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PY="$R/python/python.exe"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
log() { printf '[verify-runtime-windows] %s\n' "$*"; }
die() { printf '[verify-runtime-windows] ERROR: %s\n' "$*" >&2; exit 1; }
win() { cygpath -w "$1"; }
# Bytecode and numba's compiled cache go to a scratch folder: the runtime and its components must stay as their
# manifest pins them (umap and pynndescent compile on import and would otherwise cache next to their sources).
export PYTHONPYCACHEPREFIX="$(win "$TMP/pycache")" NUMBA_CACHE_DIR="$(win "$TMP/numba")"

# The installed app is %LOCALAPPDATA%\Programs\Sauri\resources\runtime\…; components install under %LOCALAPPDATA%\Sauri.
PREFIX='Programs\Sauri\resources\runtime\'
BUDGET=200

log "python $("$PY" -I -B -c 'import sys; print(sys.version.split()[0])')"
for c in core:fastapi,sqlalchemy,asyncpg,alembic,uvicorn,argon2,jwt,aio_pika host-engine:fastapi,uvicorn,httpx \
         asr-engine:fastapi,uvicorn,pydantic,boto3,httpx llm-engine:fastapi,uvicorn,httpx \
         diar:fastapi,onnxruntime,umap,hdbscan,sklearn; do
  name="${c%%:*}"; mods="${c#*:}"
  PYTHONPATH="$(win "$R/components/$name")" PYTHONNOUSERSITE=1 PYTHONSAFEPATH=1 "$PY" -c "import $mods" \
    || die "component $name: import $mods failed"
  log "component $name: import $mods ok"
done
PYTHONPATH="$(win "$R/components/diar")" PYTHONNOUSERSITE=1 "$PY" -c "import torch" 2>/dev/null \
  && die "the speaker component can import torch"
PYTHONPATH="$(win "$R/components/core");$(win "$ROOT/backend")" PYTHONNOUSERSITE=1 "$PY" -c "import app.main, app.worker" \
  || die "the API and the worker do not import with the runtime"
log "app.main and app.worker import"

log "postgresql over TCP with a password"
printf 'synthetic-ci-password\n' >"$TMP/pw"
"$R/pg/bin/initdb.exe" -D "$(win "$TMP/pgdata")" -U sauri --auth=scram-sha-256 --pwfile="$(win "$TMP/pw")" -E UTF8 \
  --no-locale >/dev/null
"$R/pg/bin/pg_ctl.exe" -D "$(win "$TMP/pgdata")" -o "-c listen_addresses=127.0.0.1 -p 41799" \
  -l "$(win "$TMP/pg.log")" -w start
PGPASSWORD=synthetic-ci-password "$R/pg/bin/psql.exe" -h 127.0.0.1 -p 41799 -U sauri -d postgres -Atc "select version()"
"$R/pg/bin/pg_ctl.exe" -D "$(win "$TMP/pgdata")" -m fast -w stop

log "engines"
"$R/bin/whisper/whisper-cli.exe" --help >"$TMP/w.txt" 2>&1 || true
grep -q -- "--model" "$TMP/w.txt" || { cat "$TMP/w.txt"; die "whisper-cli does not start"; }
"$R/bin/whisper/whisper-vad-speech-segments.exe" --help >"$TMP/v.txt" 2>&1 || true
grep -qi -- "vad" "$TMP/v.txt" || { cat "$TMP/v.txt"; die "whisper-vad-speech-segments does not start"; }
"$R/bin/llama/llama-server.exe" --version 2>&1 | grep -E "^version|^built with" || die "llama-server does not start"
"$R/bin/llama/llama-server.exe" --list-devices 2>&1 | tail -5

log "ffmpeg"
"$R/bin/ffmpeg.exe" -nostdin -v error -y -i "$(win "$ROOT/extension/src/fixtures/synthetic-av.webm")" -vn -ac 1 \
  -ar 16000 -c:a pcm_s16le "$(win "$TMP/a.wav")"
"$R/bin/ffmpeg.exe" -nostdin -v error -y -i "$(win "$TMP/a.wav")" -c:a libopus -b:a 24000 -f ogg "$(win "$TMP/a.ogg")"
"$R/bin/ffprobe.exe" -v error -show_entries format=duration -of csv=p=0 "$(win "$TMP/a.ogg")"
"$R/bin/ffmpeg.exe" -hide_banner -buildconf | grep -q -- '--enable-gpl' && die "ffmpeg was built with --enable-gpl"

log "speakers (ONNX) on the synthetic two-voice recording"
"$R/bin/ffmpeg.exe" -nostdin -v error -y -i "$(win "$ROOT/backend/tests/diar_engine/fixtures/two-voices-es.opus")" \
  -ac 1 -ar 16000 -c:a pcm_s16le "$(win "$TMP/d.wav")"
cp -r "$ROOT/backend/diar-engine/onnx_diarizer" "$TMP/onnx_diarizer"
PYTHONPATH="$(win "$TMP");$(win "$R/components/diar")" PYTHONNOUSERSITE=1 NUMBA_CACHE_DIR="$(win "$TMP/numba")" \
  SAURI_DIAR_ONNX_MODELS="$(win "$R/components/diar/sauri-onnx-models")" "$PY" -c "
import sys
from onnx_diarizer import OnnxDiarizer
r = OnnxDiarizer(mer_cos=0.78, min_duration_on=0.0, min_duration_off=0.0, warmup=False).diarize(sys.argv[1], accurate=True)
n = len({s['speaker'] for s in r['raw_segments']}); print('speakers:', n); sys.exit(n != 2)" "$(win "$TMP/d.wav")" \
  || die "the speaker component did not find the 2 voices"

log "torch, path length and DLL imports"
"$PY" -I -B - "$(win "$R")" "$PREFIX" "$BUDGET" <<'PY'
import os, struct, sys
root, prefix, budget = sys.argv[1], sys.argv[2], int(sys.argv[3])
system = os.path.join(os.environ.get("SYSTEMROOT", r"C:\Windows"), "System32")

def imports(path):
    """DLL names a PE file imports (import directory only; delay-loaded DLLs are optional by design)."""
    with open(path, "rb") as f: data = f.read()
    if data[:2] != b"MZ": return []
    pe = struct.unpack_from("<I", data, 0x3C)[0]
    if data[pe:pe + 4] != b"PE\0\0": return []
    sections_count = struct.unpack_from("<H", data, pe + 6)[0]
    opt_size = struct.unpack_from("<H", data, pe + 20)[0]
    opt = pe + 24
    magic = struct.unpack_from("<H", data, opt)[0]
    dirs = opt + (112 if magic == 0x20B else 96)
    rva, size = struct.unpack_from("<II", data, dirs + 8)
    if not rva: return []
    sections = []
    for i in range(sections_count):
        s = opt + opt_size + 40 * i
        vsize, vaddr, rsize, raddr = struct.unpack_from("<IIII", data, s + 8)
        sections.append((vaddr, max(vsize, rsize), raddr))
    def offset(r):
        for vaddr, length, raddr in sections:
            if vaddr <= r < vaddr + length: return raddr + r - vaddr
        raise ValueError("rva outside sections")
    names, at = [], offset(rva)
    while True:
        name_rva = struct.unpack_from("<I", data, at + 12)[0]
        if not name_rva: break
        start = offset(name_rva); end = data.index(b"\0", start)
        names.append(data[start:end].decode("ascii", "replace")); at += 20
    return names

# Wheels repaired by delvewheel keep their DLLs in <package>.libs at the top of the component, added to the DLL search
# path when the package is imported.
vendored = {}
components = os.path.join(root, "components")
for component in os.listdir(components):
    for entry in os.listdir(os.path.join(components, component)):
        libs = os.path.join(components, component, entry)
        if entry.endswith(".libs") and os.path.isdir(libs):
            vendored.setdefault(component, set()).update(n.lower() for n in os.listdir(libs))

def is_torch(rel):
    """torch itself, not the array-API shims that scipy and scikit-learn carry under array_api_compat/torch."""
    parts = rel.lower().split(os.sep)
    return parts[0] == "components" and len(parts) > 2 and (parts[2] == "torch" or parts[2].startswith("torch-"))

problems, longest, binaries, torch = [], ("", 0), 0, set()
for dirpath, dirs, files in os.walk(root):
    for name in files:
        path = os.path.join(dirpath, name)
        rel = os.path.relpath(path, root)
        # The speaker component is downloaded into %LOCALAPPDATA%\Sauri\components, not installed with the app.
        shown = ("Sauri\\" if rel.startswith("components" + os.sep + "diar" + os.sep) else prefix) + rel
        if len(shown) > longest[1]: longest = (shown, len(shown))
        if is_torch(rel): torch.add(os.sep.join(rel.split(os.sep)[:3]))
        if not name.lower().endswith((".exe", ".dll", ".pyd")): continue
        binaries += 1
        # PostgreSQL loads pg\lib modules into postgres.exe, so they resolve against pg\bin.
        in_pg_lib = os.path.relpath(dirpath, root).replace(os.sep, "/").startswith("pg/lib")
        for dll in imports(path):
            low = dll.lower()
            if low.startswith(("api-ms-win-", "ext-ms-")): continue
            if os.path.exists(os.path.join(dirpath, dll)) or os.path.exists(os.path.join(system, dll)): continue
            if in_pg_lib and (low == "postgres.exe" or os.path.exists(os.path.join(root, "pg", "bin", dll))): continue
            # Python extension modules find python311.dll and the DLLs folder through the interpreter.
            if name.lower().endswith(".pyd") and os.path.exists(os.path.join(root, "python", dll)): continue
            if os.path.exists(os.path.join(root, "python", "DLLs", dll)): continue
            parts = rel.split(os.sep)
            if parts[0] == "components" and low in vendored.get(parts[1], ()): continue
            # numba's optional TBB threading layer; without the tbb package numba uses its own workqueue.
            if low == "tbb12.dll" and name.lower().startswith("tbbpool"): continue
            # Vulkan and CUDA come from the graphics driver; ggml loads its backends only when they are there.
            if low in ("vulkan-1.dll", "nvcuda.dll") or (low.startswith(("cudart64_", "cublas")) and "ggml-cuda" in name):
                continue
            problems.append(f"{rel} imports {dll}, which is neither next to it nor in Windows")
problems += [f"torch found: {package}" for package in sorted(torch)]
print(f"{binaries} binaries checked; longest path under %LOCALAPPDATA%: {longest[1]} characters ({longest[0]})")
if longest[1] > budget: problems.append(f"the longest path is {longest[1]} characters (budget {budget})")
if problems:
    print("\n".join(problems), file=sys.stderr); sys.exit(1)
PY

log "every tree still matches the manifest"
"$PY" -I -B - "$(win "$R")" <<'PY' || die "the check changed the runtime it checked"
import hashlib, json, os, sys
root = sys.argv[1]
def tree(base):
    lines = []
    for dirpath, dirs, names in os.walk(base):
        dirs.sort()
        for name in sorted(names):
            path = os.path.join(dirpath, name)
            with open(path, "rb") as handle:
                digest = hashlib.sha256(handle.read()).hexdigest()
            lines.append(f"{os.path.relpath(path, base).replace(os.sep, '/')}\0{digest}\n")
    return hashlib.sha256("".join(lines).encode()).hexdigest()
manifest = json.load(open(os.path.join(root, "runtime-manifest.json"), encoding="utf-8"))
changed = [a["path"] for a in manifest["artifacts"] if "tree_sha256" in a and tree(os.path.join(root, a["path"])) != a["tree_sha256"]]
if changed:
    print("changed since the manifest: " + ", ".join(changed), file=sys.stderr); sys.exit(1)
PY
log "ok"
