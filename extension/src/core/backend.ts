// Where the local Sauri app answers: the desktop app listens on 41750.
import { validateTransport } from "./api/transport";

export const DESKTOP_BACKEND_URL = "http://localhost:41750";

const configured: string | undefined = import.meta.env.VITE_SAURI_BACKEND_URL;
/** Candidates in order of preference; a build pointed at one backend only tries that one. */
export const BACKEND_CANDIDATES: readonly string[] = configured ? [configured] : [DESKTOP_BACKEND_URL];

/** chrome.storage.session key of the address found last, shared by the extension's own pages. */
export const BACKEND_URL_KEY = "sauriBackendUrl";
const PROBE_TIMEOUT_MS = 5_000;

/** Sauri's /health carries `service: "sauri"`, so another local program is never taken for the app. */
export function isSauriHealth(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const fields = body as Record<string, unknown>;
  return fields.status === "ok" && fields.service === "sauri";
}

/** Whether Sauri, and not another local program, answers at `url`. Never sends credentials. */
export async function answersAsSauri(url: string): Promise<boolean> {
  validateTransport(url);
  try {
    const response = await fetch(`${url}/health`, {
      cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return response.ok && isSauriHealth(await response.json());
  } catch {
    return false;
  }
}

let remembered: string | undefined;

/** The address found last in this browser session, if it is still one of the candidates. */
export async function rememberedBackendUrl(): Promise<string | undefined> {
  if (remembered) return remembered;
  try {
    const value = (await chrome.storage.session.get(BACKEND_URL_KEY))[BACKEND_URL_KEY];
    if (typeof value === "string" && BACKEND_CANDIDATES.includes(value)) remembered = value;
  } catch {
    // Without session storage the address is found again; it is only a shortcut.
  }
  return remembered;
}

async function remember(url: string | null): Promise<void> {
  remembered = url ?? undefined;
  try {
    if (url) await chrome.storage.session.set({ [BACKEND_URL_KEY]: url });
    else await chrome.storage.session.remove(BACKEND_URL_KEY);
  } catch {
    // Same as above: the in-memory value still serves this page.
  }
}

/** Probes every candidate and remembers the preferred one that answers as Sauri; null when none does. */
export async function discoverBackendUrl(): Promise<string | null> {
  const answers = await Promise.all(BACKEND_CANDIDATES.map(answersAsSauri));
  const found = BACKEND_CANDIDATES.find((_, index) => answers[index]) ?? null;
  await remember(found);
  return found;
}

/** The remembered address, else a fresh discovery. */
export async function resolveBackendUrl(): Promise<string | null> {
  return (await rememberedBackendUrl()) ?? discoverBackendUrl();
}

/** Drops the remembered address once the app stops answering there (it may have moved to the new port). */
export function forgetBackendUrl(): Promise<void> {
  return remember(null);
}
