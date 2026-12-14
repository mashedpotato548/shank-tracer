/** One clip, from analysis to the finished tracer: progress, player, adjustments, export. */
import { AnalysisError, analyze, windowed, type Analysis, type ClipRange, type Stage } from '../core/analyze';
import { buildPath, headAt, HANDLES, seedManual, timedManual, type Adjust, type Manual, type TimedPoint, type TracePath } from '../core/tracer';
import type { Club } from '../core/track';
import { DEFAULT_STYLE, TRACER_COLORS, drawHandles, drawMarker, drawTracer, projector, type TracerStyle } from '../render/tracer';
import { createEdit, updateEdit, type EditData } from '../store/library';
import { exportVideo } from '../video/export';
import { VideoFileSource } from '../video/source';
import { $, fr, html, type View } from './dom';
import { adopt, release as releaseVideo } from './media';
import { ballSvg } from './opart';

export interface SessionActions {
  onBack: () => void;
  /** Opens the clip in the trimming screen, to analyse a shorter part of it. */
  onTrim?: () => void;
  /** Asks the phone for the clip again, converted to a format every player reads. */
  onCompatible?: () => void;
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
        <div class="hair hair--green"><i data-bar></i><span class="hair__pin"></span></div>
        <p class="scan__note" data-note>Préparation de la vidéo.</p>
        <button class="cta is-quiet" data-retry hidden><span>Relancer l’analyse</span></button>
      </section>
    </main>`);
  const stage = $(el, '.stage');
  const video = adopt($<HTMLVideoElement>(el, 'video'));
  const canvas = $<HTMLCanvasElement>(el, 'canvas');
  const tap = $(el, '.tap');
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  const url = URL.createObjectURL(clip);
  video.src = url;
  // An iPhone paints nothing of a video that has never played, and refuses to start one outside
  // a tap. Playing it muted for an instant, right now (this screen opens on a tap), wakes the
  // element up: it shows its frames from then on and can be started later.
  let wantPlay = false;
  video.muted = true;
  video
    .play()
    .then(() => {
      if (wantPlay) return;
      video.pause();
      video.muted = false;
    })
    .catch(() => {
      if (!wantPlay) video.muted = false;
    });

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
  // Correcting by hand: the ball is pointed on the frame shown, instant after instant. Which point
  // is under the finger, which one was touched last, and whether the flight is being pointed
  // afresh (each point placed then moves the video on by a second).
  let editing = false;
  let grabbed = -1;
  let picked = -1;
  let guiding = false;
  /** Points proposed from the computed line, until the player changes something. */
  let seed: Manual | null = null;
  /** Height of the drawing bar: the video is kept clear of it. */
  let reserve = 0;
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
    // While the line is drawn by hand the whole picture must stay in sight, above the bar.
    const ch = Math.max(120, stage.clientHeight - (editing ? reserve : 0));
    const vw = src?.width || video.videoWidth || 9;
    const vh = src?.height || video.videoHeight || 16;
    const k = Math.min(cw / vw, ch / vh);
    box.w = vw * k;
    box.h = vh * k;
    box.x = (cw - box.w) / 2;
    // Centred when there is room; otherwise pushed up so the controls cover as little of the ball as possible.
    const free = ch - box.h;
    box.y = editing ? Math.max(0, free / 2) : Math.max(0, Math.min(free / 2, free - 232));
    Object.assign(video.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` });
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(stage.clientHeight * dpr);
    draw();
  };

  const draw = () => {
    const dpr = canvas.width / Math.max(1, stage.clientWidth);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, stage.clientWidth, stage.clientHeight);
    if (!analysis || !path) return;
    // A line being drawn afresh does not exist before its second point.
    const bare = editing && !!adjust.manual && adjust.manual.pts.length < 2;
    if (!bare) drawTracer(ctx, path, analysis.shake, analysis.width, analysis.height, frameTime, box.x, box.y, box.w, box.h, style, editing);
    if (!editing) return;
    if (!bare && frameTime >= path.t0 && frameTime <= path.tEnd) {
      // Where the line says the ball is at the instant shown.
      const head = headAt(path, frameTime);
      if (head && Number.isFinite(head.x)) {
        const at = projector(analysis.shake, analysis.width, analysis.height, frameTime, box.x, box.y, box.w, box.h);
        drawMarker(ctx, at(head.x * analysis.width, head.y * analysis.height, path.rows[Math.round(head.index)]), style.color);
      }
    }
    const now = pointNow();
    drawHandles(ctx, handles(), grabbed >= 0 ? grabbed : now >= 0 ? now : picked, style.color);
  };

  /** How much the ground at a point of the scene shifts with the camera (taken from the nearest point of the line). */
  const rowsAt = (x: number, y: number): number => {
    const a = analysis;
    const p = path;
    if (!a || !p) return 0;
    let best = Infinity;
    let rows = 0;
    for (let i = 0; i < p.xs.length; i += 3) {
      const d = (p.xs[i] * a.width - x) ** 2 + (p.ys[i] * a.height - y) ** 2;
      if (d < best) {
        best = d;
        rows = p.rows[i];
      }
    }
    return rows;
  };

  /** The points the line goes through, as drawn by the player or proposed from the computed line. */
  const points = (): TimedPoint[] => adjust.manual?.pts ?? seed?.pts ?? [];

  /** Time from one frame of the video to the next. */
  let frameGap = 0;
  const dtf = (): number => {
    if (frameGap) return frameGap;
    const t = analysis?.shake.t;
    if (!t || t.length < 3) return 1 / 30;
    const gaps: number[] = [];
    for (let i = 1; i < t.length; i++) if (t[i] > t[i - 1]) gaps.push(t[i] - t[i - 1]);
    gaps.sort((p, q) => p - q);
    frameGap = Math.min(0.1, Math.max(1 / 240, gaps[gaps.length >> 1] ?? 1 / 30));
    return frameGap;
  };
  /** The point pointed for the frame shown, if there is one. */
  const pointNow = (): number => {
    const d = dtf();
    return points().findIndex((q) => q.t >= frameTime - 0.25 * d && q.t < frameTime + 0.75 * d);
  };
  /** Shows the frame an instant belongs to. */
  const go = (t: number) => {
    const to = Math.min(hi() - 0.02, Math.max(lo(), t));
    frameTime = to;
    video.currentTime = to;
  };

  /** Where those points sit on screen for the frame shown. */
  const handles = (): { x: number; y: number }[] => {
    const a = analysis;
    if (!a || !path) return [];
    const at = projector(a.shake, a.width, a.height, frameTime, box.x, box.y, box.w, box.h);
    return points().map((q) => at(q.x, q.y, rowsAt(q.x, q.y)));
  };

  /** The point of the scene under a spot of the screen, for the frame shown. */
  const sceneAt = (sx: number, sy: number): { x: number; y: number } => {
    const a = analysis as Analysis;
    const at = projector(a.shake, a.width, a.height, frameTime, box.x, box.y, box.w, box.h);
    let x = ((sx - box.x) / box.w) * a.width;
    let y = ((sy - box.y) / box.h) * a.height;
    for (let k = 0; k < 3; k++) {
      const rows = rowsAt(x, y);
      const o = at(x, y, rows);
      const ex = at(x + 1, y, rows);
      const ey = at(x, y + 1, rows);
      const j11 = ex.x - o.x;
      const j21 = ex.y - o.y;
      const j12 = ey.x - o.x;
      const j22 = ey.y - o.y;
      const det = j11 * j22 - j12 * j21;
      if (Math.abs(det) < 1e-9) break;
      const rx = sx - o.x;
      const ry = sy - o.y;
      x += (j22 * rx - j12 * ry) / det;
      y += (j11 * ry - j21 * rx) / det;
    }
    const far = Math.max(a.width, a.height);
    return { x: Math.min(a.width + far, Math.max(-far, x)), y: Math.min(a.height + far, Math.max(-far, y)) };
  };

  // Lets automated checks find the handles the way a finger would.
  (window as unknown as { __handles?: unknown }).__handles = () => (editing ? handles() : null);
  (window as unknown as { __pointing?: unknown }).__pointing = () => ({ t: frameTime, now: pointNow(), guiding, pts: points(), path, box: { ...box } });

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
    // The frame's own timestamp, when the player has already given it, is the better of the two.
    const framed = rvfc && frameTime <= video.currentTime + 1e-3 && video.currentTime - frameTime < dtf();
    if (!framed) frameTime = video.currentTime;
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

  // ───────── Playback ─────────

  /** A line of text over the video when playback goes wrong, so that it never fails silently. */
  let noticeTimer = 0;
  const notice = (text: string) => {
    let n = el.querySelector<HTMLElement>('.notice');
    if (!n) {
      n = html(`<p class="notice"></p>`);
      el.append(n);
    }
    n.textContent = text;
    n.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(() => n && (n.hidden = true), 6000);
  };

  /** Starts the video; without a tap the phone may only allow it muted, which is still better than nothing. */
  const start = () => {
    if (disposed) return;
    wantPlay = true;
    video.play().catch((err: { name?: string } | null) => {
      if (disposed || err?.name === 'AbortError') return;
      if (err?.name === 'NotAllowedError' && !video.muted) {
        video.muted = true;
        video.play().catch(() => {});
        return;
      }
      notice(`Lecture impossible (${err?.name ?? 'erreur'}). Touchez l’image pour réessayer.`);
    });
  };
  video.addEventListener('error', () => {
    if (disposed || !video.error) return;
    notice(`La vidéo ne peut pas être lue ici (code ${video.error.code}). L’export reste possible.`);
  });
  // A video that says it plays but does not advance is put back on pause: the controls return.
  let stallAt = -1;
  let stallSince = 0;
  const stallWatch = window.setInterval(() => {
    if (disposed || video.paused || video.ended) {
      stallAt = -1;
      return;
    }
    if (video.currentTime !== stallAt) {
      stallAt = video.currentTime;
      stallSince = performance.now();
    } else if (performance.now() - stallSince > 3500) {
      stallAt = -1;
      video.pause();
      notice('La lecture ne démarre pas. Touchez l’image pour réessayer.');
    }
  }, 500);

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
    const hand = adjust.manual && adjust.manual.pts.length >= 2 ? { ...adjust.manual, pts: adjust.manual.pts.map((q) => ({ ...q })) } : undefined;
    const data: EditData = { analysis: a, adjust: { time: adjust.time, nudge: adjust.nudge.map((d) => ({ ...d })), manual: hand }, style: { ...style }, club, range };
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
        if (adjust.manual) adjust.manual = timedManual(adjust.manual, analysis.track.t0);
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
      else {
        const again = actions.onCompatible ? [{ text: 'Réimporter en version compatible', act: actions.onCompatible }] : [];
        const why = err instanceof Error ? err.message : 'Ce fichier ne peut pas être lu sur cet appareil.';
        veil('Vidéo', 'Lecture impossible', again.length ? `${why.replace(/\.$/, '')}. iOS peut la convertir : choisissez-la de nouveau, la conversion prend un moment.` : why, [...again, { text: 'Choisir une autre vidéo', quiet: again.length > 0, act: actions.onBack }]);
      }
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

  // Pointing by hand. A touch on the picture says "the ball is here on this frame": the point of
  // that instant goes there (or is created), already in hand. A touch on another point takes hold
  // of it; a plain tap on it shows its frame. The finger moves on screen while the line lives in
  // the scene: each position goes back through the camera motion of the frame shown.
  let aim: { x: number; y: number } | null = null;
  let grip = { x: 0, y: 0 };
  let origin = { x: 0, y: 0 };
  let travel = 0;
  let fresh = false;
  let snap = false;
  let dragFrame = 0;
  let swallowTap = 0;
  let onDrawn = () => {};
  const local = (e: PointerEvent) => {
    const r = stage.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  /** From now on the line is the player's: start from the proposed points. */
  const byHand = (): Manual => {
    if (!adjust.manual) {
      const from = seed ?? seedManual(path as TracePath, (analysis as Analysis).width, (analysis as Analysis).height);
      adjust = { ...adjust, manual: { pts: from.pts.map((q) => ({ ...q })) } };
      path = buildPath((analysis as Analysis).track, (analysis as Analysis).width, (analysis as Analysis).height, adjust, clipEnd() - 0.1);
    }
    return adjust.manual as Manual;
  };
  /** The instant of the strike, for a ball pointed at rest on a frame: between that frame and the next. */
  const restTime = (ft: number): number => {
    const auto = (analysis as Analysis).track.t0;
    return auto > ft && auto < ft + dtf() ? auto : ft + dtf() / 2;
  };
  const follow = () => {
    dragFrame = 0;
    if (!analysis || !path || !aim || grabbed < 0) return;
    const m = byHand();
    const pts = m.pts.map((q) => ({ ...q }));
    if (!pts[grabbed]) return;
    // Put back on the ball of the frame shown, a point is of that frame's instant.
    pts[grabbed] = { ...sceneAt(aim.x, aim.y), t: snap ? frameTime : pts[grabbed].t };
    adjust = { ...adjust, manual: { pts } };
    rebuild();
  };
  tap.addEventListener('pointerdown', (e) => {
    if (picking || !editing || !analysis || !path || grabbed >= 0) return;
    const at = local(e);
    if (at.x < box.x - 8 || at.x > box.x + box.w + 8 || at.y < box.y - 8 || at.y > box.y + box.h + 8) return;
    const now = pointNow();
    // The point of the frame shown is the easiest to catch; while the flight is pointed afresh
    // the others are left alone, since far away the ball hardly moves from one second to the next.
    let best = -1;
    let bd = Infinity;
    const hs = handles();
    hs.forEach((h, k) => {
      const d = Math.hypot(h.x - at.x, h.y - at.y);
      const reach = k === now ? 34 : guiding ? 0 : 26;
      if (d < reach && d < bd) {
        bd = d;
        best = k;
      }
    });
    origin = at;
    travel = 0;
    fresh = false;
    snap = false;
    if (best >= 0) {
      grabbed = best;
      grip = { x: at.x - hs[best].x, y: at.y - hs[best].y };
      snap = best === now && best > 0;
    } else {
      const m = byHand();
      const pts = m.pts.map((q) => ({ ...q }));
      const spot = sceneAt(at.x, at.y);
      if (now >= 0) {
        pts[now] = { ...spot, t: now === 0 ? pts[now].t : frameTime };
        grabbed = now;
      } else if (!pts.length || frameTime < pts[0].t) {
        // Before the first point there is only the ball at rest: this is where, and when, it starts.
        pts[0] = { ...spot, t: restTime(frameTime) };
        grabbed = 0;
      } else {
        let rank = pts.findIndex((q) => q.t > frameTime);
        if (rank < 0) rank = pts.length;
        pts.splice(rank, 0, { ...spot, t: frameTime });
        grabbed = rank;
      }
      fresh = true;
      adjust = { ...adjust, manual: { pts } };
      grip = { x: 0, y: 0 };
      rebuild();
    }
    picked = grabbed;
    aim = null;
    tap.setPointerCapture(e.pointerId);
    draw();
  });
  tap.addEventListener('pointermove', (e) => {
    if (grabbed < 0) return;
    const at = local(e);
    travel = Math.max(travel, Math.hypot(at.x - origin.x, at.y - origin.y));
    // A finger never lands quite still: a point already there only moves once it is clearly dragged.
    if (!fresh && travel < 5) return;
    aim = { x: at.x - grip.x, y: at.y - grip.y };
    if (!dragFrame) dragFrame = requestAnimationFrame(follow);
  });
  const release = () => {
    if (grabbed < 0) return;
    if (dragFrame) {
      cancelAnimationFrame(dragFrame);
      follow();
    }
    let g = grabbed;
    grabbed = -1;
    aim = null;
    // The tap that ends a drag must not start playback.
    swallowTap = performance.now() + 400;
    const a = analysis as Analysis;
    const m = adjust.manual;
    if (fresh && m && m.pts.length > 2) {
      // Pointed twice at the same place, the ball had not left yet (or has arrived): one point is enough.
      const tol = 0.006 * Math.max(a.width, a.height);
      const same = (i: number, k: number) => Math.hypot(m.pts[i].x - m.pts[k].x, m.pts[i].y - m.pts[k].y) < tol;
      let pts: TimedPoint[] | null = null;
      if (g === 1 && same(0, 1)) {
        pts = m.pts.slice(1).map((q) => ({ ...q }));
        pts[0].t = Math.min(restTime(pts[0].t), pts[1].t - 0.004);
        g = 0;
      } else if (g === m.pts.length - 2 && same(g, g + 1)) {
        pts = m.pts.slice(0, -1).map((q) => ({ ...q }));
      }
      if (pts) {
        adjust = { ...adjust, manual: { pts } };
        picked = g;
        rebuild();
      }
    }
    const d = dtf();
    if (!fresh && travel < 5) {
      // A plain tap on a point: its frame is shown, where it can be checked against the ball.
      const q = points()[g];
      if (q && g !== pointNow()) go(q.t + 0.25 * d);
    } else if (fresh && guiding) {
      // Pointing the flight: the first metres, which give the shot its shape, then second after second.
      const end = hi() - 0.02;
      const since = frameTime - (points()[0]?.t ?? frameTime);
      if (frameTime >= end - 1.5 * d) guiding = false;
      else if (since < 0.2) go((points()[0]?.t ?? frameTime) + 0.25);
      else if (since < 0.8) go((points()[0]?.t ?? frameTime) + 1);
      else go(frameTime + 1 + (rvfc ? 0.25 * d : 0));
    }
    draw();
    onDrawn();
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
          <div class="stat"><b data-s="time"></b><span class="label">Temps de vol</span></div>
          <div class="stat"><b data-s="seen"></b><span class="label">Balle suivie</span></div>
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
      set('seen', fr(Math.max(0, path.seenUntil - path.t0), 2), 's');
      set('time', fr(st.flightTime, 1), 's');
      const cut = path.tEnd > hi() + 0.05;
      $(sheet as HTMLElement, '[data-caption]').textContent = 'Suite du vol calculée' + (cut ? ' · la vidéo s’arrête avant la chute' : '');
      impact.style.left = `${along(path.t0) * 100}%`;
    };
    fillStats();

    let scrubbing = false;
    syncTransport = () => {
      if (!sheet) return;
      syncBar();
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
      start();
    };
    const toggle = () => {
      // A tap is what lets the sound through.
      if (video.paused || video.ended) {
        video.muted = false;
        play();
      } else video.pause();
    };
    playBtn.addEventListener('click', toggle);
    big.addEventListener('click', toggle);
    tap.onclick = () => {
      if (picking || editing || performance.now() < swallowTap) return;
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
      open = open === name ? '' : name;
      tabs.forEach((t) => t.classList.toggle('is-on', t.dataset.tab === open));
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
        if (name === 'tune') {
          if (open) openPanel(open);
          openDraw();
          return;
        }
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

    const showEnd = () => {
      // Corrections are judged on the whole flight: show it, as far as the video goes.
      if (!path) return;
      const end = Math.min(hi() - 0.01, path.tEnd + 0.06);
      video.pause();
      frameTime = end;
      video.currentTime = end;
    };

    // Pointing the ball by hand. The sheet gives way to a thin bar and the picture is kept whole
    // above it, so that every point of the flight can be touched.
    let syncBar = () => {};
    const openDraw = () => {
      if (!path || editing) return;
      video.pause();
      editing = true;
      picked = -1;
      guiding = false;
      seed = adjust.manual ? null : seedManual(path, a.width, a.height);
      const bar = html(`
        <section class="draw">
          <p class="draw__hint" data-hint></p>
          <div class="scrub"><span data-ticks></span><i class="scrub__fill"></i><i class="scrub__knob"></i></div>
          <div class="draw__row draw__time">
            <button data-go="-1" aria-label="Une seconde plus tôt">−1 s</button>
            <button data-go="-f" aria-label="Image précédente">−1 image</button>
            <output data-o="now"></output>
            <button data-go="f" aria-label="Image suivante">+1 image</button>
            <button data-go="1" aria-label="Une seconde plus tard">+1 s</button>
          </div>
          <div class="draw__row draw__acts">
            <button data-act="del">Retirer le point</button>
            <button data-act="redo">Tout repointer</button>
            <button data-act="auto">Tracé auto</button>
            <button data-act="done" class="is-primary">Terminé</button>
          </div>
        </section>`);
      el.append(bar);
      (sheet as HTMLElement).classList.add('is-away');
      big.classList.add('is-hidden');
      reserve = bar.offsetHeight;
      layout();
      showEnd();
      const hint = $(bar, '[data-hint]');
      const del = $<HTMLButtonElement>(bar, '[data-act="del"]');
      const ticks = $(bar, '[data-ticks]');
      const nowOut = $(bar, '[data-o="now"]');
      let stamp = '';
      /** The point the buttons act on: the one of the frame shown, else the one touched last. */
      const chosen = () => {
        const now = pointNow();
        return now >= 0 ? now : picked;
      };
      const clock = () => {
        const pts = points();
        const now = pointNow();
        const from = pts.length ? pts[0].t : (path?.t0 ?? 0);
        const dt = frameTime - from;
        const text = now === 0 ? 'Frappe' : !pts.length ? 'Frappe ?' : dt < -0.5 * dtf() ? `−${fr(-dt, 2)} s` : `+${fr(Math.max(0, dt), 2)} s`;
        const key = `${text}|${now}|${pts.length}|${guiding}`;
        if (key === stamp) return;
        stamp = key;
        nowOut.textContent = text;
        nowOut.classList.toggle('is-set', now >= 0);
        const n = pts.length;
        hint.textContent = guiding
          ? n === 0
            ? '1 · Affichez la dernière image où la balle est encore posée (± 1 image), puis touchez la balle'
            : frameTime >= hi() - 0.02 - 1.5 * dtf()
              ? 'Fin de la vidéo : touchez la balle si elle se voit encore, puis Terminé'
              : `${n + 1} · Touchez la balle sur cette image (${text}). Invisible ? « +1 s ». Arrivée pointée ? Terminé`
          : now >= 0
            ? 'Glissez le point sur la balle de cette image · « +1 s » pour l’instant suivant'
            : 'Touchez la balle sur l’image affichée : le tracé y passera à cet instant';
        del.disabled = !(chosen() >= 0 && n > 2);
      };
      const refresh = () => {
        stamp = '';
        clock();
        ticks.innerHTML = points()
          .map((q, k) => `<i class="scrub__tick${k === 0 ? ' is-first' : ''}" style="left:${along(q.t) * 100}%"></i>`)
          .join('');
      };
      onDrawn = refresh;
      refresh();

      const scrub = $(bar, '.scrub');
      const fill = $<HTMLElement>(bar, '.scrub__fill');
      const knob = $<HTMLElement>(bar, '.scrub__knob');
      let held = false;
      syncBar = () => {
        const f = along(held ? video.currentTime : frameTime || video.currentTime);
        fill.style.width = `${f * 100}%`;
        knob.style.left = `${f * 100}%`;
        clock();
      };
      const seekTo = (e: PointerEvent) => {
        const r = scrub.getBoundingClientRect();
        const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
        video.currentTime = lo() + f * (hi() - lo());
      };
      scrub.addEventListener('pointerdown', (e) => {
        held = true;
        video.pause();
        scrub.setPointerCapture(e.pointerId);
        seekTo(e);
      });
      scrub.addEventListener('pointermove', (e) => held && seekTo(e));
      const letGo = () => (held = false);
      scrub.addEventListener('pointerup', letGo);
      scrub.addEventListener('pointercancel', letGo);

      bar.querySelectorAll<HTMLButtonElement>('[data-go]').forEach((b) =>
        b.addEventListener('click', () => {
          video.pause();
          const d = dtf();
          // From the middle of the frame shown, so that a step lands inside a frame and not on its edge.
          const base = rvfc ? frameTime + 0.25 * d : frameTime;
          const k = b.dataset.go as string;
          go(base + (k === 'f' ? d : k === '-f' ? -d : Number(k)));
          picked = -1;
          draw();
          clock();
        }),
      );
      del.addEventListener('click', () => {
        const k = chosen();
        const m = adjust.manual ?? byHand();
        if (k < 0 || m.pts.length <= 2) return;
        adjust = { ...adjust, manual: { pts: m.pts.filter((_, i) => i !== k) } };
        picked = -1;
        rebuild();
        refresh();
      });
      $(bar, '[data-act="redo"]').addEventListener('click', () => {
        byHand();
        adjust = { ...adjust, manual: { pts: [] } };
        guiding = true;
        picked = -1;
        rebuild();
        // The frame during which the club reaches the ball: the last one that shows it at rest.
        go(a.track.t0 + 0.05 * dtf());
        refresh();
      });
      $(bar, '[data-act="auto"]').addEventListener('click', () => {
        adjust = noAdjust();
        guiding = false;
        picked = -1;
        rebuild();
        seed = path ? seedManual(path, a.width, a.height) : null;
        showEnd();
        refresh();
        draw();
      });
      $(bar, '[data-act="done"]').addEventListener('click', () => {
        // A line left with fewer than two points is no line: the computed one comes back.
        if (adjust.manual && adjust.manual.pts.length < 2) {
          adjust = { ...adjust, manual: undefined };
          rebuild();
        }
        editing = false;
        guiding = false;
        picked = -1;
        seed = null;
        reserve = 0;
        onDrawn = () => {};
        syncBar = () => {};
        bar.remove();
        (sheet as HTMLElement).classList.remove('is-away');
        big.classList.toggle('is-hidden', !video.paused);
        layout();
        fillStats();
        // Ready to be watched again from just before the strike.
        if (path) {
          frameTime = Math.max(lo(), path.t0 - 1.6);
          video.currentTime = frameTime;
        }
      });
    };

    // Start just before the strike; play if the browser lets us without a fresh tap.
    video.currentTime = Math.max(lo(), a.path.t0 - 1.6);
    frameTime = video.currentTime;
    if (document.visibilityState === 'visible') start();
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
    // The picture to aim at is decoded by the app itself, frame by frame, and laid over the
    // player: it does not depend on what the phone's own player is willing to show.
    const frame = html<HTMLCanvasElement>(`<canvas class="pickframe" hidden></canvas>`);
    Object.assign(frame.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` });
    stage.insertBefore(frame, canvas);
    let shown: { canvas: HTMLCanvasElement; t: number } | null = null;
    let pickT = analysis ? Math.max(lo(), analysis.path.t0 - 0.25) : Math.min(hi(), Math.max(lo(), video.currentTime));
    let wanted: number | null = null;
    let decoding = false;
    const showAt = (t: number) => {
      pickT = t;
      video.currentTime = t;
      wanted = t;
      if (decoding || !src) return;
      decoding = true;
      void (async () => {
        while (wanted !== null && picking && src) {
          const t1 = wanted;
          wanted = null;
          try {
            const s = await src.still(t1, 1280);
            if (s && picking) {
              shown = s;
              frame.width = s.canvas.width;
              frame.height = s.canvas.height;
              (frame.getContext('2d') as CanvasRenderingContext2D).drawImage(s.canvas, 0, 0);
              frame.hidden = false;
            }
          } catch {
            /* the player underneath remains */
          }
        }
        decoding = false;
      })();
    };
    const place = () => {
      const f = along(pickT);
      fill.style.width = `${f * 100}%`;
      knob.style.left = `${f * 100}%`;
    };
    showAt(pickT);
    place();
    let drag = false;
    const seek = (e: PointerEvent) => {
      const r = scrub.getBoundingClientRect();
      showAt(lo() + Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * (hi() - lo()));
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
      frame.remove();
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
      const source = shown ? shown.canvas : video;
      const vw = shown ? shown.canvas.width : video.videoWidth;
      const vh = shown ? shown.canvas.height : video.videoHeight;
      const sx = ((px - box.x) / box.w) * vw;
      const sy = ((py - box.y) / box.h) * vh;
      const span = (132 / 4 / box.w) * vw;
      lctx.fillStyle = '#000';
      lctx.fillRect(0, 0, 264, 264);
      lctx.imageSmoothingEnabled = false;
      try {
        lctx.drawImage(source, sx - span / 2, sy - span / 2, span, span, 0, 0, 264, 264);
      } catch {
        /* frame not ready */
      }
      lctx.strokeStyle = '#F0442A';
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
      const t = shown ? shown.t : pickT;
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
      clearInterval(stallWatch);
      clearTimeout(noticeTimer);
      abort.abort();
      cancelAnimationFrame(raf);
      ro.disconnect();
      video.removeEventListener('seeked', onSeeked);
      releaseVideo(video);
      URL.revokeObjectURL(url);
      // The decoder is released once the last save, which may still need a frame, is through.
      const used = src;
      void saving.finally(() => used?.dispose());
    },
  };
}

