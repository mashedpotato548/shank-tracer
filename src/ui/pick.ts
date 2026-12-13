import { hush } from './media';

/**
 * Asks the phone for a video. Each request uses a fresh input that really is in the page (not
 * `display: none`), listens to both events a browser may send, and looks again when the picker
 * closes: iOS does not always announce the file it hands over.
 */
export function pickVideo(onFile: (file: File) => void, onEmpty?: () => void): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'video/*';
  input.setAttribute('aria-hidden', 'true');
  input.tabIndex = -1;
  Object.assign(input.style, { position: 'fixed', left: '0', top: '0', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none' });
  document.body.append(input);
  let settled = false;
  const timers: number[] = [];
  const done = () => {
    settled = true;
    timers.forEach((t) => clearTimeout(t));
    window.removeEventListener('focus', later);
    document.removeEventListener('visibilitychange', later);
    input.remove();
  };
  const take = () => {
    if (settled) return;
    const file = input.files?.[0];
    if (!file) return;
    done();
    // A file with nothing in it is one the phone has not finished fetching or preparing.
    if (file.size === 0) onEmpty?.();
    else onFile(file);
  };
  // Back from the picker: the file may be there although no event said so.
  function later(): void {
    if (settled) return;
    for (const ms of [300, 1200, 3000]) timers.push(window.setTimeout(take, ms));
    // Nothing chosen: the input has no further use.
    timers.push(window.setTimeout(() => !settled && done(), 60_000));
  }
  input.addEventListener('change', take);
  input.addEventListener('input', take);
  window.addEventListener('focus', later);
  document.addEventListener('visibilitychange', later);
  // Nothing of ours plays while the phone's picker is open.
  hush();
  input.click();
}
