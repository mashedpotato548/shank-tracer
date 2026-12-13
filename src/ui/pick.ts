/**
 * Asks the phone for a video. Each request uses a fresh input that really is in the page (not
 * `display: none`), listens to every event a browser may send, and keeps looking for the file
 * for as long as it takes: an iPhone may spend a minute or more preparing a clip before it
 * hands it over, and does not always announce it.
 */
import { hush } from './media';

export interface PickOptions {
  /** The phone handed over a file with nothing in it. */
  onEmpty?: () => void;
  /** True once the picker has closed and the file is still on its way; false when the wait is over. */
  onWait?: (waiting: boolean) => void;
  /**
   * Ask for one clip only, which lets iOS convert it to a format every player reads. Slower: the
   * default asks for the clip as it is in the photo library, which iOS hands over without
   * re-encoding it first.
   */
  compatible?: boolean;
}

/** Forgets the request before this one, if it never got its file. */
let drop: (() => void) | null = null;

export function pickVideo(onFile: (file: File) => void, options: PickOptions = {}): void {
  drop?.();
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'video/*';
  // With several clips allowed, iOS gives the originals instead of converting them one by one;
  // only the first is used.
  if (!options.compatible) input.multiple = true;
  input.setAttribute('aria-hidden', 'true');
  input.tabIndex = -1;
  Object.assign(input.style, { position: 'fixed', left: '0', top: '0', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none' });
  document.body.append(input);
  let settled = false;
  let waiting = false;
  let waitTimer = 0;
  const wait = (on: boolean) => {
    if (waiting === on) return;
    waiting = on;
    options.onWait?.(on);
  };
  const done = () => {
    if (settled) return;
    settled = true;
    clearInterval(poll);
    clearTimeout(waitTimer);
    window.removeEventListener('focus', back);
    document.removeEventListener('visibilitychange', back);
    input.remove();
    if (drop === done) drop = null;
    wait(false);
  };
  const take = () => {
    if (settled) return;
    const file = input.files?.[0];
    if (!file) return;
    done();
    // A file with nothing in it is one the phone has not finished fetching or preparing.
    if (file.size === 0) options.onEmpty?.();
    else onFile(file);
  };
  // Back from the picker without a file yet: it is being prepared, say so.
  function back(): void {
    if (settled || document.visibilityState !== 'visible') return;
    clearTimeout(waitTimer);
    waitTimer = window.setTimeout(() => !settled && !input.files?.length && wait(true), 700);
  }
  // The file may be there although no event said so: look for it until it comes.
  const poll = window.setInterval(take, 600);
  input.addEventListener('change', take);
  input.addEventListener('input', take);
  input.addEventListener('cancel', done);
  window.addEventListener('focus', back);
  document.addEventListener('visibilitychange', back);
  drop = done;
  // Nothing of ours may be heard while the phone shows its own picker.
  hush();
  input.click();
}
