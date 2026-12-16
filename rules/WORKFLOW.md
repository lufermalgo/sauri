# Change workflow

The same flow for people and AI coding agents. Sauri itself is built this way: the maintainer directs the work and
Claude Code sessions do most of the design, coding, review and release ([README](../README.md#built-with-claude-code)).
For any change bigger than a typo; a one-line fix can jump to step 6.

ISSUE AND SPEC → PLAN → WORKTREE → IMPLEMENT → SELF-REVIEW → CHECKS + RUNTIME PROOF → PULL REQUEST → REVIEW → MERGE →
CLEAN UP

## 1. Issue and spec

- Search the open issues first. Bugs and ideas use the issue forms.
- For anything that changes behaviour, a screen or a contract, say what you want to change in the issue and wait for
  a maintainer's go-ahead before writing a lot of code. Product direction is the maintainer's call.
- A feature or a bug that is more than a few lines starts as a spec: requirements in
  [EARS](https://alistairmavin.com/ears/) notation, then a technical design, then a task list. The maintainer approves
  the product decisions in it before code is written; the issue links or summarizes it.

## 2. Plan

Do not edit yet.

- Trace the current behaviour through the real path: extension → app → API → worker → engine → portal
  ([`HUMAN_MODEL.md`](HUMAN_MODEL.md)).
- Name the files you will touch and the existing function, component or pattern you will reuse.
- List side effects: database writes, files on disk, queue jobs, engine calls, anything that leaves the computer.
- Say how you will prove it works ([`TESTING.md`](TESTING.md)).

## 3. Worktree

- Each unit of work gets its own branch and its own git worktree, fresh from `origin/main`:
  `make worktree BRANCH=fix/upload-progress` creates `.worktrees/fix-upload-progress` and prints the path.
- Name the branch like the commit type: `fix/…`, `feat/…`, `docs/…`.
- Parallel work (several people or agent sessions at once) never shares a worktree, and two units never edit the same
  files. Nobody works in the main checkout, and the git hooks refuse commits and pushes to `main`.

## 4. Implement

- Keep the diff to the change: no unrelated refactors, formatting sweeps or renames.
- Match the neighbouring code. Rules: [`../AGENTS.md`](../AGENTS.md#project-rules).
- Add or update tests; a bug fix starts with a test that fails ([fix regression contract](TESTING.md#fix-regression-contract)).
- Text a person reads goes in the locale files, Spanish first, English in step.
- Schema changes are new Alembic migrations.
- A new dependency needs a reason in the pull request.

## 5. Self-review

Read your own diff as a reviewer would, before anyone else does:

- Does it do what the issue asked, and only that?
- Is there a second copy of logic that already exists?
- Do the tests prove behaviour, or only repeat the implementation?
- Any real names, recordings, paths, secrets or debug leftovers? (`make check-private` catches some, not all.)
- Comments: only the non-obvious *why*, one or two lines.

## 6. Checks and runtime proof

Run the checks for what you touched ([`TESTING.md`](TESTING.md#which-checks)). Then exercise the change for real in
`npm run desktop:dev` or the built extension, with synthetic audio. For a screen, take screenshots in light and dark
mode, and at a narrow width if the screen can be narrow. Whatever you could not exercise, write it down as `UNVERIFIED`.

## 7. Pull request

Whoever wrote the change, a person or an agent session, opens the pull request against `main` and fills in the
template:

- **What and why**, with `Closes #N`.
- **Verification:** the exact commands and their results, what you checked by hand, what is `UNVERIFIED`.
- **Docs impact:** `updated` with the paths, or `none` with a concrete reason. Check `README.md`, `CONTRIBUTING.md`,
  `AGENTS.md`, `rules/` and `SECURITY.md`.
- Screenshots for UI changes. Never of a real meeting.

CI runs the backend tests, the portal and extension tests and builds, the public-safe check, and the portable checks on
`windows-latest` and `ubuntu-22.04`; packaging changes also run the clean-machine end-to-end tests of the Windows and
Linux packages. A red check on any platform is fixed in the branch; do not ask for review on red. If `main` has since
changed files the branch touches, or something they depend on, bring the branch up to date and let CI run again: two
changes that are green alone can break together.

## 8. Review and merge

- A maintainer reviews, or the maintainer's orchestrating Claude Code session. The reviewer reads the diff, runs its
  own checks and exercises the change; findings are concrete: what is wrong, where, and why it matters.
- Address each finding or answer it; push new commits instead of force-pushing during review.
- The merge waits until every check has finished, and the reviewer reads that each one passed: a finished run is not
  a green one. The merge is a squash, with a conventional-commit title.
- A working agent session never merges its own pull request.

## 9. Clean up

Delete the branch and the worktree after the merge: `make worktree-rm BRANCH=fix/upload-progress`.

## Working with AI coding agents

- [`AGENTS.md`](../AGENTS.md) and this folder are the instructions every agent follows. Claude Code reads
  `CLAUDE.md`: keep your own one local (it is ignored by git) and start it with the line `@AGENTS.md` so it loads the
  project rules.
- An agent reports what it really did: what it ran, the results, and what stayed `UNVERIFIED`. Check its claims
  against the files and the test output before building on them.
- A blocked hook, a refused permission or a failing gate stops the work and is reported; it is never worked around.
- Commits written with an agent name it as co-author, for example `Co-Authored-By: Claude <noreply@anthropic.com>`.

## Changes that need extra care

| Change | Also do |
|---|---|
| Anything that sends data out of the computer | Show it to the person before it happens; describe it in `SECURITY.md` if it is a new path. |
| Ports, pairing, the capability token, the updater allow-list | Explain the threat model in the pull request; add a test for the refusal case. |
| Database schema | A new migration, tested on an existing database; never edit a shipped one. |
| Models or components | New SHA-256 in `scripts/engines/model-catalog.json`; licence added to `THIRD_PARTY_NOTICES.md`. |
| Release, packaging, landing | Follow [`RELEASE.md`](RELEASE.md), including the [release order](RELEASE.md#release-order) for every platform. |
| Paths, processes, ports, secrets, sleep, startup or anything else the operating system does differently | Put the difference in the platform layer (`desktop/src/main/platform/`, `sauri_engine_common/portable.py`), add a test per platform, and keep the macOS characterization tests green. |
| A feature or fix for one platform only | Say in the pull request which platform and why the others do not need it. |
