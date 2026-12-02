// Desktop texts: Spanish is the source language, English is available (Requirement 6.6).
import en from "./locales/en.json";
import es from "./locales/es.json";
import type { OsFamily } from "./shared/os.ts";

export type Locale = "es" | "en";
export type MessageKey = keyof typeof es;

const CATALOGS: Record<Locale, Record<MessageKey, string>> = { es, en };

let textOs: OsFamily = "mac";

/**
 * The system whose names the texts use: `<key>.windows` or `<key>.linux` replaces `<key>` there; the plain key is the
 * Mac text. Main sets it from `process.platform`, the setup window from its state.
 */
export function setTextOs(os: OsFamily): void {
  textOs = os;
}

export function currentTextOs(): OsFamily {
  return textOs;
}

function template(locale: Locale, key: MessageKey): string {
  return CATALOGS[locale][key] ?? CATALOGS.es[key];
}

export function t(locale: Locale, key: MessageKey, vars: Record<string, string | number> = {}): string {
  const variant = `${key}.${textOs}` as MessageKey;
  const text = textOs !== "mac" && variant in CATALOGS.es ? template(locale, variant) : template(locale, key);
  return text.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
}

/** `_one` / `_other` pair chosen by count. */
export function plural(
  locale: Locale,
  base:
    | "tray.status.processing"
    | "quit.message"
    | "uninstall.processing"
    | "update.failed.processing"
    | "about.uptime.minutes"
    | "about.uptime.days",
  count: number,
): string {
  return t(locale, `${base}_${count === 1 ? "one" : "other"}` as MessageKey, { count });
}

export function formatGigabytes(locale: Locale, bytes: number): string {
  const value = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(bytes / 1e9);
  return `${value} GB`;
}

export const catalogs = CATALOGS;
