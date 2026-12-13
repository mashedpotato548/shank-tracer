import '@fontsource-variable/archivo/wdth.css';
import './styles.css';
import { captureView } from './ui/capture';
import type { View } from './ui/dom';
import { listEdits, loadEdit } from './store/library';
import { homeView } from './ui/home';
import { libraryView } from './ui/library';
import { guardMedia } from './ui/media';
import type { ClipRange } from './core/analyze';
import { sessionView } from './ui/session';
import { pickVideo } from './ui/pick';
import { trimView } from './ui/trim';

const root = document.getElementById('app') as HTMLElement;
let current: View | null = null;

function show(view: View): void {
  current?.destroy?.();
  root.replaceChildren(view.el);
  current = view;
}

// A phone keeps a web app open for days: without this, a new version would only show after the
// app had been fully closed. When a newer build is online, the app reloads itself onto it, but
// only from the home screen, never in the middle of an edit.
let atHome = false;
let newer: string | null = null;

function refresh(): void {
  if (!newer || !atHome) return;
  const key = `reload:${newer}`;
  const tries = Number(sessionStorage.getItem(key) ?? 0);
  if (tries >= 3) return;
  sessionStorage.setItem(key, String(tries + 1));
  // A new address is one no cache has an answer for: the page comes from the network.
  location.replace(`./?v=${encodeURIComponent(newer)}`);
}

async function checkUpdate(): Promise<void> {
  if (!import.meta.env.PROD || newer) return;
  try {
    const res = await fetch(`./version.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return;
    const online = ((await res.json()) as { build?: string }).build;
    if (!online || online === __BUILD__) return;
    newer = online;
    await navigator.serviceWorker
      ?.getRegistration()
      .then((r) => r?.update())
      .catch(() => {});
    // Not at once: coming back from the photo picker also brings the app to the foreground, and
    // the video just chosen must not be lost to a reload.
    window.setTimeout(refresh, 4000);
  } catch {
    /* offline: the copy at hand is the one to use */
  }
}

function home(): void {
  atHome = true;
  refresh();
  show(homeView({ onFile: (file) => trim(file), onCapture: () => {
        atHome = false;
        show(captureView({ onDone: (clip) => session(clip), onImport: (clip) => trim(clip), onBack: home }));
      }, onLibrary: library }));
}

function library(): void {
  atHome = false;
  show(libraryView({ onOpen: (id) => void openEdit(id), onBack: home }));
}

/** Reopens a saved edit, with its neighbours one tap away. */
async function openEdit(id: string): Promise<void> {
  atHome = false;
  try {
    const [edits, edit] = await Promise.all([listEdits(), loadEdit(id)]);
    const index = edits.findIndex((e) => e.id === id);
    if (!edit || index < 0) return library();
    const step = (d: number) => () => void openEdit(edits[(index + d + edits.length) % edits.length].id);
    show(sessionView(edit.clip, { onBack: library, nav: { index, count: edits.length, onPrev: step(-1), onNext: step(1) } }, { id, data: edit.data }));
  } catch {
    library();
  }
}

/** A clip just chosen: the player may keep only part of it, then starts the analysis. */
function trim(clip: Blob): void {
  atHome = false;
  show(trimView(clip, { onDone: (range) => session(clip, range), onBack: home }));
}

function session(clip: Blob, range: ClipRange | null = null): void {
  atHome = false;
  show(sessionView(clip, { onBack: home, onTrim: () => trim(clip), onCompatible: () => pickVideo((file) => trim(file), { compatible: true }) }, undefined, range));
}

home();

// Lets automated checks hand a clip to the app the way the file picker would.
(window as unknown as { __openClip?: (b: Blob) => void }).__openClip = (b) => session(b);

guardMedia();
void checkUpdate();
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && void checkUpdate());
window.addEventListener('pageshow', () => void checkUpdate());

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => void navigator.serviceWorker.register('./sw.js').catch(() => {}));
}
