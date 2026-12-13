import '@fontsource-variable/archivo/wdth.css';
import './styles.css';
import { captureView } from './ui/capture';
import type { View } from './ui/dom';
import { homeView } from './ui/home';
import { sessionView } from './ui/session';

const root = document.getElementById('app') as HTMLElement;
let current: View | null = null;

function show(view: View): void {
  current?.destroy?.();
  root.replaceChildren(view.el);
  current = view;
}

function home(): void {
  show(homeView({ onFile: (file) => session(file), onCapture: () => show(captureView({ onDone: (clip) => session(clip), onBack: home })) }));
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
