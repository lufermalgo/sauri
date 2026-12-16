# Releasing Sauri

How a maintainer cuts a desktop release. Sauri ships for three platforms (macOS on Apple silicon, Windows x64, Linux
x64) and every release follows the same order for all of them ([release order](#release-order)). Today the Mac package
is built by hand on an Apple-silicon Mac; the Windows and Linux runtimes and packages are built by their workflows in
`.github/workflows/` on GitHub's runners. What runs inside the app is in [`HUMAN_MODEL.md`](HUMAN_MODEL.md).

## Release order

A feature or fix is not done for users until it reaches every platform. For each release:

1. **Same commit, same version.** Bump the version once (step 1 below) and build every platform from that merged
   commit of `main`. Never publish one platform from a different commit.
2. **Each platform ships when it is green.** The CI on that commit is green: the Linux jobs and the portable checks on
   `windows-latest` and `ubuntu-22.04` (there is no macOS runner; tests pinned to `mac` cover macOS behaviour). Each platform also needs its own clean-machine end-to-end test: the Windows and Linux package
   workflows, and the Mac smoke test below. A platform ships as soon as its own test passes. It does not wait for the
   others. A platform that fails waits for the next version, and the notes say so.
3. **Components first.** A downloadable component that changed (the speaker runtime, one per platform) is published as
   its own `diar-<x>` release with `--latest=false` ([section 5](#5-downloadable-components)).
4. **Then the catalog.** A pull request adds or updates the component's entry in `scripts/engines/model-catalog.json`
   with the published asset's real `sha256`, `tree_sha256` and sizes, and `platforms` set. Never point the catalog at
   an asset that is not published.
5. **Then the app, platform by platform.** Start the Windows and Linux package workflows on the commit that includes
   the catalog, and build the Mac package from that same commit.
   - Publish `v<v>` with the Mac files as soon as the Mac smoke test passes (step 3 below). The Mac package takes
     minutes; Linux takes about 40 minutes and Windows about 70.
   - Add each other platform's files to the same release with `gh release upload` once its whole run is green.
   - Each installed app takes the newest release that carries its own platform's file and `.sha256`
     (`pickRelease` in `desktop/src/main/updater.ts`). A release without the Windows file just leaves Windows on the
     previous version.
   - Until every platform is in, the notes say which files are still on their way; edit the notes when they arrive.
6. **Then the landing, as each platform is published.** Update that platform's keys in the release config of
   `landing/index.html` and `landing/en/index.html` ([section 6](#6-update-the-landing)), keep the others at their
   previous version, and check every link live. Windows and Linux can share one landing change when they arrive close
   together.
7. **Then the extension**, if it changed: the publisher submits it to the Chrome Web Store ([section 7](#7-the-chrome-extension)).

Windows and Linux builds are not signed. A first release for a platform is published as a trial version, with a
visible note on the landing for what has not been tested on a real machine (for example a graphics card).

## What ships, and where

| Piece | Built by | Published to | How users get it |
|---|---|---|---|
| **Mac app** `Sauri-<v>-mac-arm64.dmg` | `make package` | GitHub Release `v<v>` on `lufermalgo/sauri` | First install, from the landing or the release page. |
| **Mac app** `Sauri-<v>-mac-arm64.zip` | `make package` | same release | The in-app updater downloads it. |
| `.sha256` beside each file | `make package` | same release | The updater checks the `.zip`; the landing shows the `.dmg`'s. |
| **Speaker component** `diar-<x>-mac-arm64.tar.gz` | `desktop/scripts/package-diar-component.sh` | GitHub Release `diar-<x>` | Downloaded by the app during setup, as named in `model-catalog.json`. |
| **Linux app** `Sauri-<v>-linux-amd64.deb` and its `.sha256` | workflow "Linux package" (`package-linux.yml`) | release `v<v>` | First install with the App Center or `apt`; the app finds newer `.deb`s and hands them to the system installer. |
| **Linux AppImage** `Sauri-<v>-linux-x86_64.AppImage` and its `.sha256` | the same "Linux package" run (artifact `sauri-linux-appimage`) | release `v<v>` | For other distributions (Fedora, Debian, Arch, openSUSE); the AppImage finds newer AppImages and replaces its own file. |
| **Speaker component** `diar-<x>-linux-x64.tar.gz` and its `.sha256` | the same "Linux package" run | release `diar-<x>` | Downloaded by the Linux app (`diar-runtime-linux-x64` in `model-catalog.json`). |
| **Windows app** `Sauri-<v>-win-x64.exe` and its `.sha256` | workflow "Windows package" (`package-windows.yml`, artifact `sauri-windows-x64`) | release `v<v>` | First install, per user; installed apps download the same `.exe` as their update. |
| **Speaker component** `diar-<x>-windows-x64.tar.gz` and its `.sha256` | the same "Windows package" run | release `diar-<x>` | Downloaded by the Windows app (`diar-runtime-windows-x64` in `model-catalog.json`). |
| **CUDA backend** `gpu-cuda-<version>-windows-x64.tar.gz` and its `.sha256` | the same "Windows package" run (artifact `gpu-cuda-windows-x64`) | release `gpu-cuda-<version>` (not published yet) | For Windows with an NVIDIA card, once published and in the catalog. |
| **Models** | upstream projects | Hugging Face, pinned by revision and SHA-256 | Downloaded by the app; nothing to publish. |
| **Chrome extension** | `npm run build -w extension` | Chrome Web Store | Separate cycle (below). |
| **Landing** | static files in `landing/` | GitHub Pages (`.github/workflows/pages.yml`) | `https://lufermalgo.github.io/sauri/` |

The app is **not signed or notarized by Apple**. `electron-builder.json` signs it ad hoc (`"identity": "-"`), with
the hardened runtime off. The first time, users confirm it in System Settings › Privacy & Security › "Open Anyway";
the README and the landing say so. Signing needs an Apple Developer ID, which is a cost decision for the owner.

## 1. Bump the version

The app version lives in `desktop/package.json` and must match the workspace entry in the root `package-lock.json`.

```bash
npm version 0.2.5 -w desktop --no-git-tag-version
git diff --stat        # exactly desktop/package.json and package-lock.json, one line each
```

The version becomes the bundle's `Info.plist` version, the `build.json` in the app, the file names and the `/health`
version the extension sees. It must be plain `x.y.z`, higher than the last release. Merge the bump through a normal
pull request; package from the merged `main`.

## 2. Package: `make package`

Run from a clean checkout of `main` on an Apple-silicon Mac. It does, in order:

1. **Runtime.** Reuses `~/Library/Caches/sauri-runtime-build/runtime-current` (`RUNTIME_DIR`) when it has a
   `runtime-manifest.json`; otherwise runs `desktop/scripts/build-runtime.sh` there (slow: Python, PostgreSQL, ffmpeg,
   whisper.cpp, llama.cpp, FluidAudio, every download checked against a pinned SHA-256). Rebuild it yourself when
   `desktop/runtime-manifest.json`, `desktop/requirements/` or the engine pins changed since the cached build.
2. **Portal.** `VITE_API_BASE_URL= npm run build -w frontend` (same-origin build).
3. **App code.** `npm run build -w desktop`.
4. **Stage.** `desktop/scripts/stage.mjs` lays out `desktop/.stage/`: the runtime without the downloadable pieces,
   `app-sources/` (backend code and the two catalogs in `scripts/engines/`), `portal/`, `THIRD_PARTY_NOTICES.md` and
   `build.json` (version, commit, what was left out).
5. **Build.** `electron-builder --mac --arm64`: a `.dmg` and a `.zip` in `desktop/out/`.
6. **Verify.** `desktop/scripts/verify-package.mjs`: the runtime inside `Sauri.app` is byte for byte the staged one,
   every pinned binary still equals `runtime-manifest.json`, and no stray Python bytecode was shipped. A re-signed
   `whisper-cli`, for example, would no longer match its pin and transcription would refuse to start.
7. **Checksums.** `shasum -a 256` writes `<file>.sha256` beside the `.dmg` and the `.zip` (`<hex>  <file name>`, the
   format the updater parses).
8. **Clean up** the stage, the unpacked app and builder leftovers, then list `desktop/out/`.

`make package-clean` removes the outputs; the cached runtime stays.

### Linux: the "Linux package" workflow

The `.deb` is built on GitHub's Ubuntu 22.04 runner (glibc 2.35, so it runs on 22.04 and 24.04), never on a Mac.
From the merged bump on `main` (check first that no run exists for that commit):

```bash
gh workflow run package-linux.yml --repo lufermalgo/sauri --ref main
gh run watch <run-id> --repo lufermalgo/sauri
gh run download <run-id> --repo lufermalgo/sauri -n sauri-linux-deb -D out-linux
gh run download <run-id> --repo lufermalgo/sauri -n sauri-linux-appimage -D out-linux
find out-linux -name '*.sha256' -execdir sha256sum -c {} \;   # the .deb, the AppImage and the speaker archive
```

The run builds the runtime (`build-runtime-linux.sh`) and the `.deb` (`package-linux.sh`), packs the Linux speaker
component and its catalog entry (`diar-pkg/catalog-entry.json`), then installs the `.deb` with `apt` on clean Ubuntu
22.04 and 24.04 runners and processes the synthetic two-voice recording on the CPU: setup, transcription, 2 speakers,
a summary with the 4B model, a clean quit and `apt remove`. The same run builds the AppImage and puts it through the
same test from its FUSE mount on Ubuntu 22.04 (after the API-port-busy, whole-session-stop and self-update cases), inside clean Fedora, Debian 12, Arch,
openSUSE Tumbleweed and Ubuntu 24.04 containers (`e2e-linux-container.sh`; each run records the image digests in its
summary), and on Ubuntu 24.04, where it must stop with its message. Publish only from a run with every job green, and
take **every** file and number from that one run: a rebuild is not byte-identical. Name the run ID in the notes.

### Smoke test before publishing

Open the `.dmg`, run the app and check the first run, a short recording and the portal. To keep it away from a real
installation, start it with an isolated home and port block, which the installed app honours too:

```bash
SAURI_DESKTOP_HOME="$(mktemp -d)" SAURI_API_PORT=42750 /Applications/Sauri.app/Contents/MacOS/Sauri
```

Before replacing your own installed copy, make sure nothing is processing: the updater refuses then, and a manual
swap would interrupt the work.

### Windows: the "Windows package" workflow

The Windows package is made only on GitHub runners, by `.github/workflows/package-windows.yml` (run it by hand with
`gh workflow run "Windows package" --repo lufermalgo/sauri --ref main`). As for Linux, publish only from a run with
every job green and take every file from that one run.

- **Inputs.** The speaker models are exported once on Linux. The runtime (CPU and Vulkan) is built on `windows-2022`
  (`build-runtime-windows.sh`, checked by `verify-runtime-windows.sh`), and the CUDA backends next to it.
- **Installer.** `desktop/scripts/package-windows.sh <runtime>` makes `Sauri-<v>-win-x64.exe` (per-user NSIS
  installer, no elevation) and its `.sha256`. It checks the packaged runtime, that there is no torch and the
  200-character path budget. Installed apps download that same `.exe` as their update, check it, and start it once
  Sauri has quit.
- **Components.** `diar-<x>-windows-x64.tar.gz` (speakers) is built beside the installer and lands in the
  `sauri-windows-x64` artifact with its `.sha256` and its catalog entry (`diar-windows-x64.catalog.json`); 0.1.0 is
  published in `diar-0.1.0` and catalogued as `diar-runtime-windows-x64`. The CUDA backend is built by the "CUDA
  backend" jobs and packed by "CUDA component" into `gpu-cuda-<version>-windows-x64.tar.gz` and its `.sha256` (artifact
  `gpu-cuda-windows-x64`, catalog kind `accelerator`, release tag `gpu-cuda-<version>`). It is not published yet; its
  catalog entry is added only once the asset is (DECISIONS.md#d-012).
- **End to end.** The `e2e` job runs on a clean `windows-2025`, once as the runner's administrator and once as a new
  standard account. It installs with `/S`, checks the PostgreSQL watcher on real PostgreSQL, and runs
  `desktop/scripts/e2e-windows.mjs`. That script works on the CPU only: first run, models (the speaker component
  downloaded from its release), a crash with the database left running, transcription, speakers, summary, a stand-in
  `ggml-cuda.dll` that whisper.cpp and llama.cpp must load from `components\cuda` before Vulkan, `Sauri.exe --quit`
  and silent uninstall. It writes the stage times
  to the run summary.
- Everything stays an artifact of the run for 7 days.

## 3. Publish the GitHub Release

```bash
v=0.2.5; out=desktop/out
gh release create "v$v" --repo lufermalgo/sauri --target main --title "Sauri $v" --notes-file notes.md \
  "$out/Sauri-$v-mac-arm64.dmg" "$out/Sauri-$v-mac-arm64.dmg.sha256" \
  "$out/Sauri-$v-mac-arm64.zip" "$out/Sauri-$v-mac-arm64.zip.sha256"
# Linux, from the "Linux package" run of the same commit:
gh release upload "v$v" --repo lufermalgo/sauri "$(find out-linux -name "Sauri-$v-linux-amd64.deb")" \
  "$(find out-linux -name "Sauri-$v-linux-amd64.deb.sha256")" \
  "$(find out-linux -name "Sauri-$v-linux-x86_64.AppImage")" \
  "$(find out-linux -name "Sauri-$v-linux-x86_64.AppImage.sha256")"
# Windows, from the "Windows package" run of the same commit:
gh run download <run-id> --repo lufermalgo/sauri -n sauri-windows-x64 -D out-windows
gh release upload "v$v" --repo lufermalgo/sauri "$(find out-windows -name "Sauri-$v-win-x64.exe")" \
  "$(find out-windows -name "Sauri-$v-win-x64.exe.sha256")"
```

- Tag `v<version>`, the same version as `desktop/package.json`. Published, not a draft or pre-release: the updater
  skips those.
- File names must be exactly `Sauri-<v>-mac-arm64.zip` and `Sauri-<v>-mac-arm64.zip.sha256`; a release without
  both is invisible to installed apps. Linux apps look for exactly `Sauri-<v>-linux-amd64.deb` (installed from the
  `.deb`) or `Sauri-<v>-linux-x86_64.AppImage` (run as an AppImage), and Windows apps for exactly `Sauri-<v>-win-x64.exe`,
  each with its `.sha256`.
- It must be the repository's "Latest": the README links to `releases/latest`.
- **Notes** are for users, in plain language: what changed for them, what to do if anything. Spanish is fine (it is
  the app's default language); English is welcome too. No internal references, no paths from your Mac, nothing from
  real meetings. Mention once more that the app is not signed by Apple and how to open it.

## 4. How installed apps find it

`desktop/src/main/releases.ts` and `updater.ts`:

- Every 2 hours, after the computer wakes, again 15 minutes after a failed check (doubling, or when GitHub says
  to after a rate limit), and from the menu, the app reads
  `https://api.github.com/repos/lufermalgo/sauri/releases?per_page=20`. It takes the newest published `x.y.z` tag
  above its own version that carries its own platform's file and its `.sha256` (the Mac `.zip`, the Linux `.deb` or
  AppImage, the Windows `.exe`). Tags such as `diar-0.1.0` are ignored.
- It downloads that file and checks it against the `.sha256`. **Every request and every redirect hop** must stay on the
  allow-list (`allowedUrl`): `api.github.com/repos/lufermalgo/sauri/releases`,
  `github.com/lufermalgo/sauri/releases/download/…` and `release-assets.githubusercontent.com`, HTTPS only, no
  credentials. If GitHub ever redirects downloads to another host, updates stop: fix `RELEASE_ASSET_HOSTS` and
  tell users to install that version by hand from the release page.
- It applies the update only when nothing is processing: back up the database, migrate with the new version, swap the
  app, relaunch; on failure it restores and keeps the old version.

Check after publishing:

```bash
curl -s "https://api.github.com/repos/lufermalgo/sauri/releases?per_page=20" | jq -r '.[0] | .tag_name, (.assets[].name)'
for f in mac-arm64.zip linux-amd64.deb linux-x86_64.AppImage win-x64.exe; do   # the platforms published so far
  curl -sIL -o /dev/null -w "%{http_code} $f\n" "https://github.com/lufermalgo/sauri/releases/download/v$v/Sauri-$v-$f"; done
```

A loopback rehearsal of the updater is possible with `SAURI_ALLOW_LOOPBACK_DOWNLOADS=1`, `SAURI_UPDATE_FEED_URL`
and `SAURI_RELEASES_BASE_URL` on `127.0.0.1` (see `releases.ts` and `updater.test.ts`).

## 5. Downloadable components

The speaker runtime (Senko and its Python dependencies) is too large for the app, so it ships alone.

1. `desktop/scripts/package-diar-component.sh --version 0.1.1` packs `components/diar` of the runtime into
   `desktop/out/diar-0.1.1-mac-arm64.tar.gz` and `.sha256`. The archive is reproducible. Its last line is the JSON
   (`version`, `release_tag`, `file`, `size`, `sha256`, `tree_sha256`, `unpacked_size`) for the `diar-runtime` entry
   of `scripts/engines/model-catalog.json`. Leave `catalog_version` alone; it is the file's schema version.
   On Linux the same script runs inside the "Linux package" workflow and writes `diar-<x>-linux-x64.tar.gz`, its
   `.sha256` and the whole `diar-runtime-linux-x64` entry (`platforms: ["linux-x64"]`) to `diar-pkg/` in the run's
   artifact. On Windows the "Windows package" run writes `diar-<x>-windows-x64.tar.gz`, its `.sha256` and
   `diar-windows-x64.catalog.json` to the `sauri-windows-x64` artifact.
2. Publish the component **first**, without taking "Latest" from the app:

   ```bash
   gh release create diar-0.1.1 --repo lufermalgo/sauri --latest=false --title "Speaker component 0.1.1" \
     --notes "Speaker runtime for Sauri." desktop/out/diar-0.1.1-mac-arm64.tar.gz desktop/out/diar-0.1.1-mac-arm64.tar.gz.sha256
   ```

   The Linux and Windows archives and their `.sha256`, from the "Linux package" and "Windows package" runs, go to the
   same `diar-<x>` release (`gh release upload diar-0.1.1 …`); it stays not-Latest.

3. Merge the catalog change, then cut an app release. The catalog ships inside each app version, so installed apps
   only see a new component after they update. The host-engine downloads it under the same GitHub allow-list and
   checks the archive and the unpacked tree.

Models need no release: a model change is a catalog change (repository, pinned revision, file, size, SHA-256),
checked against the upstream file before it is merged.

## 6. Update the landing

The release config is a JSON block at the top of `landing/index.html` (`<script id="sauri-release">`). The English
page `landing/en/index.html` carries the same block: edit both the same way (the Landing workflow refuses to publish
when they differ).

| Field | Value |
|---|---|
| `version` | the new version |
| `downloadUrl` | `https://github.com/lufermalgo/sauri/releases/download/v<v>/Sauri-<v>-mac-arm64.dmg` |
| `fileSize` | the `.dmg` size as Finder shows it, e.g. `272 MB` |
| `sha256` | the hex from `Sauri-<v>-mac-arm64.dmg.sha256` |

The keys above are the Mac's. Windows and Linux have their own `"windows"` and `"linux"` entries with the same four
keys; while a system's `downloadUrl` is empty (or not a real https URL) the page shows it as «Próximamente» / «Coming
soon», with no link. Fill an entry only when that system's package is published.

For Linux, fill the same four keys inside `"linux": {…}` in both copies: `downloadUrl`
`https://github.com/lufermalgo/sauri/releases/download/v<v>/Sauri-<v>-linux-amd64.deb`, `fileSize` the `.deb` size,
`sha256` the hex from its `.sha256`. While Linux is a trial version, the landing's Linux card says so. The AppImage
has its own four keys inside `"linux": { …, "appImage": {…} }`: `downloadUrl`
`https://github.com/lufermalgo/sauri/releases/download/v<v>/Sauri-<v>-linux-x86_64.AppImage`, its `fileSize` and
`sha256`. Left empty, the Linux card shows the `.deb` alone; filled, the AppImage appears under it as a second option.

Leave a value empty rather than guessing; the page hides what is empty. When `styles.css`, `tokens.css`, `release.js`,
`motion.js` or `lang.js` change, bump their `?v=` value in `index.html`, `en/index.html`, `privacidad.html` and
`404.html`. Merge to `main`; the
Pages workflow deploys. Then check that every link answers 200:

```bash
base=https://lufermalgo.github.io/sauri/
{ echo "$base"; echo "${base}en/"; echo "${base}sitemap.xml"
  for p in index.html privacidad.html; do
    grep -oE '(href|src)="[^"#:]+"' "landing/$p" | sed -E "s|^[a-z]+=\"([^\"]+)\"$|$base\1|"; done
  grep -oE '(href|src)="[^"#:]+"' landing/en/index.html | sed -E "s|^[a-z]+=\"([^\"]+)\"$|${base}en/\1|"
  grep -ohE 'https://(lufermalgo\.github\.io|github\.com/lufermalgo)/[^"]+' landing/index.html landing/en/index.html
} | sort -u | while read -r u; do printf '%s %s\n' "$(curl -s -o /dev/null -L -w '%{http_code}' "$u")" "$u"; done
```

## 7. The Chrome extension

The extension has its own version (`extension/manifest.json`, `extension/package.json`) and its own cycle.
`npm run build -w extension` produces `extension/dist/sauri-extension.zip`; the publisher submits it in the Chrome Web
Store dashboard. Listing text, permission justifications and the version history are in `extension/CHROMEWEBSTORE.md`
and `extension/store/`. The app pairs only with extension ids in `ALLOWED_EXTENSION_IDS`
(`desktop/src/main/services.ts`): a new id needs an app release first. Keep the app's API compatible with the
extension version users already have; store review can take days.

## Checklist

- [ ] One version for every platform, bumped in `desktop/package.json` and `package-lock.json`, merged to `main`.
- [ ] CI green on that commit; each platform published only after its own clean-machine end-to-end test passed.
- [ ] Platforms not ready are named in the notes and keep their landing card as «Próximamente».
- [ ] Cached runtime is current (rebuilt if pins or requirements changed).
- [ ] `make package` passed, including `verify-package`; `desktop/out/` has the `.dmg`, `.zip` and both `.sha256`.
- [ ] Smoke test on an isolated home: setup, a short recording, transcript, speakers, summary.
- [ ] Any new component released first (`diar-<x>`, `--latest=false`, one asset per platform) and its catalog entry merged with the published numbers.
- [ ] Release `v<v>` published (not draft, not pre-release, marked Latest) with each published platform's files, each with its `.sha256`, and plain notes.
- [ ] Releases API lists it; each published platform's file URL answers 200.
- [ ] Landing release config updated for every published platform (`version`, `downloadUrl`, `fileSize`, `sha256`, `?v=` if assets changed), in both `index.html` and `en/index.html`.
- [ ] After the Pages deploy, every landing link answers 200.
- [ ] An installed older version finds the update and applies it.
- [ ] Extension changes, if any, submitted to the Chrome Web Store and `CHROMEWEBSTORE.md` updated.
