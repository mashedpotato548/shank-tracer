import '@fontsource-variable/archivo/wdth.css';
import './styles.css';
import { captureView } from './ui/capture';
import type { View } from './ui/dom';
import { listEdits, loadEdit } from './store/library';
import { homeView } from './ui/home';
import { libraryView } from './ui/library';
import { sessionView } from './ui/session';

const root = document.getElementById('app') as HTMLElement;
let current: View | null = null;

function show(view: View): void {
  current?.destroy?.();
  root.replaceChildren(view.el);
  current = view;
}

function home(): void {
  show(homeView({ onFile: (file) => session(file), onCapture: () => show(captureView({ onDone: (clip) => session(clip), onBack: home })), onLibrary: library }));
}

function library(): void {
  show(libraryView({ onOpen: (id) => void openEdit(id), onBack: home }));
}

/** Reopens a saved edit, with its neighbours one tap away. */
async function openEdit(id: string): Promise<void> {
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

function session(clip: Blob): void {
  show(sessionView(clip, { onBack: home }));
}

home();

// Lets automated checks hand a clip to the app the way the file picker would.
(window as unknown as { __openClip?: (b: Blob) => void }).__openClip = session;

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => void navigator.serviceWorker.register('./sw.js').catch(() => {}));
}
