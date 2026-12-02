import { Check, Ellipsis, GripVertical, Mic, MicOff, Pause, Play, Square, X } from 'lucide';
import { t } from '../i18n';
import tokens from '../core/design/tokens.css?raw';
import glass from '../core/design/glass.css?raw';
import { icon, iconHtml } from './icons';

export interface RecordingUI {
  sessionId: string;
  paused: boolean;
  elapsedMs: number;
  segmentStartedAt?: number;
  showControlBar: boolean;
  micLabel?: string;
  micActive?: boolean;
}

// The same token and glass files as the extension pages, resolved inside the shadow root through `:host`.
// The host carries an inline `all: initial` against the page's CSS, and inline styles beat `:host` rules,
// so type and color are set on each top-level piece (`.layer`) instead of on the host.
// Every piece is dark glass: it sits on somebody else's page and must read on any call background.
const styles = `
  ${tokens}
  :host { all: initial; color-scheme: light dark; font: var(--ds-text-md)/var(--ds-leading) var(--ds-font-sans); color: var(--ds-fg); }
  ${glass}
  * { box-sizing: border-box; }
  .layer { pointer-events: auto; color-scheme: dark; font: 400 var(--ds-text-md)/var(--ds-leading) var(--ds-font-sans); letter-spacing: 0; text-align: start; color: var(--ds-nav-fg-strong); -webkit-font-smoothing: antialiased; }
  button { font: inherit; color: inherit; cursor: pointer; min-height: var(--ds-target); min-width: var(--ds-target); padding: 0 var(--ds-space-3); border: 0; border-radius: var(--ds-radius-pill); background: transparent; display: inline-flex; align-items: center; justify-content: center; gap: var(--ds-space-2); transition: transform 100ms ease-out, background-color var(--ds-duration) var(--ds-ease); }
  button:hover:not(:disabled) { background: color-mix(in srgb, currentColor 14%, transparent); }
  button:active:not(:disabled) { transform: scale(0.97); transition-duration: 0s; }
  button:disabled { opacity: .55; cursor: not-allowed; }
  button:focus-visible, [tabindex]:focus-visible { outline: var(--ds-focus-width) solid var(--ds-focus); outline-offset: var(--ds-focus-offset); }
  svg { display: block; flex: 0 0 auto; }
  [hidden] { display: none !important; }
  .dot { display: inline-block; flex: 0 0 auto; width: 10px; height: 10px; border-radius: var(--ds-radius-pill); background: var(--ds-recording); animation: pulse 1.4s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: .35; } }

  .notice { position: fixed; top: 16px; left: 50%; transform: translateX(-50%); width: min(560px, calc(100vw - 24px)); display: flex; align-items: center; gap: var(--ds-space-3); padding: var(--ds-space-1) var(--ds-space-1) var(--ds-space-1) var(--ds-space-4); border-radius: 26px; animation: drop var(--ds-duration-spring) var(--ds-ease-spring) backwards; }
  .notice p { flex: 1; margin: 0; padding: var(--ds-space-2) 0; }
  .notice b { font-weight: 600; }
  @keyframes drop { from { transform: translate(-50%, -12px); } }

  .shade { position: fixed; inset: 0; background: var(--ds-scrim-strong); color: var(--ds-on-scrim); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: var(--ds-space-3); text-align: center; padding: var(--ds-space-4); }
  .shade h2 { margin: 0; font: 600 var(--ds-text-lg)/1.3 var(--ds-font-sans); letter-spacing: -0.01em; }
  .shade strong { display: block; font: 600 min(120px, 30vw)/1 var(--ds-font-sans); letter-spacing: -0.03em; font-variant-numeric: tabular-nums; }
  .shade strong.tick { animation: tick var(--ds-duration-spring) var(--ds-ease-spring) backwards; }
  @keyframes tick { from { transform: scale(0.6); opacity: 0; } }
  .shade button { margin-top: var(--ds-space-3); padding: 0 var(--ds-space-6); border: 1px solid var(--ds-on-scrim); color: var(--ds-on-scrim); }
  .shade button:focus-visible { outline-color: var(--ds-on-scrim); }

  .bar { position: fixed; left: 24px; bottom: 28px; max-width: calc(100vw - 16px); display: flex; align-items: center; gap: 2px; padding: var(--ds-space-1); border-radius: var(--ds-radius-pill); }
  .bar .handle { position: relative; min-width: 32px; padding: 0; color: var(--ds-nav-fg); touch-action: none; cursor: grab; }
  .bar .handle::after { content: ""; position: absolute; inset: 0 -6px; }
  .bar .handle:active { cursor: grabbing; }
  .rec { display: inline-flex; align-items: center; gap: var(--ds-space-2); padding: 0 var(--ds-space-3) 0 var(--ds-space-1); white-space: nowrap; }
  .time { min-width: 5ch; font: 600 var(--ds-text-base)/1 var(--ds-font-sans); letter-spacing: -0.01em; font-variant-numeric: tabular-nums; }
  .status { font-size: var(--ds-text-sm); }
  .status:empty { display: none; }
  .bar.paused .dot { animation: none; background: var(--ds-nav-fg); }
  .bar .round { width: var(--ds-target); padding: 0; }
  .bar .pause { background: color-mix(in srgb, var(--ds-nav-fg-strong) 14%, transparent); }
  .bar .pause:hover:not(:disabled) { background: color-mix(in srgb, var(--ds-nav-fg-strong) 22%, transparent); }
  .bar .save { background: var(--ds-accent); color: var(--ds-accent-fg); }
  .bar .save:hover:not(:disabled) { background: var(--ds-accent-hover); }
  .bar .save svg { fill: currentColor; }
  .bar .divider { width: 1px; height: 24px; margin: 0 var(--ds-space-1); background: color-mix(in srgb, var(--ds-nav-fg-strong) 18%, transparent); }
  .error { position: absolute; left: 0; bottom: calc(100% + var(--ds-space-2)); max-width: min(360px, calc(100vw - 16px)); padding: var(--ds-space-2) var(--ds-space-3); border-radius: var(--ds-radius-md); color: var(--ds-fg); }
  .error:empty { display: none; }

  .menu { position: fixed; min-width: 220px; max-width: min(320px, calc(100vw - 16px)); margin: 0; padding: var(--ds-space-1); list-style: none; border-radius: var(--ds-radius-md); color: var(--ds-fg); }
  .menu button { width: 100%; justify-content: flex-start; gap: var(--ds-space-3); padding: 0 var(--ds-space-3); border-radius: var(--ds-radius-sm); text-align: start; }
  .menu button:hover:not(:disabled), .menu button:focus-visible { background: var(--ds-fill-hover); }
  .menu button:active:not(:disabled) { transform: none; background: var(--ds-fill-strong); }
  .menu .label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .menu .hint { margin: 0; padding: var(--ds-space-1) var(--ds-space-3) var(--ds-space-2); font-size: var(--ds-text-xs); }

  .confirmation { position: fixed; width: min(340px, calc(100vw - 16px)); padding: var(--ds-space-4); border-radius: var(--ds-radius-lg); color: var(--ds-fg); }
  .confirmation b { display: block; font: 600 var(--ds-text-base)/1.3 var(--ds-font-sans); letter-spacing: -0.01em; }
  .confirmation p { margin: var(--ds-space-2) 0 var(--ds-space-4); }
  .confirmation .actions { display: flex; flex-wrap: wrap; gap: var(--ds-space-2); justify-content: flex-end; }
  .confirmation .keep { background: var(--ds-fill-hover); }
  .confirmation .keep:hover:not(:disabled) { background: var(--ds-fill-strong); }
  .confirmation .discard { background: var(--ds-danger); color: var(--ds-danger-fg); }
  .confirmation .discard:hover:not(:disabled) { background: var(--ds-danger-hover); }

  @media (prefers-reduced-motion: reduce) {
    .dot { animation: none; }
    button { transition: none; }
    button:active:not(:disabled) { transform: none; }
    .notice { animation: none; }
    .shade strong.tick { animation: fade 150ms ease-out backwards; }
  }
  @keyframes fade { from { opacity: 0; } }
  @media (forced-colors: active) {
    button { border: 1px solid ButtonText; }
    .dot { background: Highlight; }
  }
`;

const GLASS_BAR = 'layer ds-glass ds-glass--clear ds-glass--float';
const GLASS_POPUP = 'layer ds-glass ds-glass--thick ds-glass--float ds-glass-enter';

function createHost(id: string): ShadowRoot {
  const host = document.createElement('div');
  host.id = id;
  host.style.cssText = 'all:initial;color-scheme:light dark;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = styles;
  shadow.append(style);
  document.documentElement.append(host);
  return shadow;
}

/** "meeting" keeps the Google Meet wording; "tab" is neutral for any other page. */
export type OverlayVariant = 'meeting' | 'tab';

export function showNotice(variant: OverlayVariant = 'meeting'): boolean {
  const existing = document.getElementById('sauri-consent-banner-host');
  if (existing?.shadowRoot) return false;
  // A previous extension version may have left a closed shadow root behind.
  existing?.remove();
  const shadow = createHost('sauri-consent-banner-host');
  const notice = document.createElement('div');
  notice.className = `notice ${GLASS_BAR} ds-glass-enter`;
  notice.setAttribute('role', 'status');
  const [title, hint] = variant === 'tab' ? [t('overlay:tabNotice'), t('overlay:tabNoticeHint')] : [t('overlay:notice'), t('overlay:noticeHint')];
  notice.innerHTML = `<span class="dot" aria-hidden="true"></span><p><b>${title}</b> ${hint}</p><button class="round" aria-label="${t('overlay:close')}">${iconHtml(X, 16)}</button>`;
  notice.querySelector('button')!.onclick = () => shadow.host.remove();
  shadow.append(notice);
  return true;
}

let countdownCancel: (() => void) | undefined;
export function cancelCountdown(): void { countdownCancel?.(); }

export function showCountdown(seconds: number, requestId: string, variant: OverlayVariant = 'meeting'): Promise<{ ok: boolean }> {
  cancelCountdown();
  const shadow = createHost('sauri-countdown-host');
  const dialog = document.createElement('div');
  dialog.className = 'shade layer';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', t('overlay:countdown'));
  dialog.innerHTML = `<h2>${t('overlay:countdown')}</h2><strong aria-live="polite"></strong><span>${variant === 'tab' ? t('overlay:tabCountdownHint') : t('overlay:countdownHint')}</span><button>${t('overlay:cancel')}</button>`;
  shadow.append(dialog);
  const previousFocus = document.activeElement as HTMLElement | null;
  const number = dialog.querySelector('strong')!;
  return new Promise(resolve => {
    const endsAt = Date.now() + seconds * 1000;
    const finish = (ok: boolean) => {
      clearInterval(timer);
      window.removeEventListener('pagehide', cancel);
      dialog.removeEventListener('keydown', onKey);
      shadow.host.remove();
      countdownCancel = undefined;
      previousFocus?.focus();
      resolve({ ok });
    };
    const cancel = () => finish(false);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') cancel();
      if (event.key === 'Tab') { event.preventDefault(); dialog.querySelector('button')!.focus(); }
    };
    const update = () => {
      const remaining = Math.ceil((endsAt - Date.now()) / 1000);
      if (remaining <= 0) { finish(true); return; }
      if (number.textContent === String(remaining)) return;
      number.textContent = String(remaining);
      // Restart the scale-in on every new number.
      number.classList.remove('tick');
      void number.offsetWidth;
      number.classList.add('tick');
    };
    const timer = setInterval(update, 100);
    countdownCancel = cancel;
    dialog.dataset.requestId = requestId;
    dialog.querySelector('button')!.onclick = cancel;
    dialog.addEventListener('keydown', onKey);
    window.addEventListener('pagehide', cancel, { once: true });
    update();
    dialog.querySelector('button')!.focus();
  });
}

let timer: ReturnType<typeof setInterval> | undefined;
let removeDrag: (() => void) | undefined;
let closeMenu: (() => void) | undefined;
let currentUI: RecordingUI | undefined;

export function hideRecordingUI(): void {
  clearInterval(timer);
  closeMenu?.();
  removeDrag?.();
  removeDrag = undefined;
  currentUI = undefined;
  document.getElementById('sauri-recording-host')?.remove();
  document.getElementById('sauri-consent-banner-host')?.remove();
}

function enableDrag(bar: HTMLElement, handle: HTMLButtonElement): () => void {
  let origin: { x: number; y: number; left: number; top: number } | undefined;
  const move = (left: number, top: number) => {
    bar.style.left = `${Math.max(0, Math.min(left, window.innerWidth - bar.offsetWidth))}px`;
    bar.style.top = `${Math.max(0, Math.min(top, window.innerHeight - bar.offsetHeight))}px`;
    bar.style.bottom = 'auto';
  };
  handle.addEventListener('pointerdown', event => {
    const rect = bar.getBoundingClientRect();
    origin = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointermove', event => {
    if (origin) move(origin.left + event.clientX - origin.x, origin.top + event.clientY - origin.y);
  });
  const release = () => { origin = undefined; };
  handle.addEventListener('pointerup', release);
  handle.addEventListener('pointercancel', release);
  handle.addEventListener('lostpointercapture', release);
  handle.onkeydown = event => {
    const directions: Record<string, [number, number]> = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, -10], ArrowDown: [0, 10] };
    if (!directions[event.key]) return;
    event.preventDefault();
    const rect = bar.getBoundingClientRect();
    const [x, y] = directions[event.key];
    move(rect.left + x, rect.top + y);
  };
  const resize = () => { const rect = bar.getBoundingClientRect(); move(rect.left, rect.top); };
  window.addEventListener('resize', resize);
  return () => window.removeEventListener('resize', resize);
}

/** Places a popup next to its anchor: above when there is room (the bar starts at the bottom), else below. */
function placeNear(popup: HTMLElement, anchor: HTMLElement): void {
  const rect = anchor.getBoundingClientRect();
  const gap = 8;
  const above = rect.top > popup.offsetHeight + gap * 2;
  popup.style.left = `${Math.max(gap, Math.min(rect.left, window.innerWidth - popup.offsetWidth - gap))}px`;
  if (above) popup.style.bottom = `${window.innerHeight - rect.top + gap}px`;
  else popup.style.top = `${rect.bottom + gap}px`;
  popup.style.transformOrigin = above ? 'bottom left' : 'top left';
}

/** A small menu anchored to a bar button: arrows move, Escape closes and returns focus, Tab or a click outside closes. */
function openMenu(root: ShadowRoot, trigger: HTMLButtonElement, label: string, build: (menu: HTMLElement, close: () => void) => void): void {
  const wasOpen = trigger.getAttribute('aria-expanded') === 'true';
  closeMenu?.();
  if (wasOpen) return;
  const menu = document.createElement('div');
  menu.className = `menu ${GLASS_POPUP}`;
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', label);
  const items = () => Array.from(menu.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]'));
  const outside = (event: Event) => { const path = event.composedPath(); if (!path.includes(menu) && !path.includes(trigger)) close(); };
  const close = (returnFocus = false) => {
    menu.remove();
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    closeMenu = undefined;
    if (returnFocus) trigger.focus();
  };
  build(menu, () => close(false));
  menu.onkeydown = event => {
    const list = items();
    const index = list.indexOf(event.composedPath()[0] as HTMLButtonElement);
    const go = (next: number) => { event.preventDefault(); list[(next + list.length) % list.length]?.focus(); };
    if (event.key === 'ArrowDown') go(index + 1);
    else if (event.key === 'ArrowUp') go(index <= 0 ? list.length - 1 : index - 1);
    else if (event.key === 'Home') go(0);
    else if (event.key === 'End') go(list.length - 1);
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
    else if (event.key === 'Tab') close(false);
  };
  root.append(menu);
  placeNear(menu, trigger);
  trigger.setAttribute('aria-expanded', 'true');
  document.addEventListener('pointerdown', outside, true);
  closeMenu = () => close(false);
  items()[0]?.focus();
}

export function syncRecordingUI(state: RecordingUI): void {
  currentUI = state;
  if (!state.showControlBar) {
    clearInterval(timer);
    closeMenu?.();
    removeDrag?.();
    removeDrag = undefined;
    document.getElementById('sauri-recording-host')?.remove();
    return;
  }
  let shadow = document.getElementById('sauri-recording-host')?.shadowRoot;
  if (!shadow) {
    shadow = createHost('sauri-recording-host');
    const bar = document.createElement('div');
    bar.className = `bar ${GLASS_BAR}`;
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', t('overlay:controls'));
    bar.innerHTML = `<button class="handle" aria-label="${t('overlay:drag')}">${iconHtml(GripVertical)}</button>`
      + `<span class="rec"><span class="dot" aria-hidden="true"></span><span class="time" role="timer"></span><span class="status"></span></span>`
      + `<button class="pause round"></button>`
      + `<button class="save round" aria-label="${t('overlay:stop')}" title="${t('overlay:stop')}">${iconHtml(Square, 14)}</button>`
      + `<span class="divider" aria-hidden="true"></span>`
      + `<button class="mic round" aria-label="${t('overlay:microphone')}" aria-haspopup="menu" aria-expanded="false"></button>`
      + `<button class="more round" aria-label="${t('overlay:more')}" title="${t('overlay:more')}" aria-haspopup="menu" aria-expanded="false">${iconHtml(Ellipsis)}</button>`
      + `<span class="error ds-glass ds-glass--thick" role="alert"></span>`;
    shadow.append(bar);
    const root = shadow;
    const command = async (type: string) => {
      const sessionId = currentUI?.sessionId;
      root.querySelector('.error')!.textContent = '';
      const buttons = root.querySelectorAll<HTMLButtonElement>('button');
      buttons.forEach(button => { button.disabled = true; });
      try {
        const response = await chrome.runtime.sendMessage({ type, sessionId });
        if (!response?.ok) throw new Error('Capture control rejected');
      } catch {
        root.querySelector('.error')!.textContent = t('overlay:controlError');
      } finally { buttons.forEach(button => { button.disabled = false; }); }
    };
    const more = bar.querySelector<HTMLButtonElement>('.more')!;
    const mic = bar.querySelector<HTMLButtonElement>('.mic')!;
    const confirmDiscard = () => {
      if (root.querySelector('.confirmation')) return;
      const confirmation = document.createElement('div');
      confirmation.className = `confirmation ${GLASS_POPUP}`;
      confirmation.setAttribute('role', 'alertdialog');
      confirmation.setAttribute('aria-modal', 'true');
      confirmation.setAttribute('aria-label', t('overlay:confirm'));
      confirmation.innerHTML = `<b>${t('overlay:confirm')}</b><p>${t('overlay:discardHint')}</p><div class="actions"><button class="keep">${t('overlay:keep')}</button><button class="discard">${t('overlay:discard')}</button></div>`;
      const close = () => { confirmation.remove(); more.focus(); };
      confirmation.querySelector<HTMLButtonElement>('.keep')!.onclick = close;
      confirmation.querySelector<HTMLButtonElement>('.discard')!.onclick = () => { void command('cancel-capture'); };
      confirmation.onkeydown = event => {
        if (event.key === 'Escape') close();
        if (event.key === 'Tab') {
          event.preventDefault();
          const target = event.composedPath()[0];
          confirmation.querySelector<HTMLButtonElement>(target === confirmation.querySelector('.keep') ? '.discard' : '.keep')!.focus();
        }
      };
      root.append(confirmation);
      placeNear(confirmation, bar);
      confirmation.querySelector<HTMLButtonElement>('.keep')!.focus();
    };
    bar.querySelector<HTMLButtonElement>('.pause')!.onclick = () => { void command(currentUI?.paused ? 'resume-capture' : 'pause-capture'); };
    bar.querySelector<HTMLButtonElement>('.save')!.onclick = () => { void command('stop-capture'); };
    more.onclick = () => openMenu(root, more, t('overlay:more'), (menu, close) => {
      menu.innerHTML = `<button class="cancel" role="menuitem" tabindex="-1"><span class="label">${t('overlay:cancelRecording')}</span></button>`;
      menu.querySelector<HTMLButtonElement>('.cancel')!.onclick = () => { close(); confirmDiscard(); };
    });
    // Only the active device is shown. Device changes apply to the next session.
    mic.onclick = () => openMenu(root, mic, t('overlay:microphoneMenu'), (menu, close) => {
      const item = document.createElement('button');
      item.className = 'current';
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('aria-checked', 'true');
      item.tabIndex = -1;
      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = micText(currentUI);
      item.append(icon(currentUI?.micActive === false ? MicOff : Mic, 16), label, icon(Check, 16));
      item.onclick = () => { close(); mic.focus(); };
      const hint = document.createElement('p');
      hint.className = 'hint';
      hint.id = 'sauri-mic-hint';
      hint.textContent = t('overlay:microphoneHint');
      menu.setAttribute('aria-describedby', hint.id);
      menu.append(item, hint);
    });
    removeDrag = enableDrag(bar, bar.querySelector('.handle')!);
  }
  const root = shadow;
  const update = () => {
    if (!currentUI) return;
    const elapsed = currentUI.elapsedMs + (!currentUI.paused && currentUI.segmentStartedAt ? Math.max(0, Date.now() - currentUI.segmentStartedAt) : 0);
    const seconds = Math.floor(elapsed / 1000);
    root.querySelector('.time')!.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  };
  root.querySelector('.bar')!.classList.toggle('paused', state.paused);
  root.querySelector('.status')!.textContent = state.paused ? t('overlay:paused') : '';
  const pause = root.querySelector<HTMLButtonElement>('.pause')!;
  pause.replaceChildren(icon(state.paused ? Play : Pause));
  pause.setAttribute('aria-label', state.paused ? t('overlay:resume') : t('overlay:pause'));
  pause.title = state.paused ? t('overlay:resume') : t('overlay:pause');
  const mic = root.querySelector<HTMLButtonElement>('.mic')!;
  mic.replaceChildren(icon(state.micActive === false ? MicOff : Mic));
  mic.title = micText(state);
  clearInterval(timer);
  update();
  timer = setInterval(update, 250);
}

function micText(state: RecordingUI | undefined): string {
  return state?.micLabel || (state?.micActive ? t('overlay:defaultMicrophone') : t('overlay:noMicrophone'));
}
