/**
 * What the Sauri desktop app exposes to the portal through its preload (`desktop/src/preload.ts`, contract in
 * `desktop/src/shared/portal-api.ts`). In a normal browser there is no bridge and these features say so.
 */
export type FolderKind = "recordings" | "database" | "models";
export const FOLDER_KINDS: readonly FolderKind[] = ["recordings", "database", "models"];

export interface FolderUsage {
  kind: FolderKind;
  path: string;
  usedBytes: number | null;
  freeBytes: number | null;
}

export type RelocateFailure =
  | "processing"
  | "status_unavailable"
  | "cancelled"
  | "busy"
  | "same"
  | "nested"
  | "not_empty"
  | "no_space"
  | "not_writable"
  | "not_a_directory"
  | "foreign"
  | "duplicate"
  | "unavailable"
  | "unsupported_file"
  | "copy_failed"
  | "verify_failed";

export type RelocateResult =
  | { ok: true; kind: FolderKind; path: string; previous: string; previousTrashed: boolean }
  | { ok: false; reason: RelocateFailure; count?: number; neededBytes?: number; freeBytes?: number; detail?: string };

/**
 * The step a move is in (desktop `shared/portal-api.ts`): `choosing` and `confirm_trash` wait for a window of the
 * app; `copying` and `verifying` come with byte counts.
 */
export type RelocatePhase =
  | "choosing"
  | "preparing"
  | "copying"
  | "verifying"
  | "switching"
  | "restarting"
  | "confirm_trash"
  | "trashing";

export interface RelocateProgress {
  kind: FolderKind;
  phase: RelocatePhase;
  bytesDone?: number;
  bytesTotal?: number;
}

/** Where the app's updater stands (desktop `shared/portal-api.ts`, design D12). */
export type UpdateState = "disabled" | "idle" | "checking" | "downloading" | "up_to_date" | "ready" | "applying" | "error";

export interface UpdateStatus {
  state: UpdateState;
  current: string;
  version?: string;
  percent?: number;
  error?: string;
  count?: number;
  manualZip?: string;
  autoCheck: boolean;
  lastCheck?: string;
}

export interface DesktopUpdates {
  status(): Promise<UpdateStatus>;
  check(): Promise<UpdateStatus>;
  /** The button is the person's confirmation: the app stops, migrates the data, swaps itself and opens again. */
  apply(): Promise<UpdateStatus>;
  setAutoCheck(on: boolean): Promise<UpdateStatus>;
  /** Each change of state (not each download percent); returns the function that stops listening. Missing in older app versions. */
  onChange?(listener: (status: UpdateStatus) => void): () => void;
}

/**
 * The services behind the portal (desktop `shared/portal-api.ts`). `starting`: the engines or the worker are still on
 * their first start, so new meetings wait; `problem`: one did not start or keeps failing.
 */
export interface ServicesStatus {
  starting: boolean;
  problem: boolean;
}

/**
 * How the window draws its title bar (desktop `shared/portal-api.ts`). `inset` (macOS): no title bar, the traffic
 * lights sit over the portal's top bar, which leaves room for them and moves the window; `native`: nothing to do.
 */
export type TitleBar = "inset" | "native";

/** In native full screen macOS hides the traffic lights. */
export interface WindowState {
  fullScreen: boolean;
}

/** Which system the texts name: the Mac's Finder and menu bar, or Windows' and Linux's own names. */
export type OsFamily = "mac" | "windows" | "linux";

export interface SauriDesktop {
  /** Missing in app versions that kept the system's title bar. */
  titleBar?: TitleBar;
  /** Missing in app versions that ran only on a Mac. */
  os?: OsFamily;
  /**
   * `sidebar`: the window draws macOS's sidebar material under a transparent page, so the portal leaves its side
   * panel see-through. Missing when the app keeps an opaque window (the default).
   */
  vibrancy?: "sidebar";
  getWindowState?(): Promise<WindowState>;
  /** Each time the window enters or leaves full screen; returns the function that stops listening. */
  onWindowState?(listener: (state: WindowState) => void): () => void;
  getPaths(): Promise<FolderUsage[]>;
  relocate(kind: FolderKind): Promise<RelocateResult>;
  /** Each step of a running move; returns the function that stops listening. Missing in older app versions. */
  onRelocateProgress?(listener: (progress: RelocateProgress) => void): () => void;
  markSetupDone(): Promise<void>;
  /** The language chosen in the app's setup. Missing in older app versions. */
  getLocale?(): Promise<string>;
  /** Missing in app versions older than the updater. */
  updates?: DesktopUpdates;
  /** Missing in app versions that opened the portal only once every service was ready. */
  getServicesStatus?(): Promise<ServicesStatus>;
  onServicesStatus?(listener: (status: ServicesStatus) => void): () => void;
}

declare global {
  interface Window {
    sauriDesktop?: SauriDesktop;
  }
}

/** The desktop app's bridge, or null in a normal browser. */
export function desktopBridge(): SauriDesktop | null {
  return typeof window !== "undefined" && window.sauriDesktop ? window.sauriDesktop : null;
}
