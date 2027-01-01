<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/sauri-logo-dark.svg">
    <img src="brand/sauri-logo.svg" alt="Sauri" height="64">
  </picture>
</h1>

<p align="center"><strong>Record a meeting from Chrome, see who said what, and click any sentence to jump to that moment in the video. All on your own computer.</strong></p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/github/license/lufermalgo/sauri"></a>
  <a href="https://github.com/lufermalgo/sauri/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/lufermalgo/sauri?sort=semver"></a>
  <img alt="Platforms: macOS, Windows, Linux" src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-lightgrey">
</p>

<p align="center">
  <img src="docs/media/follow.gif" alt="Sauri playing a demo meeting: the transcript highlights each sentence as it is spoken and the speaker lights up in the video" width="800">
</p>

Sauri is an open-source, local-first meeting recorder. A Chrome extension records any browser tab (Google Meet or any other web meeting), and the Sauri app on your computer transcribes it, tells the speakers apart and drafts a summary you review. No bot joins the call, there is no account, and nothing leaves your computer unless you connect an external provider yourself.

**[Download for Mac, Windows or Linux](#download)** · [Website](https://lufermalgo.github.io/sauri/en/) · [Sitio en español](https://lufermalgo.github.io/sauri/) · [Leave a note](https://github.com/lufermalgo/sauri/discussions) · [Help improve it](#contributing)

### Is it for you?

It fits if your meetings run in a browser tab, in Spanish or English, and you want to go back to what was said, not only read a summary.

It does not fit yet if you need:

- **Meetings in a desktop app**, such as the Zoom or Teams programs. Sauri records Chrome tabs; you can upload a recording made elsewhere.
- **A live transcript.** Sauri processes the meeting after you stop recording.
- **An Intel Mac.** The Mac app needs Apple silicon.

<p align="center">
  <img src="landing/assets/meeting-detail.png" alt="A demo meeting in Sauri: video, transcript with speakers, and the draft summary" width="860">
</p>

## Download

Everything is in the [latest release](https://github.com/lufermalgo/sauri/releases/latest), and each file ships with its `.sha256` checksum.

| System | File | Requirements |
| --- | --- | --- |
| **macOS** | `Sauri-<version>-mac-arm64.dmg` | A Mac with Apple silicon (M1 or later), macOS 14 Sonoma or later, 8 GB of memory or more. |
| **Windows** (trial) | `Sauri-<version>-win-x64.exe` | Windows 10 22H2 or Windows 11, 64-bit. Installs for your user, without administrator rights. |
| **Linux** (trial) | `Sauri-<version>-linux-amd64.deb` | Ubuntu 22.04 or 24.04 and distributions based on them. |
| | `Sauri-<version>-linux-x86_64.AppImage` | Other recent 64-bit distributions, such as Fedora, Debian 12, Arch or openSUSE. |

On every system you also need about 10 GB of free disk space (the app plus the models) and Google Chrome with the [Sauri extension](https://chromewebstore.google.com/detail/sauri/inebachhkahcdepkbdkhchnpahladpnk) to record. On Windows and Linux a graphics card is optional: an NVIDIA card, or an AMD or Intel card with Vulkan, makes processing fast, and without one Sauri runs on the processor, more slowly (16 GB of memory recommended).

> **The apps are not signed yet.** The first time you open Sauri, macOS or Windows asks you to confirm that you want to run it. You do it once. The [download page](https://lufermalgo.github.io/sauri/en/) shows each step.

Windows and Linux are trial versions: they pass an end-to-end test on freshly installed machines, but have not yet been used day to day or checked on a real graphics card.

On first launch Sauri checks your computer, lets you choose where recordings, the database and the models are stored, and installs the recommended models for your hardware. The extension then connects to the app on its own, without email or password. The app checks for new versions and asks before installing them.

## Features

- **Record any tab** from Chrome, or upload a recording you already have.
- **Transcripts that follow the video**: the current phrase is highlighted and a click jumps to that moment.
- **Speakers**: each turn is attributed to a voice. Name a voice once and Sauri recognizes it in later meetings.
- **Draft summaries** with the main topic, key points and next steps, based on templates you can edit per meeting type.
- **Notes** taken during the recording, kept next to the meeting and apart from the transcript.
- **Library** with search and filters, and downloads of the video, audio, transcript or summary.
- Interface in Spanish and English.

## Privacy and local-first

- Recordings, transcripts, summaries and speaker names stay in folders you choose on your computer.
- Transcription, speaker identification and summaries run on your computer with local models.
- The app's services listen only on `127.0.0.1`, and only the Sauri extension can pair with them.
- External providers (for example an OpenAI-compatible API, Deepgram or AssemblyAI) are off by default. If you connect one for a task, Sauri shows what leaves your computer and where, and asks you to confirm.

Read the full [privacy policy](https://lufermalgo.github.io/sauri/privacidad.html) (Spanish and English).

## How it works

```text
Chrome extension ──(recording over localhost)──▶ Sauri app (Electron, menu bar or tray)
                                                   ├─ API + portal   FastAPI serving the React portal
                                                   ├─ worker         processing pipeline
                                                   ├─ PostgreSQL     meetings, transcripts, speakers
                                                   └─ native engines on 127.0.0.1
                                                        ├─ asr-engine    Parakeet (FluidAudio, Mac) / whisper.cpp
                                                        ├─ diar-engine   Senko (Core ML; ONNX on CPU elsewhere)
                                                        ├─ llm-engine    llama.cpp
                                                        └─ host-engine   models and provider keys
```

- `desktop/`: the Electron app. It starts and supervises PostgreSQL, the API, the worker and the engines from a bundled, relocatable runtime, and runs the first-run setup and updates.
- `frontend/`: the web portal (React, TypeScript, Vite), served by the API.
- `backend/`: the API and worker (Python, FastAPI) and the engine services (`asr-engine`, `diar-engine`, `llm-engine`, `host-engine`), each behind a stable contract so a local or external provider can be swapped by configuration.
- `extension/`: the Chrome extension (Manifest V3).
- `packages/`: shared TypeScript types.

Models are downloaded on first run and checked against pinned SHA-256 hashes.

## Build from source

These steps build the Mac app. The Windows and Linux runtimes and installers are built by their GitHub Actions workflows (`package-windows.yml`, `package-linux.yml`); see [rules/RELEASE.md](rules/RELEASE.md).

You need an Apple silicon Mac with macOS 14 or later, Node.js 22 or later, [uv](https://docs.astral.sh/uv/), `cmake`, `pkg-config`, and Swift 6 with the Xcode Command Line Tools.

```bash
npm ci                                  # JavaScript workspaces; also installs the git hooks

# Build the bundled runtime once (Python, PostgreSQL, ffmpeg, whisper.cpp, llama.cpp, Parakeet). Slow.
SAURI_RUNTIME_DIR="$HOME/Library/Caches/sauri-runtime-build/runtime-current" \
  bash desktop/scripts/build-runtime.sh

npm run desktop:dev                     # run the app against the repository sources
```

Development runs keep their data apart from a real installation (`~/Library/Application Support/Sauri-dev` and `~/Sauri-dev`).

Other useful commands:

```bash
make package                            # build desktop/out/Sauri-<version>-mac-arm64.dmg (ad-hoc signed)
npm run build -w extension              # build the extension into extension/dist (load it unpacked)
npm run typecheck && npm run test       # TypeScript checks and tests in every workspace
cd backend && uv run --extra dev pytest -q
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full list of checks and how to pair an unpacked extension with a development build.

## Project status

Sauri is young and under active development. The Mac app is usable day to day; Windows and Linux are trial versions. Expect rough edges and breaking changes between versions.

## Built with Claude Code

Sauri is developed with [Claude Code](https://claude.com/claude-code), Anthropic's coding agent. The maintainer sets the product direction and decides on anything that touches privacy, security or spending. Claude Code designs, writes, reviews, tests and releases the code. Commits made this way name Claude as co-author with a `Co-Authored-By: Claude` line.

The development process:

1. **Spec first.** A feature or bug starts as a written spec: requirements in [EARS](https://alistairmavin.com/ears/) notation, then a technical design, then a task list. The maintainer approves the product decisions in it.
2. **One orchestrating session, many working sessions.** A main Claude Code session plans the work and splits it into independent units. Each unit runs in its own session, in its own git worktree and branch from `main`, so parallel work never touches the same files.
3. **Every change is a pull request.** The session that wrote the change opens the pull request, following [rules/WORKFLOW.md](rules/WORKFLOW.md): a self-review, tests, and proof that it works in the real app, not only in unit tests.
4. **Review and merge by the orchestrator.** The main session reviews the diff, runs its own checks and merges only after every blocking CI check has passed: lint, type checks and the backend and frontend tests, plus, for changes to the packaging, end-to-end runs of the packaged app on clean Windows and Linux machines.
5. **Release per platform.** Each version is built for macOS, Windows and Linux from the same commit. Each platform is published as soon as its installer is ready and verified, with a SHA-256 checksum for every file ([rules/RELEASE.md](rules/RELEASE.md)).

The project rules that people and agents follow are in [AGENTS.md](AGENTS.md) and [rules/](rules/). Lasting technical decisions are recorded in [rules/DECISIONS.md](rules/DECISIONS.md).

## Contributing

There are two ways to help, in English or Spanish:

- **Leave a note.** Tried Sauri and something was confusing, missing or just worked? Write it in [Discussions](https://github.com/lufermalgo/sauri/discussions): questions and problems in [Q&A](https://github.com/lufermalgo/sauri/discussions/categories/q-a), suggestions in [Ideas](https://github.com/lufermalgo/sauri/discussions/categories/ideas). You only need a GitHub account. Something you can reproduce goes in a [bug report](https://github.com/lufermalgo/sauri/issues/new/choose).
- **Send a pull request.** Open or pick an [issue](https://github.com/lufermalgo/sauri/issues), agree on the approach there for anything beyond a small fix, and open the pull request from your fork against `main`. Each one is reviewed before it is merged. [CONTRIBUTING.md](CONTRIBUTING.md) has the setup and the steps, and [AGENTS.md](AGENTS.md) the project rules, written for people and AI coding agents.

Please follow the [Code of Conduct](CODE_OF_CONDUCT.md), and do not attach real meeting recordings or transcripts anywhere.

Security problems go through private vulnerability reporting, not public issues: see [SECURITY.md](SECURITY.md).

## License

Sauri is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for attribution. Third-party components and models keep their own licenses, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
