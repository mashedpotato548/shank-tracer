/** One clip, from analysis to the finished tracer: progress, player, adjustments, export. */
import { AnalysisError, analyze, refit, windowed, type Analysis, type ClipRange, type Stage } from '../core/analyze';
import { buildPath, HANDLES, type Adjust, type TracePath } from '../core/tracer';
import type { Club } from '../core/track';
import { DEFAULT_STYLE, TRACER_COLORS, drawHandles, drawTracer, projector, type TracerStyle } from '../render/tracer';
import { createEdit, updateEdit, type EditData } from '../store/library';
import { exportVideo } from '../video/export';
import { VideoFileSource } from '../video/source';
import { $, fr, html, type View } from './dom';
import { ballSvg } from './opart';

export interface SessionActions {
  onBack: () => void;
  /** Opens the clip in the trimming screen, to analyse a shorter part of it. */
  onTrim?: () => void;
  /** Present when the edit is one of several saved ones: where it stands, and how to reach its neighbours. */
  nav?: { index: number; count: number; onPrev: () => void; onNext: () => void };
}

/** An edit reopened from the library: nothing is analysed again. */
export interface SavedEdit {
  id: string;
  data: EditData;
}

const STAGES: Record<Stage, { n: string; title: string; note: string }> = {
  swing: { n: '01', title: 'Lecture du swing', note: "Recherche de l'instant de l'impact, au son et à l'image." },
  ball: { n: '02', title: 'Recherche de la balle', note: 'Repérage de la balle au sol avant la frappe.' },
  flight: { n: '03', title: 'Suivi du vol', note: 'La balle est suivie image par image aussi longtemps qu’elle reste visible.' },
  model: { n: '04', title: 'Modélisation', note: 'Vitesse, angle et effet sont déduits du vol observé pour prolonger la trajectoire.' },
};

const PLAY = '<svg viewBox="0 0 20 20"><path d="M5 2.5v15l13-7.5z"/></svg>';
const PAUSE = '<svg viewBox="0 0 20 20"><path d="M4 2.5h4v15H4zM12 2.5h4v15h-4z"/></svg>';

/** A fresh, untouched set of corrections. */
const noAdjust = (): Adjust => ({ time: 1, nudge: Array.from({ length: HANDLES }, () => ({ x: 0, y: 0 })) });

type RVFC = (cb: (now: number, meta: { mediaTime: number }) => void) => number;

export function sessionView(clip: Blob, actions: SessionActions, saved?: SavedEdit, kept?: ClipRange | null): View {
  const el = html(`
    <main class="view">
      <div class="stage"><video playsinline preload="auto"></video><canvas></canvas><div class="tap"></div></div>
      <header class="topbar">
        <button class="topbar__back">Retour</button>
        <span class="topbar__right">
          <span class="topbar__title" data-status>Shank Tracer</span>
        </span>
      </header>
      <section class="scan">
        <div class="scan__disc" aria-hidden="true"><i>${ballSvg()}</i></div>
        <div class="scan__step"><span class="label" data-step>01 / 04</span><span class="pct"><b data-pct>0</b>%</span></div>
        <h2 class="scan__title" data-title>Ouverture</h2>
        <div class="hair"><i data-bar></i></div>
        <p class="scan__note" data-note>Préparation de la vidéo.</p>
        <button class="cta is-quiet" data-retry hidden><span>Relancer l’analyse</span></button>
      </section>
    </main>`);
  const stage = $(el, '.stage');
  const video = $<HTMLVideoElement>(el, 'video');
  const canvas = $<HTMLCanvasElement>(el, 'canvas');
  const tap = $(el, '.tap');
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  const url = URL.createObjectURL(clip);
  video.src = url;

  let src: VideoFileSource | null = null;
  let analysis: Analysis | null = null;
  let path: TracePath | null = null;
  let adjust = noAdjust();
  let club: Club = 'auto';
  const style: TracerStyle = { ...DEFAULT_STYLE };
  const status = $(el, '[data-status]');
  let abort = new AbortController();
  let disposed = false;
  let frameTime = 0;
  let horizonGuide: number | null = null;
  // Correcting by hand: the handles of the line are shown, and which one is under the finger.
  let editing = false;
  let grabbed = -1;
  // Where the video sits inside the stage (CSS pixels).
  const box = { x: 0, y: 0, w: 1, h: 1 };
  let sheet: HTMLElement | null = null;
  let bigPlay: HTMLElement | null = null;
  let overlay: HTMLElement | null = null;
  // The part of the clip in use: all of it, unless it was shortened before the analysis.
  const range: ClipRange | null = saved ? (saved.data.range ?? null) : (kept ?? null);
  const whole = () => (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : (src?.duration ?? 1));
  const lo = () => (range ? Math.min(range.start, whole()) : 0);
  const hi = () => (range ? Math.min(range.end, whole()) : whole());
  /** Position of an instant along the part in use, 0..1. */
  const along = (t: number) => Math.min(1, Math.max(0, (t - lo()) / Math.max(0.05, hi() - lo())));

  const layout = () => {
    const cw = stage.clientWidth;
    const ch = stage.clientHeight;
    const vw = src?.width || video.videoWidth || 9;
    const vh = src?.height || video.videoHeight || 16;
    const k = Math.min(cw / vw, ch / vh);
    box.w = vw * k;
    box.h = vh * k;
    box.x = (cw - box.w) / 2;
    // Centred when there is room; otherwise pushed up so the controls cover as little of the ball as possible.
    const free = ch - box.h;
    box.y = Math.max(0, Math.min(free / 2, free - 232));
    Object.assign(video.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` });
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
    draw();
  };

  const draw = () => {
    const dpr = canvas.width / Math.max(1, stage.clientWidth);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, stage.clientWidth, stage.clientHeight);
    if (!analysis || !path) return;
    drawTracer(ctx, path, analysis.shake, analysis.width, analysis.height, frameTime, box.x, box.y, box.w, box.h, style);
    if (editing && video.paused) drawHandles(ctx, handles(), grabbed, style.color);
    if (horizonGuide !== null) {
      const y = box.y + (horizonGuide / analysis.height) * box.h;
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 2;
      ctx.setLineDash([8, 8]);
      ctx.beginPath();
      ctx.moveTo(box.x, y);
      ctx.lineTo(box.x + box.w, y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  };

  /**
   * Where the handles of the line sit on screen for the frame shown. A handle exists only once the
   * line has reached it: nothing can be grabbed in a part of the flight the video does not show.
   */
  const handles = (): ({ x: number; y: number } | null)[] => {
    const a = analysis;
    const p = path;
    if (!a || !p) return [];
    const at = projector(a.shake, a.width, a.height, frameTime, box.x, box.y, box.w, box.h);
    return p.knots.map((i) => {
      if (p.t0 + i * p.step > frameTime + 1e-3 || Number.isNaN(p.xs[i])) return null;
      return at(p.xs[i] * a.width, p.ys[i] * a.height, p.rows[i]);
    });
  };

  // Lets automated checks find the handles the way a finger would.
  (window as unknown as { __handles?: unknown }).__handles = () => (editing ? handles() : null);

  // The overlay is redrawn for each video frame actually presented, at that frame's own timestamp:
  // the tip of the tracer sits on the ball, and moves at the ball's speed.
  const rvfc = (video as unknown as { requestVideoFrameCallback?: RVFC }).requestVideoFrameCallback?.bind(video);
  let raf = 0;
  const onFrame = (_now: number, meta: { mediaTime: number }) => {
    if (disposed) return;
    frameTime = meta.mediaTime;
    draw();
    syncTransport();
    rvfc?.(onFrame);
  };
  const loop = () => {
    if (disposed) return;
    if (!rvfc) {
      frameTime = video.currentTime;
      draw();
    }
    if (range && !video.paused && video.currentTime >= hi()) {
      // The end of the part that was kept is the end of the clip.
      video.pause();
      frameTime = Math.min(video.currentTime, hi());
      draw();
    }
    syncTransport();
    raf = requestAnimationFrame(loop);
  };
  if (rvfc) rvfc(onFrame);
  raf = requestAnimationFrame(loop);
  const onSeeked = () => {
    frameTime = video.currentTime;
    draw();
  };
  video.addEventListener('seeked', onSeeked);

  let syncTransport = () => {};

  const ro = new ResizeObserver(layout);
  ro.observe(stage);
  video.addEventListener('loadedmetadata', layout);

  const closeOverlay = () => {
    overlay?.remove();
    overlay = null;
  };

  const veil = (label: string, title: string, text: string, buttons: { text: string; quiet?: boolean; act: () => void }[]) => {
    closeOverlay();
    overlay = html(`<section class="veil"><span class="label">${label}</span><h2>${title}</h2><p>${text}</p></section>`);
    for (const b of buttons) {
      const btn = html<HTMLButtonElement>(`<button class="cta${b.quiet ? ' is-quiet' : ''}"><span>${b.text}</span>${b.quiet ? '' : '<i>→</i>'}</button>`);
      btn.addEventListener('click', b.act);
      overlay.append(btn);
    }
    el.append(overlay);
    return overlay;
  };

  // ───────── Saving ─────────

  // Every edit is kept on the device as soon as it exists, and again after each change.
  let editId: string | null = saved?.id ?? null;
  let saveTimer = 0;
  let saving: Promise<void> = Promise.resolve();
  let still: { key: number; canvas: HTMLCanvasElement; t: number } | null = null;
  const setStatus = (text: string) => (status.textContent = actions.nav && text === 'Enregistré' ? `${actions.nav.index + 1} / ${actions.nav.count}` : text);

  /** A still of the end of the flight with the line on it, for the gallery. */
  const poster = async (): Promise<Blob | null> => {
    const a = analysis;
    const p = path;
    if (!src || !a || !p) return null;
    try {
      const key = Math.max(p.t0, Math.min(p.tEnd + 0.05, hi() - 0.1));
      if (!still || Math.abs(still.key - key) > 0.04) {
        const s = await src.still(key, 720);
        if (!s) return null;
        still = { key, ...s };
      }
      const c = Object.assign(document.createElement('canvas'), { width: still.canvas.width, height: still.canvas.height });
      const g = c.getContext('2d') as CanvasRenderingContext2D;
      g.drawImage(still.canvas, 0, 0);
      drawTracer(g, p, a.shake, a.width, a.height, still.t, 0, 0, c.width, c.height, style);
      return await new Promise<Blob | null>((res) => c.toBlob(res, 'image/jpeg', 0.82));
    } catch {
      return null;
    }
  };

  const saveNow = () => {
    clearTimeout(saveTimer);
    saveTimer = 0;
    const a = analysis;
    const p = path;
    if (!a || !p) return;
    const data: EditData = { analysis: a, adjust: { time: adjust.time, nudge: adjust.nudge.map((d) => ({ ...d })) }, style: { ...style }, club, range };
    const stats = { apex: p.stats.apex, flightTime: p.stats.flightTime };
    saving = saving
      .then(async () => {
        const thumb = await poster();
        if (editId) await updateEdit(editId, data, { ...stats, thumb });
        else editId = await createEdit(clip, data, { ...stats, thumb });
        if (!disposed) setStatus('Enregistré');
      })
      .catch((err) => {
        if (disposed) return;
        setStatus((err as { name?: string } | null)?.name === 'QuotaExceededError' ? 'Stockage plein' : 'Non enregistré');
      });
  };
  const queueSave = () => {
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(saveNow, 700);
  };

  // ───────── Analysis ─────────

  const scan = $(el, '.scan');
  // An analysis that gives no sign of life for a while can be started again by hand.
  const retry = $<HTMLButtonElement>(scan, '[data-retry]');
  let beat = performance.now();
  let lastManual: { x: number; y: number; t: number } | undefined;
  const watchdog = window.setInterval(() => {
    if (disposed || scan.hidden || !retry.hidden || performance.now() - beat < 25_000) return;
    $(scan, '[data-note]').textContent = 'L’analyse ne donne plus signe de vie. Vous pouvez la relancer.';
    retry.hidden = false;
  }, 2000);
  retry.addEventListener('click', () => {
    // A fresh decoder: the one in use may be the part that stalled.
    const used = src;
    src = null;
    abort.abort();
    used?.dispose();
    void run(lastManual);
  });
  const setStage = (stg: Stage, f: number) => {
    beat = performance.now();
    retry.hidden = true;
    const s = STAGES[stg];
    const order: Stage[] = ['swing', 'ball', 'flight', 'model'];
    const weights = [0.12, 0.2, 0.6, 0.08];
    const i = order.indexOf(stg);
    const done = weights.slice(0, i).reduce((a, b) => a + b, 0) + weights[i] * Math.min(1, Math.max(0, f));
    $(scan, '[data-step]').textContent = `${s.n} / 04`;
    $(scan, '[data-title]').textContent = s.title;
    $(scan, '[data-note]').textContent = s.note;
    $(scan, '[data-pct]').textContent = String(Math.round(done * 100));
    scan.style.setProperty('--p', done.toFixed(3));
    $<HTMLElement>(scan, '[data-bar]').style.width = `${done * 100}%`;
  };

  const run = async (manual?: { x: number; y: number; t: number }) => {
    abort.abort();
    abort = new AbortController();
    const signal = abort.signal;
    closeOverlay();
    sheet?.remove();
    bigPlay?.remove();
    sheet = null;
    scan.hidden = false;
    beat = performance.now();
    retry.hidden = true;
    lastManual = manual;
    video.pause();
    try {
      if (!src) {
        src = await VideoFileSource.open(clip);
        layout();
      }
      if (saved && !manual && !analysis) {
        // Reopened from the library: the analysis and the corrections come back as they were left.
        const d = saved.data;
        analysis = d.analysis;
        club = d.club;
        Object.assign(style, d.style);
        adjust = { ...noAdjust(), ...d.adjust, nudge: noAdjust().nudge.map((z, k) => ({ ...z, ...d.adjust.nudge[k] })) };
        path = buildPath(analysis.track, analysis.width, analysis.height, adjust, clipEnd() - 0.1);
        scan.hidden = true;
        setStatus('Enregistré');
        showResult();
        return;
      }
      const result = await analyze(range ? windowed(src, range) : src, { onProgress: setStage, signal, manualBall: manual, club });
      if (disposed || signal.aborted) return;
      analysis = result;
      (window as unknown as { __analysis?: Analysis }).__analysis = result;
      adjust = noAdjust();
      path = buildPath(result.track, result.width, result.height, adjust, clipEnd() - 0.1);
      scan.hidden = true;
      showResult();
      saveNow();
    } catch (err) {
      if (disposed || signal.aborted) return;
      scan.hidden = true;
      const code = err instanceof AnalysisError ? err.code : 'other';
      if (code === 'aborted') return;
      const pick = { text: 'Désigner la balle', act: () => startPick() };
      const other = { text: 'Choisir une autre vidéo', quiet: true, act: actions.onBack };
      const trim = actions.onTrim ? [{ text: 'Raccourcir la vidéo', quiet: true, act: actions.onTrim }] : [];
      if (code === 'no-ball') veil('Analyse', 'Balle introuvable', 'La balle n’a pas été repérée au sol avant la frappe. Montrez-la sur l’image et l’analyse repart de là.', [pick, ...trim, other]);
      else if (code === 'no-impact') veil('Analyse', 'Impact introuvable', 'Le moment de la frappe n’a pas été trouvé. Placez la vidéo juste avant l’impact et touchez la balle.', [pick, ...trim, other]);
      else if (code === 'no-flight')
        veil('Analyse', 'Vol introuvable', 'La balle a été trouvée, mais pas son départ : trop petite, trop floue ou cachée. Vous pouvez la désigner vous-même et réessayer.', [pick, ...trim, other]);
      else veil('Vidéo', 'Lecture impossible', err instanceof Error ? err.message : 'Ce fichier ne peut pas être lu sur cet appareil.', [{ text: 'Choisir une autre vidéo', act: actions.onBack }]);
    }
  };

  // ───────── Result ─────────

  const clipEnd = () => hi();
  const rebuild = () => {
    if (!analysis) return;
    path = buildPath(analysis.track, analysis.width, analysis.height, adjust, clipEnd() - 0.1);
    draw();
    fillStats();
    queueSave();
  };

  let fillStats = () => {};

  // Dragging a handle. The finger moves on screen, the line lives in the scene: each move is
  // converted through the camera motion of the frame shown, so the handle stays under the finger.
  let aim: { x: number; y: number } | null = null;
  let grip = { x: 0, y: 0 };
  let dragFrame = 0;
  let swallowTap = 0;
  const local = (e: PointerEvent) => {
    const r = stage.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const follow = () => {
    dragFrame = 0;
    const a = analysis;
    const p = path;
    if (!a || !p || !aim || grabbed < 0) return;
    const i = p.knots[grabbed];
    const at = projector(a.shake, a.width, a.height, frameTime, box.x, box.y, box.w, box.h);
    const x = p.xs[i] * a.width;
    const y = p.ys[i] * a.height;
    const o = at(x, y, p.rows[i]);
    const ex = at(x + 1, y, p.rows[i]);
    const ey = at(x, y + 1, p.rows[i]);
    const j11 = ex.x - o.x;
    const j21 = ex.y - o.y;
    const j12 = ey.x - o.x;
    const j22 = ey.y - o.y;
    const det = j11 * j22 - j12 * j21;
    if (Math.abs(det) < 1e-9) return;
    const rx = aim.x - o.x;
    const ry = aim.y - o.y;
    const nudge = adjust.nudge.map((d) => ({ ...d }));
    // Kept within reach: a handle cannot be thrown far outside the picture.
    const far = Math.max(a.width, a.height);
    nudge[grabbed].x = Math.min(far, Math.max(-far, nudge[grabbed].x + (j22 * rx - j12 * ry) / det));
    nudge[grabbed].y = Math.min(far, Math.max(-far, nudge[grabbed].y + (j11 * ry - j21 * rx) / det));
    adjust = { ...adjust, nudge };
    rebuild();
  };
  tap.addEventListener('pointerdown', (e) => {
    if (picking || !editing || !video.paused) return;
    const at = local(e);
    let best = -1;
    let bd = 34;
    handles().forEach((h, k) => {
      if (!h) return;
      const d = Math.hypot(h.x - at.x, h.y - at.y);
      if (d < bd) {
        bd = d;
        best = k;
      }
    });
    if (best < 0) return;
    const h = handles()[best] as { x: number; y: number };
    grabbed = best;
    grip = { x: at.x - h.x, y: at.y - h.y };
    aim = null;
    tap.setPointerCapture(e.pointerId);
    sheet?.classList.add('is-faint');
    draw();
  });
  tap.addEventListener('pointermove', (e) => {
    if (grabbed < 0) return;
    const at = local(e);
    aim = { x: at.x - grip.x, y: at.y - grip.y };
    if (!dragFrame) dragFrame = requestAnimationFrame(follow);
  });
  const release = () => {
    if (grabbed < 0) return;
    if (dragFrame) {
      cancelAnimationFrame(dragFrame);
      follow();
    }
    grabbed = -1;
    aim = null;
    // The tap that ends a drag must not start playback.
    swallowTap = performance.now() + 400;
    sheet?.classList.remove('is-faint');
    draw();
  };
  tap.addEventListener('pointerup', release);
  tap.addEventListener('pointercancel', release);

  const showResult = () => {
    if (!analysis || !path) return;
    sheet?.remove();
    bigPlay?.remove();
    const a = analysis;
    sheet = html(`
      <section class="sheet">
        <button class="bigplay" aria-label="Lire">${PLAY}</button>
        <div class="stats">
          <div class="stat"><b data-s="apex"></b><span class="label">Hauteur</span></div>
          <div class="stat"><b data-s="time"></b><span class="label">Temps de vol</span></div>
        </div>
        <p class="caption" data-caption></p>
        <div class="transport">
          <button data-act="play" aria-label="Lecture">${PLAY}</button>
          <div class="scrub"><i class="scrub__impact"></i><i class="scrub__fill"></i><i class="scrub__knob"></i></div>
          <button data-act="rate">1×</button>
        </div>
        <div data-panels></div>
        <nav class="actions">
          <button data-tab="tune">Ajuster</button>
          <button data-tab="color">Couleur</button>
          <button data-tab="ball">Balle</button>
          <button data-tab="export" class="is-primary">Exporter</button>
        </nav>
      </section>`);
    el.append(sheet);
    const big = $(sheet, '.bigplay');
    // The big play button floats over the video: it lives beside the sheet, not inside it, so that
    // the sheet sliding in and out does not carry it along.
    el.append(big);
    bigPlay = big;
    const playBtn = $(sheet, '[data-act="play"]');
    const rateBtn = $(sheet, '[data-act="rate"]');
    const scrub = $(sheet, '.scrub');
    const fill = $<HTMLElement>(sheet, '.scrub__fill');
    const knob = $<HTMLElement>(sheet, '.scrub__knob');
    const impact = $<HTMLElement>(sheet, '.scrub__impact');
    const panels = $(sheet, '[data-panels]');

    fillStats = () => {
      if (!path || !sheet) return;
      const st = path.stats;
      const set = (k: string, v: string, unit: string) => ($(sheet as HTMLElement, `[data-s="${k}"]`).innerHTML = `${v}<small>${unit}</small>`);
      set('apex', fr(st.apex), 'm');
      set('time', fr(st.flightTime, 1), 's');
      const seen = Math.max(0, path.seenUntil - path.t0);
      const cut = path.tEnd > hi() + 0.05;
      $(sheet as HTMLElement, '[data-caption]').textContent =
        `Balle suivie ${fr(seen, 2)} s · suite calculée` + (cut ? ' · la vidéo s’arrête avant la chute' : '');
      impact.style.left = `${along(path.t0) * 100}%`;
    };
    fillStats();

    let scrubbing = false;
    syncTransport = () => {
      if (!sheet) return;
      const f = along(scrubbing ? video.currentTime : frameTime || video.currentTime);
      fill.style.width = `${f * 100}%`;
      knob.style.left = `${f * 100}%`;
      const playing = !video.paused && !video.ended;
      if (playBtn.dataset.state !== String(playing)) {
        playBtn.dataset.state = String(playing);
        playBtn.innerHTML = playing ? PAUSE : PLAY;
        sheet.classList.toggle('is-hidden', playing);
        big.classList.toggle('is-hidden', playing || panels.childElementCount > 0);
      }
    };

    const play = () => {
      if (!path) return;
      // Replays start a moment before the strike rather than at the very beginning of the clip.
      if (video.ended || video.currentTime >= hi() - 0.05 || video.currentTime > path.tEnd + 0.4 || video.currentTime < lo() - 0.05) video.currentTime = Math.max(lo(), path.t0 - 1.6);
      void video.play().catch(() => {});
    };
    const toggle = () => (video.paused || video.ended ? play() : video.pause());
    playBtn.addEventListener('click', toggle);
    big.addEventListener('click', toggle);
    tap.onclick = () => {
      if (picking || performance.now() < swallowTap) return;
      toggle();
    };
    const rates = [1, 0.5, 0.25];
    rateBtn.addEventListener('click', () => {
      const r = rates[(rates.indexOf(video.playbackRate) + 1) % rates.length];
      video.playbackRate = r;
      rateBtn.textContent = r === 1 ? '1×' : r === 0.5 ? '½×' : '¼×';
    });

    const seekTo = (e: PointerEvent) => {
      const r = scrub.getBoundingClientRect();
      const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
      video.currentTime = lo() + f * (hi() - lo());
    };
    scrub.addEventListener('pointerdown', (e) => {
      scrubbing = true;
      video.pause();
      scrub.setPointerCapture(e.pointerId);
      seekTo(e);
    });
    scrub.addEventListener('pointermove', (e) => scrubbing && seekTo(e));
    const endScrub = () => (scrubbing = false);
    scrub.addEventListener('pointerup', endScrub);
    scrub.addEventListener('pointercancel', endScrub);

    // Panels
    let open = '';
    const tabs = Array.from(sheet.querySelectorAll<HTMLButtonElement>('[data-tab]'));
    const openPanel = (name: string) => {
      panels.innerHTML = '';
      horizonGuide = null;
      open = open === name ? '' : name;
      tabs.forEach((t) => t.classList.toggle('is-on', t.dataset.tab === open));
      editing = open === 'tune';
      if (open === 'tune') panels.append(tunePanel());
      if (open === 'color') panels.append(colorPanel());
      big.classList.toggle('is-hidden', !video.paused || open !== '');
      draw();
    };
    tabs.forEach((t) =>
      t.addEventListener('click', () => {
        const name = t.dataset.tab as string;
        if (name === 'ball') {
          startPick();
          return;
        }
        if (name === 'export') {
          void doExport();
          return;
        }
        video.pause();
        openPanel(name);
      }),
    );

    const colorPanel = () => {
      const p = html(`<div class="panel"><div class="swatches"></div></div>`);
      const row = $(p, '.swatches');
      for (const c of TRACER_COLORS) {
        const on = c.value === style.color && !!c.zebra === !!style.zebra;
        const b = html(`<button class="swatch${on ? ' is-on' : ''}${c.zebra ? ' is-zebra' : ''}"><i style="--c:${c.value}"></i><span class="label">${c.name}</span></button>`);
        b.addEventListener('click', () => {
          style.color = c.value;
          style.zebra = !!c.zebra;
          row.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('is-on', s === b));
          draw();
          queueSave();
        });
        row.append(b);
      }
      return p;
    };

    const tunePanel = () => {
      const hz = analysis?.horizon ?? a.height * 0.45;
      const p = html(`
        <div class="panel">
          <p class="panel__tip"><i></i>Faites glisser les points du tracé pour le remettre sur le vol de la balle.</p>
          <label class="slider"><span class="label">Durée</span><input type="range" data-k="time" min="60" max="160" step="1" value="${Math.round(adjust.time * 100)}"><output></output></label>
          <label class="slider"><span class="label">Horizon</span><input type="range" data-k="horizon" min="${Math.round(a.height * 0.08)}" max="${Math.round(a.height * 0.85)}" step="1" value="${Math.round(hz)}"><output></output></label>
          <div class="seg"><span class="label">Club</span>
            <button data-club="auto">Auto</button><button data-club="driver">Bois</button><button data-club="iron">Fer</button></div>
          <div class="panel__foot"><button data-reset>Réinitialiser</button></div>
        </div>`);
      const outs = () => {
        p.querySelectorAll<HTMLInputElement>('input').forEach((inp) => {
          const o = inp.nextElementSibling as HTMLElement;
          const v = Number(inp.value);
          o.textContent = inp.dataset.k === 'time' ? `${fr(path?.stats.flightTime ?? 0, 1)} s` : `${Math.round((v / a.height) * 100)} %`;
        });
        p.querySelectorAll<HTMLButtonElement>('[data-club]').forEach((b) => b.classList.toggle('is-on', b.dataset.club === club));
      };
      outs();
      const showEnd = () => {
        // Corrections are judged on the whole flight: show it, as far as the video goes.
        if (!path) return;
        // A little past the landing: the frame shown must be one in which the line is complete.
        if (frameTime >= Math.min(path.tEnd, hi() - 0.1)) return;
        const end = Math.min(hi() - 0.01, path.tEnd + 0.06);
        video.pause();
        frameTime = end;
        video.currentTime = end;
      };
      showEnd();
      const applyRefit = (change: { horizon?: number; club?: Club }) => {
        if (!analysis) return;
        const next = refit(analysis, change);
        if (next) {
          analysis = next;
          rebuild();
        }
      };
      p.addEventListener('input', (e) => {
        const inp = e.target as HTMLInputElement;
        const v = Number(inp.value);
        if (inp.dataset.k === 'time') {
          adjust = { ...adjust, time: v / 100 };
          rebuild();
        } else {
          horizonGuide = v;
        }
        showEnd();
        outs();
        draw();
      });
      p.addEventListener('change', (e) => {
        const inp = e.target as HTMLInputElement;
        if (inp.dataset.k !== 'horizon') return;
        applyRefit({ horizon: Number(inp.value) });
        horizonGuide = null;
        showEnd();
        outs();
        draw();
      });
      p.querySelectorAll<HTMLButtonElement>('[data-club]').forEach((b) =>
        b.addEventListener('click', () => {
          club = b.dataset.club as Club;
          applyRefit({ club });
          showEnd();
          outs();
        }),
      );
      $(p, '[data-reset]').addEventListener('click', () => {
        adjust = noAdjust();
        p.querySelector<HTMLInputElement>('[data-k="time"]')!.value = '100';
        rebuild();
        showEnd();
        outs();
      });
      return p;
    };

    // Start just before the strike; play if the browser lets us without a fresh tap.
    video.currentTime = Math.max(lo(), a.path.t0 - 1.6);
    frameTime = video.currentTime;
    void video.play().catch(() => {});
    syncTransport();
  };

  // ───────── Manual ball pick ─────────

  let picking = false;
  const startPick = () => {
    closeOverlay();
    video.pause();
    picking = true;
    if (sheet) sheet.hidden = true;
    if (bigPlay) bigPlay.hidden = true;
    const hint = html(`<p class="hint">Touchez la balle.<small>Placez la vidéo juste avant la frappe avec la réglette, puis posez le doigt sur la balle : une loupe vous aide à viser.</small></p>`);
    const bar = html(`
      <div class="pickbar">
        <div class="transport" style="grid-template-columns:1fr"><div class="scrub"><i class="scrub__fill"></i><i class="scrub__knob"></i></div></div>
        <button class="cta is-quiet"><span>Annuler</span></button>
      </div>`);
    const loupe = html<HTMLCanvasElement>(`<canvas class="loupe" width="264" height="264" hidden></canvas>`);
    el.append(hint, bar, loupe);
    const lctx = loupe.getContext('2d') as CanvasRenderingContext2D;
    const scrub = $(bar, '.scrub');
    const fill = $<HTMLElement>(bar, '.scrub__fill');
    const knob = $<HTMLElement>(bar, '.scrub__knob');
    const place = () => {
      const f = along(video.currentTime);
      fill.style.width = `${f * 100}%`;
      knob.style.left = `${f * 100}%`;
    };
    if (analysis) video.currentTime = Math.max(lo(), analysis.path.t0 - 0.25);
    else if (video.currentTime < lo() || video.currentTime > hi()) video.currentTime = lo();
    place();
    let drag = false;
    const seek = (e: PointerEvent) => {
      const r = scrub.getBoundingClientRect();
      video.currentTime = lo() + Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * (hi() - lo());
      place();
    };
    scrub.addEventListener('pointerdown', (e) => {
      drag = true;
      scrub.setPointerCapture(e.pointerId);
      seek(e);
    });
    scrub.addEventListener('pointermove', (e) => drag && seek(e));
    scrub.addEventListener('pointerup', () => (drag = false));

    const end = () => {
      picking = false;
      hint.remove();
      bar.remove();
      loupe.remove();
      tap.onpointerdown = tap.onpointermove = tap.onpointerup = null;
      tap.style.touchAction = '';
      if (sheet) sheet.hidden = false;
      if (bigPlay) bigPlay.hidden = false;
    };
    $(bar, '.cta').addEventListener('click', () => {
      end();
      if (!analysis) actions.onBack();
    });

    // The point picked is the centre of the loupe, shown above the finger so it is never hidden.
    let px = 0;
    let py = 0;
    const aim = (e: PointerEvent) => {
      const r = stage.getBoundingClientRect();
      px = e.clientX - r.left;
      py = e.clientY - r.top - 70;
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const sx = ((px - box.x) / box.w) * vw;
      const sy = ((py - box.y) / box.h) * vh;
      const span = (132 / 4 / box.w) * vw;
      lctx.fillStyle = '#000';
      lctx.fillRect(0, 0, 264, 264);
      lctx.imageSmoothingEnabled = false;
      try {
        lctx.drawImage(video, sx - span / 2, sy - span / 2, span, span, 0, 0, 264, 264);
      } catch {
        /* frame not ready */
      }
      lctx.strokeStyle = 'rgba(217,191,134,0.95)';
      lctx.lineWidth = 2;
      lctx.beginPath();
      lctx.moveTo(132, 96);
      lctx.lineTo(132, 120);
      lctx.moveTo(132, 144);
      lctx.lineTo(132, 168);
      lctx.moveTo(96, 132);
      lctx.lineTo(120, 132);
      lctx.moveTo(144, 132);
      lctx.lineTo(168, 132);
      lctx.stroke();
      loupe.hidden = false;
      loupe.style.left = `${Math.min(stage.clientWidth - 136, Math.max(4, px - 66))}px`;
      loupe.style.top = `${Math.max(4, py - 150)}px`;
    };
    let down = false;
    tap.style.touchAction = 'none';
    tap.onpointerdown = (e) => {
      down = true;
      tap.setPointerCapture(e.pointerId);
      aim(e);
    };
    tap.onpointermove = (e) => down && aim(e);
    tap.onpointerup = () => {
      if (!down) return;
      down = false;
      const x = (px - box.x) / box.w;
      const y = (py - box.y) / box.h;
      if (x < 0 || x > 1 || y < 0 || y > 1) {
        loupe.hidden = true;
        return;
      }
      const t = video.currentTime;
      end();
      void run({ x, y, t });
    };
  };

  // ───────── Export ─────────

  const doExport = async () => {
    if (!src || !analysis || !path) return;
    video.pause();
    const ctl = new AbortController();
    const v = veil('Export', 'Création de la vidéo', 'Le tracé est incrusté image par image, en pleine résolution. Gardez l’application ouverte.', [{ text: 'Annuler', quiet: true, act: () => ctl.abort() }]);
    const bar = html(`<div class="hair" style="margin-bottom:22px"><i></i></div>`);
    v.insertBefore(bar, v.querySelector('.cta'));
    const fillBar = $<HTMLElement>(bar, 'i');
    try {
      const out = await exportVideo(src, { path, analysis, style, range, signal: ctl.signal, onProgress: (f) => (fillBar.style.width = `${Math.round(f * 100)}%`) });
      if (disposed) return;
      const file = new File([out], `shank-tracer-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.mp4`, { type: 'video/mp4' });
      const link = URL.createObjectURL(file);
      const done = veil('Export', 'Vidéo prête', `${fr(file.size / 1e6, 1)} Mo. « Partager » ouvre le menu iOS : choisissez « Enregistrer la vidéo » pour la retrouver dans Photos.`, []);
      const canShare = typeof navigator.share === 'function' && (navigator.canShare?.({ files: [file] }) ?? false);
      if (canShare) {
        const share = html<HTMLButtonElement>(`<button class="cta"><span>Partager · Enregistrer</span><i>→</i></button>`);
        share.addEventListener('click', () => void navigator.share({ files: [file] }).catch(() => {}));
        done.append(share);
      }
      const dl = html<HTMLAnchorElement>(`<a class="cta" download="${file.name}" href="${link}"><span>Télécharger le fichier</span><i>↓</i></a>`);
      const close = html<HTMLButtonElement>(`<button class="cta is-quiet"><span>Fermer</span></button>`);
      close.addEventListener('click', () => {
        closeOverlay();
        setTimeout(() => URL.revokeObjectURL(link), 60_000);
      });
      done.append(dl, close);
    } catch (err) {
      if (disposed) return;
      if ((err as Error)?.name === 'AbortError') closeOverlay();
      else veil('Export', 'Export impossible', err instanceof Error ? err.message : 'Une erreur est survenue pendant l’encodage.', [{ text: 'Fermer', quiet: true, act: closeOverlay }]);
    }
  };

  $(el, '.topbar__back').addEventListener('click', actions.onBack);
  if (actions.nav && actions.nav.count > 1) {
    const { nav } = actions;
    const prev = html<HTMLButtonElement>(`<button class="topbar__step" aria-label="Tracé précédent">‹</button>`);
    const next = html<HTMLButtonElement>(`<button class="topbar__step" aria-label="Tracé suivant">›</button>`);
    prev.addEventListener('click', nav.onPrev);
    next.addEventListener('click', nav.onNext);
    status.before(prev);
    status.after(next);
  }
  void run();

  return {
    el,
    destroy: () => {
      // A change still waiting to be written is written now.
      if (saveTimer) saveNow();
      disposed = true;
      clearInterval(watchdog);
      abort.abort();
      cancelAnimationFrame(raf);
      ro.disconnect();
      video.removeEventListener('seeked', onSeeked);
      video.pause();
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
      // The decoder is released once the last save, which may still need a frame, is through.
      const used = src;
      void saving.finally(() => used?.dispose());
    },
  };
}

