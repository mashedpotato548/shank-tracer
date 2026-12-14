/** Before the analysis: keeping only the part of the clip that holds the swing and the flight. */
import type { ClipRange } from '../core/analyze';
import { $, fr, html, type View } from './dom';
import { VideoFileSource } from '../video/source';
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
      <div class="stage"><video playsinline preload="auto"></video><canvas class="trim__frame" hidden></canvas><div class="tap"></div></div>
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
  const caption = $(el, '.caption');
  const tip = caption.textContent ?? '';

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

  // The picture is decoded by the app itself and drawn over the phone's player, which is then
  // only there for the sound: what is seen does not depend on what that player agrees to show.
  const screen = $<HTMLCanvasElement>(el, '.trim__frame');
  const sctx = screen.getContext('2d') as CanvasRenderingContext2D;
  let src: VideoFileSource | null = null;
  /** Instant of the picture on screen. */
  let shownAt = 0;
  const put = (canvas: HTMLCanvasElement, t: number) => {
    if (screen.width !== canvas.width || screen.height !== canvas.height) {
      screen.width = canvas.width;
      screen.height = canvas.height;
    }
    sctx.drawImage(canvas, 0, 0);
    screen.hidden = false;
    shownAt = t;
  };

  // Shows the frame at an instant; requests pile up faster than a phone answers, so only the
  // latest one is kept while one is under way.
  let wanted: number | null = null;
  let busy = false;
  const show = (t: number) => {
    shownAt = t;
    if (!src) {
      wanted = t;
      if (!video.seeking) {
        video.currentTime = t;
        wanted = null;
      }
      return;
    }
    wanted = t;
    if (busy) return;
    busy = true;
    void (async () => {
      while (wanted !== null && src && !closed) {
        const t1 = wanted;
        wanted = null;
        try {
          const s = await src.still(t1, 960);
          if (s && !closed && !playing) put(s.canvas, t1);
        } catch {
          /* the player underneath remains */
        }
      }
      busy = false;
    })();
  };
  video.addEventListener('seeked', () => {
    if (src || wanted === null) return;
    const t = wanted;
    wanted = null;
    video.currentTime = t;
  });

  const ready = (duration: number) => {
    if (total || !Number.isFinite(duration) || duration <= 0) return;
    total = duration;
    end = total;
    paint();
    show(0.01);
  };
  video.addEventListener('loadedmetadata', () => ready(video.duration));
  video.addEventListener('durationchange', () => ready(video.duration));
  let broken = false;
  video.addEventListener('error', () => {
    broken = true;
    if (total || src) return;
    // Neither player can show the clip yet: the analysis has its own decoder and may still read it.
    caption.textContent = 'Aperçu indisponible pour ce fichier : l’analyse portera sur toute la vidéo.';
    cut.classList.add('is-off');
  });
  void VideoFileSource.open(clip)
    .then((opened) => {
      if (closed) {
        opened.dispose();
        return;
      }
      src = opened;
      cut.classList.remove('is-off');
      if (caption.textContent !== tip) caption.textContent = tip;
      if (!total) ready(opened.duration);
      else show(shownAt || 0.01);
    })
    .catch(() => {
      /* the phone's player alone, then */
    });

  // Playing the part that is kept. After the end flag has moved, it is the end that is played:
  // the last two seconds, so that one sees where the clip will stop.
  let playing = false;
  let run = 0;
  let from = 0;
  let headAt = 0;
  const say = (text: string) => {
    caption.textContent = text;
    window.setTimeout(() => !closed && caption.textContent === text && (caption.textContent = tip), 5000);
  };
  const stop = () => {
    if (!playing) return;
    playing = false;
    run++;
    video.pause();
  };
  const play = () => {
    if (!total) return;
    const id = ++run;
    playing = true;
    const t0 = from >= start - 0.01 && from < end - 0.3 ? from : start;
    headAt = t0;
    const tick = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
    const finish = () => {
      if (id !== run) return;
      playing = false;
      video.pause();
      from = start;
      show(Math.max(start, end - 0.03));
    };
    // Sound comes from the phone's player, which only starts on a tap: it is started here, held
    // back until the first picture is on screen, then let go. Should it refuse, the picture plays
    // on without sound.
    let sound = false;
    let rolling = false;
    if (!broken) {
      try {
        video.muted = false;
        video.currentTime = t0;
        asked = true;
        video
          .play()
          .then(() => {
            if (id !== run) return;
            sound = true;
            if (src && !rolling) video.pause();
          })
          .catch((err: { name?: string } | null) => {
            if (id !== run || src) return;
            playing = false;
            say(`Lecture refusée par l’iPhone (${err?.name ?? 'erreur'}). Touchez de nouveau le bouton.`);
          });
      } catch {
        /* no sound */
      }
    }
    if (!src) {
      // No decoder of our own: the phone's player shows the picture too.
      screen.hidden = true;
      rolling = true;
      void (async () => {
        const began = performance.now();
        while (id === run && !closed && playing) {
          await tick();
          headAt = video.currentTime;
          if (video.currentTime >= end || video.ended) break;
          if (video.currentTime < t0 + 0.05 && performance.now() - began > 4000) {
            say('La lecture ne démarre pas sur cet iPhone. L’analyse reste possible.');
            break;
          }
        }
        finish();
      })();
      return;
    }
    const mine = src;
    void (async () => {
      let wall = 0;
      let painted = 0;
      // The sound track's own clock once it flows; a stopwatch started on the first picture otherwise.
      const clock = () => (sound && !video.paused && video.currentTime > t0 + 0.03 ? video.currentTime : t0 + (performance.now() - wall) / 1000);
      try {
        for await (const shot of mine.shots(t0, end, 960)) {
          if (id !== run || closed) return;
          if (!rolling) {
            rolling = true;
            wall = performance.now();
            put(shot.canvas, shot.t);
            painted = wall;
            headAt = shot.t;
            if (sound && video.paused) {
              if (Math.abs(video.currentTime - t0) > 0.3) video.currentTime = t0;
              video.play().catch(() => (sound = false));
            }
            continue;
          }
          while (id === run && !closed && clock() < shot.t - 0.004) await tick();
          if (id !== run || closed) return;
          // Late pictures are passed over rather than shown one after the other in slow motion,
          // but never so many that the screen would freeze.
          const now = performance.now();
          if (clock() - shot.t < 0.12 || now - painted > 160) {
            put(shot.canvas, shot.t);
            painted = now;
          }
          headAt = Math.max(shot.t, Math.min(end, clock()));
        }
      } catch {
        if (id === run) say('Lecture interrompue : cette vidéo ne se laisse pas décoder en continu.');
      }
      finish();
    })();
  };

  // Lets automated checks see what the preview is doing.
  (window as unknown as { __trim?: unknown }).__trim = () => ({ playing, head: headAt, shown: shownAt, start, end, decoder: !!src, canvas: !screen.hidden });

  const frame = () => {
    raf = requestAnimationFrame(frame);
    if (!total) return;
    head.style.left = `${(Math.min(end, Math.max(start, headAt)) / total) * 100}%`;
    head.hidden = !playing;
    if (playBtn.dataset.state !== String(playing)) {
      playBtn.dataset.state = String(playing);
      playBtn.innerHTML = playing ? PAUSE : PLAY;
    }
  };
  raf = requestAnimationFrame(frame);

  const toggle = () => {
    if (!total) return;
    if (playing) {
      from = headAt;
      stop();
    } else play();
  };
  playBtn.addEventListener('click', toggle);
  $(el, '.tap').addEventListener('click', toggle);
  $(el, '[data-act="all"]').addEventListener('click', () => {
    if (!total) return;
    stop();
    start = 0;
    end = total;
    from = 0;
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
    // What "play" will show next: the beginning, or how the clip ends.
    from = moving === 'start' ? start : Math.max(start, end - 2);
  };
  cut.addEventListener('pointerdown', (e) => {
    if (!total) return;
    stop();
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
    run++;
    playing = false;
    src?.dispose();
    src = null;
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
