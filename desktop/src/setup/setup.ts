// Setup window: hardware check, name and folders (phase A), then the startup progress and any startup error.
import { formatGigabytes, type Locale, type MessageKey, setTextOs, t } from "../i18n.ts";
import type { HardwareReport } from "../main/hardware.ts";
import { FOLDER_KINDS, type UserFolders } from "../shared/folders.ts";
import type { FolderInfo, SetupApi, SetupState, View } from "../shared/setup-api.ts";
import { menuButton } from "./menu.ts";

declare global {
  interface Window {
    sauriSetup: SetupApi;
  }
}

const api = window.sauriSetup;
const root = document.getElementById("app") as HTMLElement;
const languageSlot = document.getElementById("language") as HTMLElement;

const STEPS = 3;
/** Each language written in itself (the endonym), whatever the interface language. */
const LANGUAGES: readonly { value: Locale; text: string }[] = [
  { value: "es", text: "Español" },
  { value: "en", text: "English" },
];

type Screen = "hardware" | "identity" | "folders" | "view";
let state: SetupState;
let screen: Screen = "hardware";
let hardware: HardwareReport | undefined;
let folders: FolderInfo[] = [];
let current: View | undefined;
let nameError = "";
let finishError = "";
let busy = false;
let shownScreen: Screen | undefined;
let shownStep = 0;
let refocusLanguage = false;

type Child = Node | string | null | undefined | false;

function h(tag: string, attrs: Record<string, string | boolean | ((event: Event) => void)> = {}, ...children: Child[]) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (typeof value === "function") element.addEventListener(key.slice(2), value);
    else if (value === true) element.setAttribute(key, "");
    else if (value !== false) element.setAttribute(key, value);
  }
  for (const child of children) if (child) element.append(child);
  return element;
}

const L = (key: MessageKey, vars?: Record<string, string | number>) => t(state.locale, key, vars);
const gb = (bytes: number) => formatGigabytes(state.locale, bytes);

function languageMenu(): HTMLElement {
  const current = LANGUAGES.find((language) => language.value === state.locale) ?? LANGUAGES[0];
  return menuButton({
    id: "locale",
    label: L("setup.language.current", { language: current.text }),
    options: LANGUAGES.map((language) => ({ ...language, lang: language.value })),
    value: state.locale,
    onSelect: (value) => void changeLocale(value as Locale),
  });
}

/** Step dots: the current step is a wider capsule; each dot names its step for screen readers. */
function stepDots(step: number): HTMLElement {
  const dots = Array.from({ length: STEPS }, (_, index) =>
    h("li", { class: "dot", "aria-current": index + 1 === step ? "step" : false }, h("span", { class: "sr-only" }, L("setup.step", { n: index + 1 }))),
  );
  return h("ol", { class: "steps", "aria-label": L("setup.steps") }, ...dots);
}

async function changeLocale(locale: Locale): Promise<void> {
  await api.setLocale(locale);
  state.locale = locale;
  document.documentElement.lang = locale;
  refocusLanguage = true;
  render();
}

function hardwareScreen(): HTMLElement[] {
  const report = hardware as HardwareReport;
  const arch = report.problems.find((problem) => problem.code === "arch");
  const macos = report.problems.find((problem) => problem.code === "macos");
  const memory = report.warnings.find((warning) => warning.code.startsWith("memory"));
  const disk = report.warnings.find((warning) => warning.code === "disk_low");
  const untested = report.warnings.find((warning) => warning.code === "os_untested");
  const row = (label: string, value: string, mark: "ok" | "warn" | "fail") =>
    h(
      "li",
      { class: "row" },
      h("span", { class: "label" }, label),
      h("span", { class: "value" }, value),
      h("span", { class: `mark ${mark}`, role: "img", "aria-label": L(`hardware.status.${mark}`) }, mark === "ok" ? "✓" : "!"),
    );
  const notices: HTMLElement[] = [];
  if (arch) notices.push(h("p", { class: "notice fail" }, L("hardware.arch.fail")));
  if (macos && macos.code === "macos") {
    notices.push(h("p", { class: "notice fail" }, L("hardware.macos.fail", { version: macos.version, minimum: macos.minimum })));
  }
  if (memory?.code === "memory_lighter") {
    notices.push(h("p", { class: "notice warn" }, L("hardware.memory.lighter", { gib: memory.gib, needed: memory.needed, missing: memory.missing })));
  } else if (memory?.code === "memory_none") {
    const process = L(memory.process === "summary" ? "process.summary" : "process.transcription");
    notices.push(h("p", { class: "notice warn" }, L("hardware.memory.none", { gib: memory.gib, needed: memory.needed, process })));
  }
  if (untested?.code === "os_untested") notices.push(h("p", { class: "notice warn" }, L("hardware.os.untested", { name: untested.name })));
  if (disk?.code === "disk_low") {
    notices.push(h("p", { class: "notice warn" }, L("hardware.disk.low", { needed: gb(disk.neededBytes), missing: gb(disk.missingBytes) })));
  }
  const blocked = report.problems.length > 0;
  return [
    h("h1", {}, L("hardware.title")),
    h("p", { class: "intro" }, L("hardware.intro")),
    h(
      "ul",
      { class: "group" },
      row(L("hardware.arch"), arch ? report.arch : L("hardware.arch.ok"), arch ? "fail" : "ok"),
      row(L("hardware.macos"), report.macosVersion, macos ? "fail" : untested ? "warn" : "ok"),
      row(L("hardware.memory"), `${report.memoryGib} GB`, memory ? "warn" : "ok"),
      row(L("hardware.disk"), gb(report.diskFreeBytes), disk ? "warn" : "ok"),
    ),
    ...notices,
    blocked ? h("p", { class: "notice fail" }, L("hardware.blocked")) : null,
    h(
      "div",
      { class: "actions" },
      blocked
        ? h("button", { type: "button", class: "primary", onclick: () => void api.quit() }, L("action.quit"))
        : h("button", { type: "button", class: "primary", id: "hardware-continue", onclick: () => go(state.step) }, L("setup.continue")),
    ),
  ].filter(Boolean) as HTMLElement[];
}

function identityScreen(): HTMLElement[] {
  const input = h("input", {
    type: "text",
    id: "name",
    autocomplete: "name",
    maxlength: "255",
    value: state.name,
  }) as HTMLInputElement;
  const submit = async () => {
    if (busy) return;
    busy = true;
    const result = await api.saveName(input.value);
    busy = false;
    if (!result.ok) {
      nameError = L(result.error === "long" ? "identity.long" : "identity.empty");
      return render();
    }
    state.name = input.value.trim();
    nameError = "";
    go("folders");
  };
  input.addEventListener("keydown", (event) => {
    if ((event as KeyboardEvent).key === "Enter") void submit();
  });
  // A language change re-renders this screen; focus then stays on the language button.
  if (!refocusLanguage) queueMicrotask(() => input.focus());
  if (nameError) {
    input.setAttribute("aria-invalid", "true");
    input.setAttribute("aria-describedby", "name-error");
  }
  return [
    h("h1", {}, L("identity.title")),
    h("p", { class: "intro" }, L("identity.intro")),
    h("div", { class: "group" }, h("div", { class: "row row--field" }, h("label", { class: "label", for: "name" }, L("identity.label")), input)),
    h("p", { class: "error-text", id: "name-error", role: "alert" }, nameError),
    h(
      "div",
      { class: "actions" },
      h("button", { type: "button", class: "ghost", onclick: () => go("hardware") }, L("setup.back")),
      h("button", { type: "button", class: "primary", id: "identity-continue", onclick: () => void submit() }, L("setup.continue")),
    ),
  ];
}

function issueText(info: FolderInfo): string {
  return info.issue ? L(`folders.error.${info.issue}` as MessageKey) : "";
}

function foldersScreen(): HTMLElement[] {
  const rows = folders.map((info) => {
    const errorId = `folder-${info.kind}-error`;
    return h(
      "li",
      { class: info.issue ? "row folder invalid" : "row folder", "data-kind": info.kind },
      h(
        "div",
        { class: "folder-text" },
        h("strong", { class: "folder-name" }, L(`folder.${info.kind}` as MessageKey)),
        h("span", { class: "hint" }, L(`folders.hint.${info.kind}` as MessageKey)),
        h("span", { class: "path" }, info.path),
        info.freeBytes !== null ? h("span", { class: "free" }, L("folders.free", { free: gb(info.freeBytes) })) : null,
        info.issue ? h("span", { class: "error-text", id: errorId, role: "alert" }, issueText(info)) : null,
      ),
      h(
        "button",
        {
          type: "button",
          class: "secondary small",
          "aria-describedby": info.issue ? errorId : false,
          onclick: () => void choose(info.kind),
        },
        L("folders.change"),
      ),
    );
  });
  const invalid = folders.some((info) => info.issue);
  return [
    h("h1", {}, L("folders.title")),
    h("p", { class: "intro" }, L("folders.intro")),
    h("ul", { class: "group" }, ...rows),
    finishError ? h("p", { class: "notice fail", role: "alert" }, finishError) : null,
    h(
      "div",
      { class: "actions" },
      invalid ? h("p", { class: "actions-hint", id: "folders-blocked" }, L("folders.continue.blocked")) : null,
      h("button", { type: "button", class: "ghost", onclick: () => void back() }, L("setup.back")),
      h(
        "button",
        {
          type: "button",
          class: "primary",
          id: "folders-continue",
          disabled: invalid || busy,
          "aria-describedby": invalid ? "folders-blocked" : false,
          onclick: () => void finish(),
        },
        L("folders.continue"),
      ),
    ),
  ].filter(Boolean) as HTMLElement[];
}

function currentFolders(): UserFolders {
  return Object.fromEntries(folders.map((info) => [info.kind, info.path])) as UserFolders;
}

async function choose(kind: FolderInfo["kind"]): Promise<void> {
  const picked = await api.choose(kind);
  if (!picked) return;
  folders = await api.inspect({ ...currentFolders(), [kind]: picked });
  render();
}

async function back(): Promise<void> {
  await api.back();
  go("identity");
}

async function finish(): Promise<void> {
  if (busy) return;
  busy = true;
  finishError = "";
  render();
  const result = await api.finish(currentFolders());
  busy = false;
  if (result.ok) return;
  if (result.folders) folders = result.folders;
  if (result.message) finishError = result.message;
  screen = "folders";
  render();
}

function viewScreen(view: View): HTMLElement[] {
  if (view.view === "progress") {
    return [h("div", { class: "progress" }, h("div", { class: "spinner", "aria-hidden": "true" }), h("p", { id: "progress" }, L(view.key)))];
  }
  return [
    h("h1", {}, L("error.title")),
    h("p", { class: "notice fail", role: "alert", id: "startup-error" }, view.message),
    h(
      "div",
      { class: "actions" },
      h("button", { type: "button", class: "secondary", onclick: () => void api.openLogs() }, L("action.logs")),
      h("button", { type: "button", class: view.canRetry ? "secondary" : "primary", onclick: () => void api.quit() }, L("action.quit")),
      view.canRetry ? h("button", { type: "button", class: "primary", onclick: () => void api.retry() }, L("action.retry")) : null,
    ),
  ];
}

function go(next: Screen): void {
  screen = next;
  if (next === "folders") void loadFolders();
  render();
}

async function loadFolders(): Promise<void> {
  folders = await api.inspect(state.folders);
  render();
}

function render(): void {
  const step = state.mode === "setup" ? { hardware: 1, identity: 2, folders: 3, view: 0 }[screen] : 0;
  let body: HTMLElement[] = [];
  if (screen === "view" && current) body = viewScreen(current);
  else if (screen === "hardware" && hardware) body = hardwareScreen();
  else if (screen === "identity") body = identityScreen();
  else if (screen === "folders" && folders.length === FOLDER_KINDS.length) body = foldersScreen();
  const stage = h("div", { class: "stage" }, step ? stepDots(step) : null, ...body);
  // Only a change of screen moves: forward slides in from the trailing edge, back from the leading one.
  if (body.length > 0 && shownScreen !== undefined && screen !== shownScreen) {
    stage.classList.add(step && shownStep && step < shownStep ? "enter-back" : "enter");
  }
  if (body.length > 0) {
    shownScreen = screen;
    shownStep = step;
  }
  languageSlot.replaceChildren(languageMenu());
  root.replaceChildren(stage);
  if (refocusLanguage) {
    refocusLanguage = false;
    document.getElementById("locale")?.focus();
  }
}

api.onView((view) => {
  current = view;
  screen = "view";
  render();
});

async function start(): Promise<void> {
  state = await api.state();
  setTextOs(state.os);
  document.documentElement.lang = state.locale;
  if (state.mode === "startup" || state.view) {
    current = state.view ?? { view: "progress", key: "startup.title" };
    screen = "view";
    return render();
  }
  hardware = await api.hardware();
  // A resumed setup opens at the pending step, unless this Mac cannot run Sauri.
  screen = hardware.problems.length === 0 && state.step === "folders" ? "folders" : "hardware";
  if (screen === "folders") return go("folders");
  render();
}

void start();
