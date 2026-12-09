// The updater in the app: automatic checks every 2 hours, sooner again after a failed one and after the computer
// wakes (the settings switch turns them off), a notice when a new version is ready, «Buscar
// actualizaciones…» and «Reiniciar y actualizar» in the menus and the portal, and the dialogs around them. The work
// itself lives in updater.ts.
import { dialog, type MenuItemConstructorOptions } from "electron";
import { type Locale, plural, t } from "../i18n.ts";
import type { UpdateStatus } from "../shared/portal-api.ts";
import type { Platform } from "./platform/index.ts";
import type { ReleaseSource } from "./releases.ts";
import {
  type ApplyDeps,
  type AppBundleInfo,
  applyUpdate,
  CHECK_EVERY_MS,
  fetchFeed,
  FIRST_CHECK_DELAY_MS,
  pickRelease,
  RETRY_FIRST_MS,
  RETRY_MIN_MS,
  readStaged,
  type Staged,
  stageRelease,
  UpdateError,
} from "./updater.ts";

export interface UpdateControllerOptions {
  currentVersion: string;
  /** Null while there is no download place, or in development: the updater stays off. */
  source: ReleaseSource | null;
  updatesDir: string;
  databaseDir: () => string | null;
  bundle: () => AppBundleInfo | null;
  autoCheck: () => boolean;
  saveAutoCheck: (on: boolean) => void;
  locale: () => Locale;
  deps: () => Omit<ApplyDeps, "log">;
  log: (line: string) => void;
  onChange: () => void;
  firstCheckDelayMs?: number;
  /** How this platform installs an update (`platform.update.install`). */
  platform: () => Platform;
  /** Hands a file to the system (Electron's shell.openPath); "" when it was opened, else why not. */
  openPath: (file: string) => Promise<string>;
  /** Ends Sauri at once, its services already stopped (the installer takes over). */
  quit: () => void;
  /** Tells the person, once per version, that an automatic check got a new version ready (a system notification). */
  notifyReady?: (version: string) => void;
  now?: () => number;
}

/** After the computer wakes, an automatic check runs when the last one is at least this old. */
export const RESUME_CHECK_AFTER_MS = 30 * 60_000;
/** The wait after waking, so the network is back before asking. */
export const RESUME_CHECK_DELAY_MS = 15_000;

export class UpdateController {
  private value: UpdateStatus;
  private staged: Staged | null = null;
  private timer: NodeJS.Timeout | undefined;
  private busy: Promise<UpdateStatus> | null = null;
  /** Automatic checks failed in a row; the next one waits longer each time. */
  private failures = 0;
  private retryAfterMs: number | undefined;
  private lastAttemptAt = 0;
  private notifiedVersion: string | undefined;

  constructor(private readonly opts: UpdateControllerOptions) {
    this.value = { state: opts.source ? "idle" : "disabled", current: opts.currentVersion, autoCheck: opts.autoCheck() };
    if (opts.source) {
      const staged = readStaged(opts.updatesDir, opts.platform());
      if (staged && staged.version !== opts.currentVersion) {
        this.staged = staged;
        this.value = { ...this.value, state: "ready", version: staged.version };
      }
    }
  }

  get enabled(): boolean {
    return this.opts.source !== null;
  }

  status(): UpdateStatus {
    return { ...this.value, autoCheck: this.opts.autoCheck() };
  }

  /** Menus are rebuilt only when the state changes, never for each download percent. */
  private set(change: Partial<UpdateStatus>): UpdateStatus {
    const before = this.value.state;
    this.value = { ...this.value, ...change, autoCheck: this.opts.autoCheck() };
    if (this.value.state !== before || change.autoCheck !== undefined || "error" in change) {
      try {
        this.opts.onChange();
      } catch (error) {
        this.opts.log(`update menu refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return this.status();
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private get automatic(): boolean {
    return this.enabled && this.opts.autoCheck();
  }

  /** Schedules the automatic checks (when the switch is on); safe to call again after the switch changes. */
  start(): void {
    this.stop();
    this.failures = 0;
    if (this.automatic) this.schedule(this.opts.firstCheckDelayMs ?? FIRST_CHECK_DELAY_MS);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** The computer woke up: check soon when the last check is old, since timers do not run while it sleeps. */
  onResume(): void {
    if (!this.automatic || this.now() - this.lastAttemptAt < RESUME_CHECK_AFTER_MS) return;
    this.schedule(RESUME_CHECK_DELAY_MS);
  }

  private schedule(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.automaticCheck(), ms);
  }

  /** One automatic check, then the next one: sooner after a failure, as GitHub asks after a rate limit. */
  private async automaticCheck(): Promise<void> {
    const status = await this.check();
    if (status.state === "ready" && status.version && status.version !== this.notifiedVersion) {
      this.notifiedVersion = status.version;
      try {
        this.opts.notifyReady?.(status.version);
      } catch (error) {
        this.opts.log(`update notice failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!this.automatic) return;
    this.schedule(this.nextDelay(status));
  }

  private nextDelay(status: UpdateStatus): number {
    if (status.state !== "error") {
      this.failures = 0;
      return CHECK_EVERY_MS;
    }
    this.failures += 1;
    const wait = this.retryAfterMs ?? RETRY_FIRST_MS * 2 ** (this.failures - 1);
    const delay = Math.min(Math.max(wait, RETRY_MIN_MS), CHECK_EVERY_MS);
    this.opts.log(`next update check in ${Math.round(delay / 60_000)} min`);
    return delay;
  }

  setAutoCheck(on: boolean): UpdateStatus {
    this.opts.saveAutoCheck(on);
    this.opts.log(`automatic update checks ${on ? "on" : "off"}`);
    this.start();
    return this.set({ autoCheck: on });
  }

  /** Looks for a newer version and, when there is one, downloads and checks it. One run at a time. */
  check(): Promise<UpdateStatus> {
    const source = this.opts.source;
    if (!source) return Promise.resolve(this.status());
    if (this.busy) return this.busy;
    if (this.value.state === "ready" || this.value.state === "applying") return Promise.resolve(this.status());
    this.lastAttemptAt = this.now();
    this.retryAfterMs = undefined;
    this.busy = (async () => {
      this.set({ state: "checking", error: undefined, count: undefined });
      try {
        const release = pickRelease(await fetchFeed(source), this.opts.currentVersion);
        const lastCheck = new Date().toISOString();
        if (!release) return this.set({ state: "up_to_date", version: undefined, lastCheck });
        this.opts.log(`update ${release.version} found, downloading`);
        this.set({ state: "downloading", version: release.version, percent: 0, lastCheck });
        let shown = -1;
        this.staged = await stageRelease(source, release, this.opts.updatesDir, fetch, (done, total) => {
          const percent = Math.floor((done / total) * 100);
          if (percent !== shown) {
            shown = percent;
            this.set({ percent });
          }
        });
        this.opts.log(`update ${release.version} downloaded and verified`);
        return this.set({ state: "ready", version: release.version, percent: undefined });
      } catch (error) {
        const code = error instanceof UpdateError ? error.code : "check_failed";
        if (error instanceof UpdateError) this.retryAfterMs = error.retryAfterMs;
        this.opts.log(`update check failed: ${error instanceof Error ? error.message : String(error)}`);
        return this.set({ state: "error", error: code, percent: undefined });
      } finally {
        this.busy = null;
      }
    })();
    return this.busy;
  }

  /** Applies the staged version (the caller has the person's confirmation). */
  async apply(): Promise<UpdateStatus> {
    if (this.opts.platform().update.install === "installer") return this.install();
    const staged = this.staged;
    const databaseDir = this.opts.databaseDir();
    if (!staged || !databaseDir || this.value.state !== "ready") return this.status();
    this.set({ state: "applying", error: undefined, count: undefined, manualZip: undefined });
    const result = await applyUpdate({
      staged,
      bundle: this.opts.bundle(),
      databaseDir,
      fromVersion: this.opts.currentVersion,
      deps: { ...this.opts.deps(), log: this.opts.log },
    });
    if (result.ok) return this.set({ state: "applying" });
    return this.set({
      state: "ready",
      error: result.reason,
      count: result.count,
      manualZip: result.reason === "not_writable" ? staged.zipPath : undefined,
    });
  }

  /**
   * The "installer" platforms (Linux .deb): never while a meeting is processing (#1166: the installer replaces the app
   * under running services). Otherwise the services stop in order, the verified file opens in the system installer,
   * then Sauri quits; its next start backs up and migrates the data.
   */
  async install(): Promise<UpdateStatus> {
    const staged = this.staged;
    if (!staged || this.value.state !== "ready") return this.status();
    const deps = this.opts.deps();
    const count = await deps.processing();
    if (count === null) return this.set({ error: "status_unavailable", count: undefined });
    if (count > 0) return this.set({ error: "processing", count });
    this.set({ state: "applying", error: undefined, count: undefined, manualZip: undefined });
    this.opts.log(`update ${staged.version}: stopping services before the system installer`);
    await deps.stopServices();
    const failure = await this.opts.openPath(staged.zipPath);
    if (failure) {
      this.opts.log(`update ${staged.version}: the installer could not be opened (${failure})`);
      await deps.restartServices();
      return this.set({ state: "ready", error: "installer_failed", manualZip: staged.zipPath });
    }
    this.opts.log(`update ${staged.version}: installer opened, quitting`);
    this.opts.quit();
    return this.status();
  }

  // --- menus and dialogs --------------------------------------------------------------------------------

  menuItems(): MenuItemConstructorOptions[] {
    const locale = this.opts.locale();
    if (!this.enabled) return [];
    const items: MenuItemConstructorOptions[] = [];
    if (this.value.state === "ready" && this.value.version) {
      const key = this.opts.platform().update.install === "installer" ? "update.menu.install" : "update.menu.apply";
      items.push({ label: t(locale, key, { version: this.value.version }), click: () => void this.applyFromMenu() });
    } else {
      const working = this.value.state === "checking" || this.value.state === "downloading" || this.value.state === "applying";
      items.push({ label: t(locale, "update.menu.check"), enabled: !working, click: () => void this.checkFromMenu() });
    }
    items.push({
      label: t(locale, "update.menu.auto"),
      type: "checkbox",
      checked: this.opts.autoCheck(),
      click: (item) => this.setAutoCheck(item.checked),
    });
    return items;
  }

  private async checkFromMenu(): Promise<void> {
    const locale = this.opts.locale();
    const status = await this.check();
    if (status.state === "ready") return this.applyFromMenu();
    const message =
      status.state === "up_to_date"
        ? t(locale, "update.upToDate", { version: status.current })
        : t(locale, "update.checkFailed", { code: status.error ?? "check_failed" });
    await dialog.showMessageBox({ type: status.state === "error" ? "warning" : "info", message, buttons: [t(locale, "update.ok")] });
  }

  async applyFromMenu(): Promise<void> {
    const locale = this.opts.locale();
    const version = this.value.version ?? "";
    if (this.opts.platform().update.install === "installer") {
      const answer = await dialog.showMessageBox({
        type: "info",
        message: t(locale, "update.installer.title", { version }),
        detail: t(locale, "update.installer.detail"),
        buttons: [t(locale, "update.later"), t(locale, "update.install")],
        defaultId: 1,
        cancelId: 0,
      });
      if (answer.response !== 1) return;
      const status = await this.install();
      if (status.error) await this.explainFailure(status);
      return;
    }
    const answer = await dialog.showMessageBox({
      type: "question",
      message: t(locale, "update.ready.title", { version }),
      detail: t(locale, "update.ready.detail"),
      buttons: [t(locale, "update.later"), t(locale, "update.restart")],
      defaultId: 1,
      cancelId: 0,
    });
    if (answer.response !== 1) return;
    const status = await this.apply();
    if (status.state === "ready" && status.error) await this.explainFailure(status);
  }

  /** Why an apply did not happen, in plain words. */
  async explainFailure(status: UpdateStatus): Promise<void> {
    const locale = this.opts.locale();
    let detail: string;
    if (status.error === "processing") detail = plural(locale, "update.failed.processing", status.count ?? 0);
    else if (status.error === "not_writable") detail = t(locale, "update.failed.not_writable", { path: status.manualZip ?? "" });
    else if (status.error === "status_unavailable") detail = t(locale, "update.failed.status_unavailable");
    else if (status.error === "installer_failed") detail = t(locale, "update.failed.installer", { path: status.manualZip ?? "" });
    else detail = t(locale, `update.failed.${status.error === "migration_failed" ? "migration_failed" : "generic"}`);
    await dialog.showMessageBox({ type: "warning", message: t(locale, "update.failed.title"), detail, buttons: [t(locale, "update.ok")] });
  }
}
