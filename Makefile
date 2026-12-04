# =============================================================================
# Sauri - development targets. The app itself runs with `npm run desktop:dev` (see AGENTS.md).
# =============================================================================

.PHONY: setup-hooks worktree worktree-rm check-english check-private test-scripts test-pg engines-install engines-up engines-down engines-status package package-clean

SAURI_NATIVE_VENV ?= $(HOME)/.local/share/sauri/native-engines/asr-venv
NATIVE_PYTHON311 ?= python3.11

## Install the shared git hooks (they block commits and pushes to main). `npm ci` at the root does this too
## ("prepare" script); this target is for people who only work on backend/.
setup-hooks:
	git config core.hooksPath .githooks
	@echo "core.hooksPath -> .githooks (see CONTRIBUTING.md)"

## Create an isolated worktree and branch: make worktree BRANCH=feat/issue-12-desc
worktree:
	@test -n "$(BRANCH)" || (echo "Usage: make worktree BRANCH=feat/issue-12-desc" && exit 1)
	scripts/dev/new-worktree.sh $(BRANCH)

## Remove a merged worktree: make worktree-rm BRANCH=feat/issue-12-desc
worktree-rm:
	@test -n "$(BRANCH)" || (echo "Usage: make worktree-rm BRANCH=feat/issue-12-desc" && exit 1)
	scripts/dev/remove-worktree.sh $(BRANCH)

## Tests of the scripts in scripts/ (landing release, Linux packaging, private-terms gate, pipeline admission).
test-scripts:
	cd backend && uv run --extra dev python -m pytest ../scripts/tests -q
	scripts/tests/test_pg_disposable.sh

## Run the PostgreSQL tests against a disposable local cluster.
test-pg:
	scripts/tests/pg-disposable.sh -- sh -c 'cd backend && uv run --extra dev python -m pytest tests/infra/test_queue_postgres.py -q'

## Development engines outside the app (ports 8001-8005, credentials in ~/.config/sauri), for working on an engine
## on its own. Installs whisper.cpp, Senko/Core ML and, with the Swift toolchain, Parakeet into a venv outside the repo.
engines-install:
	bash scripts/engines/ensure-native-engine-credentials.sh
	SAURI_ASR_VENV="$(SAURI_NATIVE_VENV)" NATIVE_PYTHON311="$(NATIVE_PYTHON311)" bash scripts/engines/install-asr-engine.sh
	NATIVE_PYTHON311="$(NATIVE_PYTHON311)" bash scripts/engines/install-diar-engine.sh
	bash scripts/engines/install-llm-engine.sh
	bash scripts/engines/install-host-engine.sh
	@# Parakeet (fast transcription) needs the Swift toolchain; without it (exit 3) Whisper keeps transcribing.
	SAURI_ASR_ENGINE_PYTHON="$(SAURI_NATIVE_VENV)/bin/python" bash scripts/engines/install-parakeet-engine.sh || [ $$? -eq 3 ]

## Start, stop or check the development engines; each is tracked by its exact PID.
engines-up:
	bash scripts/engines/ensure-native-engine-credentials.sh
	SAURI_ASR_ENGINE_PYTHON="$(SAURI_NATIVE_VENV)/bin/python" bash scripts/engines/native-engines.sh start all

engines-down:
	SAURI_ASR_ENGINE_PYTHON="$(SAURI_NATIVE_VENV)/bin/python" bash scripts/engines/native-engines.sh stop all

engines-status:
	SAURI_ASR_ENGINE_PYTHON="$(SAURI_NATIVE_VENV)/bin/python" bash scripts/engines/native-engines.sh status all

## Public-safe gate: nothing from the private list, real home paths or credentials (rule 8 in AGENTS.md).
check-private:
	python3 scripts/dev/check_private_terms.py

## English-only identifiers and comments (rule 10 in AGENTS.md).
check-english:
	python3 scripts/dev/check_english_only.py $$(git ls-files 'backend/**' 'extension/src/**' 'frontend/src/**' 'packages/shared-types/**')

# -----------------------------------------------------------------------------
# Desktop app for macOS (Windows and Linux are packaged by .github/workflows/package-*.yml)
# -----------------------------------------------------------------------------
## Installer: desktop/out/Sauri-<version>-mac-arm64.{dmg,zip} plus .sha256, ad-hoc signed.
## Reuses the runtime in RUNTIME_DIR when it exists, otherwise builds it there (slow). The speaker runtime
## (components/diar) is left out: it is downloaded separately. Intermediate output (.stage, unpacked app) is removed.
RUNTIME_DIR ?= $(HOME)/Library/Caches/sauri-runtime-build/runtime-current
DESKTOP_OUT := desktop/out

package:
	@test -f "$(RUNTIME_DIR)/runtime-manifest.json" || SAURI_RUNTIME_DIR="$(RUNTIME_DIR)" bash desktop/scripts/build-runtime.sh
	VITE_API_BASE_URL= npm run build -w frontend
	npm run build -w desktop
	node desktop/scripts/stage.mjs --runtime "$(RUNTIME_DIR)" --portal frontend/dist
	rm -rf $(DESKTOP_OUT)
	cd desktop && npx --no-install electron-builder --mac --arm64 --config electron-builder.json --publish never
	node desktop/scripts/verify-package.mjs $(DESKTOP_OUT)/mac-arm64/Sauri.app "$(RUNTIME_DIR)"
	cd $(DESKTOP_OUT) && for f in Sauri-*-mac-arm64.dmg Sauri-*-mac-arm64.zip; do shasum -a 256 "$$f" > "$$f.sha256"; done
	rm -rf desktop/.stage $(DESKTOP_OUT)/mac-arm64 $(DESKTOP_OUT)/.icon-icns $(DESKTOP_OUT)/builder-*.yml $(DESKTOP_OUT)/*.blockmap
	@ls -l $(DESKTOP_OUT)

## Remove the package and every intermediate output (the runtime in RUNTIME_DIR is kept).
package-clean:
	rm -rf $(DESKTOP_OUT) desktop/.stage desktop/dist
