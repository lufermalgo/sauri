"""Pack a folder as a downloadable component archive and print the numbers its catalog entry pins.

    python3 desktop/scripts/pack-component.py <folder> <component> <archive.tar.gz>

Every member sits under ``<component>/`` (host-engine unpacks nothing else into components/<component>), and the
archive is reproducible: sorted entries, fixed times, owners and modes, and a gzip header without a timestamp.
Prints JSON with ``file``, ``size``, ``sha256``, ``tree_sha256`` and ``unpacked_size``; ``tree_sha256`` is computed
as host-engine checks it after unpacking (sorted walk, ``path\\0sha256`` lines, forward slashes on every system).
"""

from __future__ import annotations

import gzip
import hashlib
import json
import os
import sys
import tarfile


def sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def pack(base: str, component: str, target: str) -> dict[str, object]:
    lines, files, dirs, size = [], [], [], 0
    for dirpath, subdirs, names in os.walk(base):
        subdirs.sort()
        dirs.append(dirpath)
        for name in sorted(names):
            path = os.path.join(dirpath, name)
            if os.path.islink(path):
                sys.exit(f"links are not allowed in a component: {path}")
            rel = os.path.relpath(path, base).replace(os.sep, "/")
            size += os.path.getsize(path)
            lines.append(f"{rel}\0{sha256(path)}\n")
            files.append(path)
    tree = hashlib.sha256("".join(lines).encode()).hexdigest()

    def arcname(path: str) -> str:
        return component if path == base else f"{component}/" + os.path.relpath(path, base).replace(os.sep, "/")

    entries = sorted([(d, True) for d in dirs] + [(f, False) for f in files], key=lambda e: arcname(e[0]).split("/"))
    with open(target, "wb") as raw, \
            gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0, compresslevel=6) as gz, \
            tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tar:  # fmt: skip
        for path, is_dir in entries:
            item = tarfile.TarInfo(arcname(path))
            item.uid = item.gid = 0
            item.uname = item.gname = ""
            item.mtime = 1700000000
            if is_dir:
                item.type, item.mode = tarfile.DIRTYPE, 0o755
                tar.addfile(item)
            else:
                item.size, item.mode = os.path.getsize(path), 0o644
                with open(path, "rb") as handle:
                    tar.addfile(item, handle)
    digest = sha256(target)
    with open(target + ".sha256", "w", encoding="utf-8", newline="\n") as handle:
        handle.write(f"{digest}  {os.path.basename(target)}\n")
    return {"file": os.path.basename(target), "size": os.path.getsize(target), "sha256": digest,
            "tree_sha256": tree, "unpacked_size": size}  # fmt: skip


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    print(json.dumps(pack(sys.argv[1], sys.argv[2], sys.argv[3])))
