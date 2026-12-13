/**
 * Every video element the app creates goes through here, so that none can ever be heard when it
 * should not: a clip left behind by a previous screen, or one the phone decides to resume on its
 * own when the photo picker or another app hands the sound back.
 */
const live = new Set<HTMLVideoElement>();

export function adopt(video: HTMLVideoElement): HTMLVideoElement {
  live.add(video);
  return video;
}

/** Stops a video for good and gives its decoder back. */
export function release(video: HTMLVideoElement): void {
  live.delete(video);
  try {
    video.muted = true;
    video.pause();
    video.removeAttribute('src');
    video.srcObject = null;
    video.load();
  } catch {
    /* already gone */
  }
  video.remove();
}

/** Pauses whatever is playing: before the picker opens, when the app leaves the foreground. */
export function hush(): void {
  for (const v of live) if (!v.paused) v.pause();
  // A video that is not ours to know about (left by an earlier version of a screen) is silenced too.
  document.querySelectorAll('video').forEach((v) => !v.paused && !v.srcObject && v.pause());
}

let installed = false;

export function guardMedia(): void {
  if (installed) return;
  installed = true;
  document.addEventListener('visibilitychange', () => document.visibilityState !== 'visible' && hush());
  window.addEventListener('pagehide', hush);
  // The phone's own "play" command (lock screen, end of an interruption) must not start anything.
  try {
    navigator.mediaSession?.setActionHandler('play', () => {});
    navigator.mediaSession?.setActionHandler('pause', hush);
  } catch {
    /* not supported */
  }
}
