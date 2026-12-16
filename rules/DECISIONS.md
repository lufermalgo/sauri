# Decisions

Why Sauri is the way it is. One entry per decision: what was decided, why, and what was rejected. Add an entry when you
make a choice that a later contributor would otherwise undo; code comments can point here (`See DECISIONS.md#d-003`).
Entries are never rewritten: a change of mind is a new entry that says which one it replaces.

## D-001

**Local first.** Recording, transcription, speakers and summaries run on the user's computer. External providers are opt-in
per task, and the app shows what leaves before it leaves. *Why:* conversations are private, and a meeting tool that
uploads them by default asks for trust it has not earned. *Rejected:* a cloud service as the default path.

## D-002

**Engines behind stable contracts.** Each capability (transcription, speakers, summaries, model hosting) is a separate
local service with an HTTP contract; the API chooses a local engine or an external provider by configuration. *Why:*
models change fast; swapping one must not touch the domain. *Rejected:* importing model libraries into the API process.

## D-003

**One heavy engine at a time.** Inference takes a PostgreSQL advisory lock (`backend/app/infra/engine_slot.py`), so
two workers never load large models at once. *Why:* the target machines have 8–16 GB shared between CPU and GPU, and
two models at once can push the computer into swap. *Rejected:* a per-engine queue with free concurrency.

## D-004

**A desktop app, not a Docker stack.** The app ships a relocatable runtime (Python, PostgreSQL, ffmpeg, engine binaries)
and supervises every process itself. *Why:* people who record meetings should not need Docker, and native engines need
direct access to the Apple GPU and Neural Engine. *Rejected:* Docker Desktop as a requirement. The earlier Compose stack
was removed from the repository; `scripts/migrate-from-docker/` still moves an old install's data into the app.

## D-005

**Loopback and pairing instead of accounts.** Services bind to `127.0.0.1`; the extension pairs with the app on the same
computer; native engines also check a per-recording capability token. *Why:* no server of ours means nothing to sign in to,
and nothing to breach. *Rejected:* email and password login for a local app.

## D-006

**Downloads are pinned and allow-listed.** Models and components carry SHA-256 hashes in
`scripts/engines/model-catalog.json`. The updater only follows the Releases of `lufermalgo/sauri`, checking every
redirect hop against a fixed list. *Why:* an app that installs code and models must not be redirectable to someone
else's files. *Consequence:* renaming or moving the releases repository strands installed apps. A new release location
ships first in a version that still reads the old one.

## D-007

**One public repository, Apache-2.0.** Code, releases and the landing page live in `lufermalgo/sauri`. *Why:* one place
for people to find, use and improve Sauri, with a licence that allows any use and protects contributors with a patent
grant, and does not license the Sauri name or logo. *Rejected:* a private code repository plus a separate public
downloads repository (the setup until version 0.2.3).

## D-008

**Spanish first on screen, English in code.** Text a person reads is written in Spanish first and kept in step in
English, in locale files only. Identifiers, comments and commits are English. *Why:* the first users speak Spanish;
contributors and tools work best with English code.

## D-009

**Speakers outside macOS: Senko's pipeline on ONNX Runtime, CPU only, no torch.** `backend/diar-engine/onnx_diarizer/`
reproduces Senko's Core ML path step by step (VAD, subsegments, features, CAM++ input, clustering with Sauri's grouping settings, D-015)
and runs pyannote segmentation 3.0 and CAM++ exported to ONNX from Senko's own pinned weights. *Why:* Senko's CPU and
CUDA paths need torch (about 3.4 GB) and give different input to CAM++ than the Mac does. *Consequence:* the
clustering code is a copy of Senko's (its package cannot be imported without torch outside macOS) and must follow
Senko's pinned commit; CAM++ on Core ML runs in FP16, so per-subsegment cosine against the Mac dips to about 0.998
while the ONNX model equals the FP32 original. *Rejected:* torch on CPU (size), sherpa-onnx's exports (a different
CAM++ statistics pooling than the Mac model).

## D-010

**Linux keeps the port block 41750–41755 and reserves it in the kernel.** The `.deb` installs
`/etc/sysctl.d/60-sauri-ports.conf`, adding 41750-41759 to `net.ipv4.ip_local_reserved_ports`, so outgoing connections never
take those ports from Linux's ephemeral range (32768–60999). *Why:* moving the block below 32768 would need an
extension version that searches two blocks while Mac 0.2.x is still in use. *Consequence:* on a Linux machine that
runs Sauri without the package (development), a port can still be taken by chance; the app then names the port and
does not start half-way, as on every system.

## D-011

**The Linux AppImage is assembled by Sauri, not by electron-builder's AppImage target.** `package-appimage.mjs` takes
the app electron-builder unpacked for the `.deb`, adds Sauri's `AppRun` (`desktop/linux/AppRun.sh`) and `secret-tool`,
and packs it with the static runtime and `mksquashfs` of electron-builder's toolset 1.0.3 (pinned by SHA-256 inside
electron-builder). *Why:* electron-builder's `AppRun` adds `--no-sandbox` whenever `unshare -Ur` fails (Ubuntu 24.04
with AppArmor, or kernels without user namespaces), and its default toolset needs `libfuse.so.2`, which Ubuntu 24.04
and Fedora no longer ship. *Consequence:* Sauri's `AppRun` checks glibc, user namespaces and missing desktop
libraries before Electron starts and, instead of running unsandboxed, says what to do (on Ubuntu 24.04: install the
`.deb`); its messages come from `desktop/src/locales` (`appimage.*`). The AppImage has no AppArmor profile and no
kernel port reservation (D-010): both need root. *Rejected:* a `pkexec`-installed AppArmor profile for
`/tmp/.mount_Sauri*` (asks for the administrator password and leaves a broad profile; the `.deb` does it properly).
*Signals:* mounted, the type2 runtime execs `AppRun` and `AppRun` execs Sauri, so the AppImage's process is Sauri and
a stop reaches it directly; the FUSE server unmounts only when every process holding its keepalive pipe has exited.
Run extracted (no FUSE), the runtime stays as the parent, waits and passes no signal on, so `AppRun` stays between
them there: it passes a stop on and stops Sauri when the runtime goes away.
*Updates:* the `.deb` goes to the system installer; an AppImage (`$APPIMAGE` set) replaces its own file. The verified
AppImage is extracted so the new core migrates the data first, then renamed over `$APPIMAGE` in one step, and Sauri
starts again through `$APPIMAGE` from the system's `/bin/sh`, which waits for the old process to exit: Electron's
relaunch helper runs from the old mount, which goes away with the old process. The old file stays as `.<name>-previous` until the new version's services start.
Not writable (an AppImage in `/opt`): Sauri says where the new file is, as for the `.deb`.

## D-012

**The Windows CUDA backend stays in `components\cuda`; whisper.cpp and llama.cpp run from its folder.** The
downloadable `gpu-cuda-windows-x64` (catalog kind `accelerator`) unpacks to `components\cuda\{whisper,llama}\ggml-cuda.dll`
beside the CUDA runtime and cuBLAS DLLs. The desktop app sets `SAURI_GGML_CUDA_DIR` for the host, ASR and LLM engines;
`portable.ggml_backend_launch` then starts each whisper.cpp or llama.cpp program with `<component>\<project>` as its
working folder and the component's root first on `PATH`. *Why:* ggml looks for backends only in the program's folder
and the working folder, loading CUDA before Vulkan, so both programs pick CUDA first and llama.cpp skips the same card
seen through Vulkan; the component's DLLs resolve through `PATH` because ggml loads backends by full path. Nothing is
written into the install folder, which an update replaces whole. *Rejected:* unpacking over `runtime\bin` (lost on
every update, and the CUDA libraries would sit twice, once per project); `GGML_BACKEND_PATH` (ggml loads it after
Vulkan, so both programs would keep choosing Vulkan). *Consequence:* the accelerator counts as in use by transcription
and summaries, so it is never removed from under a running program. A first run adds it only when NVML reports a card
and driver able to run the CUDA 12 build, and the catalog lists it only once its asset is published.

## D-013

**The speaker models' ONNX files carry a fixed producer version.** `backend/diar-engine/tools/export_onnx.py` writes
`producer_version` `2.8.0` (the torch that first exported them) into both files, whatever torch runs the export.
*Why:* the engine checks each file against `onnx_diarizer/models.json` before loading it, and the files ship in the
published `diar-*` components, so a new hash would make an app with new pins reject every installed component.
torch's exporter otherwise writes its own version into the file, and moving from torch 2.8.0 to 2.15.0 changed nothing
else: the graphs and weights came out byte-identical. *Consequence:* a torch upgrade that keeps the graph keeps the
hashes, and the CI hash check against `models.json` then proves it. If an upgrade changes the graph, the hashes change,
`models.json` moves with new components for Windows and Linux in the same release, and the stamp moves to that torch.

## D-014

**One job queue and one object store: PostgreSQL and a folder on disk.** The worker's jobs live in the app's own
PostgreSQL database (`backend/app/infra/queue_postgres.py`) and recordings in the Recordings folder
(`backend/app/infra/object_store_fs.py`); the engines read each recording in place from `SAURI_RECORDINGS_DIR`.
`QUEUE_KIND` and `OBJECT_STORE_KIND` accept only `postgres` and `filesystem`, their defaults. *Why:* the desktop app
always ran these two, and the RabbitMQ queue and S3 (MinIO) store only served the Docker stack that D-004 removed;
keeping them meant two more clients (`aio-pika`, `boto3`) in every runtime and code paths no installation exercised.
*Rejected:* keeping them as optional backends. `scripts/migrate-from-docker/` still reads an old install's MinIO through
the backend's `migrate` extra (`uv run --extra migrate`), never part of the app's runtime.

## D-015

**Speaker grouping depends on the meeting's length.** Senko groups voices with spectral clustering below 20 minutes and
UMAP + HDBSCAN above; `backend/diar-engine/speaker_grouping.py` tunes both pipelines (Core ML and ONNX) the same way.
Below 20 minutes two groups are joined from a voice similarity of 0.78; from 20 minutes on, from 0.85, the fragments
HDBSCAN leaves unassigned go to the nearest speaker, and UMAP runs with a fixed seed. *Why:* 0.78 fixed one person
split into several speakers in short clips, but in long meetings it joined different people whose voices sit between
0.78 and 0.85, and the unassigned fragments formed an extra "speaker" that pulled real ones into it. Measured on 11
real meetings of 41 to 125 minutes: 8 came out with the same speakers to the tenth of a minute, and the other 3 gained
3, 2 and 1 speakers that had been folded into another one; in the first two the transcript shows different people
(one side of the meeting asking the other) inside the folded speaker. *Consequence:* a long meeting may show one person as
two speakers; naming both the same is the fix, and is cheaper than recovering a person who was never separated. The
seed makes each long meeting take a few seconds more (up to about 15 s on the meetings measured) and gives the same speakers on every
run. *Rejected:* one threshold for both lengths (no single value fixes both cases); 0.82 (in one of those meetings it
still joined two voices that 0.85 keeps apart).

## D-016

**A paragraph's speaker is corrected on the words, and the correction outlives a new speaker run.** Moving a
transcript paragraph to another speaker (`PUT .../speaker-review/revisions/{n}/words`) rewrites that range's word
assignments in the active speaker revision, marks them `corrected`, and gives the transcript segments under those words
the speaker who says most of them, because summaries read speakers per segment. A name that is not yet in the meeting
adds a speaker, numbered after the last one. *Why:* paragraphs are not stored (they are regrouped from the words on
every read), so the word range is the only stable thing to correct; changing the segments too makes the next summary
attribute the text the same way the transcript does. *Consequence:* a new speaker run moves every corrected word to the
new speaker matched with its old one (`carry_over.py`), or adds a speaker with the old name when there is no match; a
new transcript keeps the mark through the time-overlap remap. An existing summary keeps its text, with the chosen
names; it follows the correction when it is generated again. A speaker left without words stays in the review.
*Rejected:* storing corrections apart and applying them at read time (every reader of speakers would need it).

