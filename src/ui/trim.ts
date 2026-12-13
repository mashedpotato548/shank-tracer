/** Before the analysis: keeping only the part of the clip that holds the swing and the flight. */
import type { ClipRange } from '../core/analyze';
import { $, fr, html, type View } from './dom';
import { adopt, release } from './media';

export interface TrimActions {
  /** `null` when the whole clip is kept. */
  onDone: (range: ClipRange | null) => void;
  onBack: () => void;
}

const PLAY = '<svg viewBox="0 0 20 20"><path d="M5 2.5v15l13-7.5z"/></svg>';
const PAUSE = '<svg viewBox="0 0 20 20"><path d="M4 2.5h4v15H4zM12 2.5h4v15h-4z"/></svg>';
/** Shortest part that can be kept (s). */
const MIN = 1.5;

const stamp = (s: number): string => `${Math.floor(s / 60)}:${fr(s % 60, 1).padStart(4, '0')}`;

export function trimView(clip: Blob, actions: TrimActions): View {
  const el = html(`
    <main class="view trim">
      <div class="stage"><video playsinline preload="auto"></video><div class="tap"></div></div>
      <header class="topbar">
        <button class="topbar__back">Retour</button>
        <span class="topbar__title">Raccourcir</span>
      </header>
      <section class="sheet">
        <div class="stats">
          <div class="stat"><b data-len>–</b><span class="label">Durée gardée</span></div>
          <div class="stat"><b data-from>–</b><span class="label" data-to>Début · fin</span></div>
        </div>
        <p class="caption">Gardez le swing et le vol de la balle : faites glisser les deux fanions.</p>
        <div class="transport">
          <button data-act="play" aria-label="Lecture">${PLAY}</button>
          <div class="cut">
            <i class="cut__keep"></i>
            <i class="cut__head"></i>
            <i class="cut__flag cut__flag--start"></i>
            <i class="cut__flag cut__flag--end"></i>
          </div>
          <button data-act="all" aria-label="Tout garder">Tout</button>
        </div>
        <button class="cta" data-act="go"><span>Analyser</span><i>→</i></button>
      </section>
    </main>`);
  const video = adopt($<HTMLVideoElement>(el, 'video'));
  const cut = $(el, '.cut');
  const keep = $<HTMLElement>(el, '.cut__keep');
  const head = $<HTMLElement>(el, '.cut__head');
  const flagA = $<HTMLElement>(el, '.cut__flag--start');
  const flagB = $<HTMLElement>(el, '.cut__flag--end');
  const playBtn = $(el, '[data-act="play"]');
  const url = URL.createObjectURL(clip);
  video.src = url;
  // An iPhone paints nothing for a video that has never played: start it without sound and stop
  // it at once, unless the player has pressed play in the meantime.
  let asked = false;
  video.muted = true;
  video
    .play()
    .then(() => {
      if (asked) return;
      video.pause();
      video.muted = false;
    })
    .catch(() => {
      if (!asked) video.muted = false;
    });

  let total = 0;
  let start = 0;
  let end = 0;
  let raf = 0;
  let closed = false;

  const paint = () => {
    if (!total) return;
    const a = start / total;
    const b = end / total;
    keep.style.left = `${a * 100}%`;
    keep.style.width = `${(b - a) * 100}%`;
    flagA.style.left = `${a * 100}%`;
    flagB.style.left = `${b * 100}%`;
    $(el, '[data-len]').innerHTML = `${fr(end - start, 1)}<small>s</small>`;
    $(el, '[data-from]').innerHTML = `${stamp(start)}<small>→ ${stamp(end)}</small>`;
    $(el, '[data-to]').textContent = `sur ${fr(total, 1)} s`;
  };

  // Shows the frame at an instant; requests pile up faster than a phone seeks, so only the
  // latest one is kept while a seek is under way.
  let wanted: number | null = null;
  const show = (t: number) => {
    wanted = t;
    if (!video.seeking) {
      video.currentTime = t;
      wanted = null;
    }
  };
  video.addEventListener('seeked', () => {
    if (wanted !== null) {
      const t = wanted;
      wanted = null;
      video.currentTime = t;
    }
  });

  const ready = () => {
    if (total || !Number.isFinite(video.duration) || video.duration <= 0) return;
    total = video.duration;
    end = total;
    paint();
    // A first frame to look at: iOS shows none until the video has been asked for one.
    show(0.01);
  };
  video.addEventListener('loadedmetadata', ready);
  video.addEventListener('durationchange', ready);
  video.addEventListener('error', () => {
    if (total) return;
    // This player cannot show the clip: the analysis has its own decoder and may still read it.
    $(el, '.caption').textContent = 'Aperçu indisponible pour ce fichier : l’analyse portera sur toute la vidéo.';
    cut.classList.add('is-off');
  });

  const frame = () => {
    raf = requestAnimationFrame(frame);
    if (!total) return;
    const playing = !video.paused && !video.ended;
    if (playing && video.currentTime >= end) {
      video.pause();
      show(start);
    }
    head.style.left = `${(Math.min(end, Math.max(start, video.currentTime)) / total) * 100}%`;
    head.hidden = !playing;
    if (playBtn.dataset.state !== String(playing)) {
      playBtn.dataset.state = String(playing);
      playBtn.innerHTML = playing ? PAUSE : PLAY;
    }
  };
  raf = requestAnimationFrame(frame);

  const toggle = () => {
    if (!total) return;
    if (!video.paused && !video.ended) {
      video.pause();
      return;
    }
    if (video.currentTime < start - 0.05 || video.currentTime >= end - 0.1) video.currentTime = start;
    asked = true;
    video.muted = false;
    void video.play().catch(() => {});
  };
  playBtn.addEventListener('click', toggle);
  $(el, '.tap').addEventListener('click', toggle);
  $(el, '[data-act="all"]').addEventListener('click', () => {
    if (!total) return;
    video.pause();
    start = 0;
    end = total;
    paint();
    show(0.01);
  });

  // The flag nearest to the finger is the one that moves, and the picture follows it.
  let moving: 'start' | 'end' | null = null;
  const at = (e: PointerEvent) => {
    const r = cut.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * total;
  };
  const drag = (e: PointerEvent) => {
    if (!moving) return;
    const t = at(e);
    const least = Math.min(MIN, total);
    if (moving === 'start') start = Math.max(0, Math.min(t, end - least));
    else end = Math.min(total, Math.max(t, start + least));
    paint();
    show(moving === 'start' ? start : Math.max(0, end - 0.05));
  };
  cut.addEventListener('pointerdown', (e) => {
    if (!total) return;
    video.pause();
    const t = at(e);
    moving = Math.abs(t - start) <= Math.abs(t - end) ? 'start' : 'end';
    cut.setPointerCapture(e.pointerId);
    (moving === 'start' ? flagA : flagB).classList.add('is-held');
    drag(e);
  });
  cut.addEventListener('pointermove', drag);
  const drop = () => {
    moving = null;
    flagA.classList.remove('is-held');
    flagB.classList.remove('is-held');
  };
  cut.addEventListener('pointerup', drop);
  cut.addEventListener('pointercancel', drop);

  const close = () => {
    if (closed) return;
    closed = true;
    cancelAnimationFrame(raf);
    release(video);
    URL.revokeObjectURL(url);
  };
  $(el, '[data-act="go"]').addEventListener('click', () => {
    const whole = !total || (start <= 0.05 && end >= total - 0.05);
    const range = whole ? null : { start, end };
    close();
    actions.onDone(range);
  });
  $(el, '.topbar__back').addEventListener('click', () => {
    close();
    actions.onBack();
  });
  return { el, destroy: close };
}
