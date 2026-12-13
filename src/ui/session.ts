/** One clip, from analysis to the finished tracer: progress, player, adjustments, export. */
import { AnalysisError, analyze, refit, type Analysis, type Stage } from '../core/analyze';
import { buildPath, NO_ADJUST, type Adjust, type TracePath } from '../core/tracer';
import type { Club } from '../core/track';
import { DEFAULT_STYLE, TRACER_COLORS, drawTracer, type TracerStyle } from '../render/tracer';
import { exportVideo } from '../video/export';
import { VideoFileSource } from '../video/source';
import { $, fr, html, type View } from './dom';

export interface SessionActions {
  onBack: () => void;
}

const STAGES: Record<Stage, { n: string; title: string; note: string }> = {
  swing: { n: '01', title: 'Lecture du swing', note: "Recherche de l'instant de l'impact, au son et à l'image." },
  ball: { n: '02', title: 'Recherche de la balle', note: 'Repérage de la balle au sol avant la frappe.' },
  flight: { n: '03', title: 'Suivi du vol', note: 'La balle est suivie image par image aussi longtemps qu’elle reste visible.' },
  model: { n: '04', title: 'Modélisation', note: 'Vitesse, angle et effet sont déduits du vol observé pour prolonger la trajectoire.' },
};

const PLAY = '<svg viewBox="0 0 20 20"><path d="M5 2.5v15l13-7.5z"/></svg>';
const PAUSE = '<svg viewBox="0 0 20 20"><path d="M4 2.5h4v15H4zM12 2.5h4v15h-4z"/></svg>';

type RVFC = (cb: (now: number, meta: { mediaTime: number }) => void) => number;

export function sessionView(clip: Blob, actions: SessionActions): View {
  const el = html(`
    <main class="view">
      <div class="stage"><video playsinline preload="auto"></video><canvas></canvas><div class="tap"></div></div>
      <header class="topbar">
        <button class="topbar__back">Retour</button>
        <span class="topbar__title">Shank Tracer</span>
      </header>
      <section class="scan">
        <div class="scan__disc" aria-hidden="true"><i></i></div>
        <div class="scan__step"><span class="label" data-step>01 / 04</span><span class="pct"><b data-pct>0</b>%</span></div>
        <h2 class="scan__title" data-title>Ouverture</h2>
        <div class="hair"><i data-bar></i></div>
        <p class="scan__note" data-note>Préparation de la vidéo.</p>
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
  let adjust: Adjust = { ...NO_ADJUST };
  let club: Club = 'auto';
  const style: TracerStyle = { ...DEFAULT_STYLE };
  let abort = new AbortController();
  let disposed = false;
  let frameTime = 0;
  let horizonGuide: number | null = null;
  // Where the video sits inside the stage (CSS pixels).
  const box = { x: 0, y: 0, w: 1, h: 1 };
  let sheet: HTMLElement | null = null;
  let bigPlay: HTMLElement | null = null;
  let overlay: HTMLElement | null = null;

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

  // ───────── Analysis ─────────

  const scan = $(el, '.scan');
  const setStage = (stg: Stage, f: number) => {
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
    video.pause();
    try {
      if (!src) {
        src = await VideoFileSource.open(clip);
        layout();
      }
      const result = await analyze(src, { onProgress: setStage, signal, manualBall: manual, club });
      if (disposed || signal.aborted) return;
      analysis = result;
      (window as unknown as { __analysis?: Analysis }).__analysis = result;
      adjust = { ...NO_ADJUST };
      path = result.path;
      scan.hidden = true;
      showResult();
    } catch (err) {
      if (disposed || signal.aborted) return;
      scan.hidden = true;
      const code = err instanceof AnalysisError ? err.code : 'other';
      if (code === 'aborted') return;
      const pick = { text: 'Désigner la balle', act: () => startPick() };
      const other = { text: 'Choisir une autre vidéo', quiet: true, act: actions.onBack };
      if (code === 'no-ball') veil('Analyse', 'Balle introuvable', 'La balle n’a pas été repérée au sol avant la frappe. Montrez-la sur l’image et l’analyse repart de là.', [pick, other]);
      else if (code === 'no-impact') veil('Analyse', 'Impact introuvable', 'Le moment de la frappe n’a pas été trouvé. Placez la vidéo juste avant l’impact et touchez la balle.', [pick, other]);
      else if (code === 'no-flight')
        veil('Analyse', 'Vol introuvable', 'La balle a été trouvée, mais pas son départ : trop petite, trop floue ou cachée. Vous pouvez la désigner vous-même et réessayer.', [pick, other]);
      else veil('Vidéo', 'Lecture impossible', err instanceof Error ? err.message : 'Ce fichier ne peut pas être lu sur cet appareil.', [{ text: 'Choisir une autre vidéo', act: actions.onBack }]);
    }
  };

  // ───────── Result ─────────

  const rebuild = () => {
    if (!analysis) return;
    path = buildPath(analysis.track, analysis.width, analysis.height, adjust);
    draw();
    fillStats();
  };

  let fillStats = () => {};

  const showResult = () => {
    if (!analysis || !path) return;
    sheet?.remove();
    bigPlay?.remove();
    const a = analysis;
    sheet = html(`
      <section class="sheet">
        <button class="bigplay" aria-label="Lire">${PLAY}</button>
        <div class="stats">
          <div class="stat"><b data-s="carry"></b><span class="label">Portée</span></div>
          <div class="stat"><b data-s="apex"></b><span class="label">Hauteur</span></div>
          <div class="stat"><b data-s="speed"></b><span class="label">Vitesse</span></div>
          <div class="stat"><b data-s="time"></b><span class="label">Vol</span></div>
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
    const duration = () => (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : (src?.duration ?? 1));

    fillStats = () => {
      if (!path || !sheet) return;
      const st = path.stats;
      const set = (k: string, v: string, unit: string) => ($(sheet as HTMLElement, `[data-s="${k}"]`).innerHTML = `${v}<small>${unit}</small>`);
      set('carry', fr(st.carry), 'm');
      set('apex', fr(st.apex), 'm');
      set('speed', fr(path.launch.speed * 3.6), 'km/h');
      set('time', fr(st.flightTime, 1), 's');
      const seen = Math.max(0, path.seenUntil - path.t0);
      const cut = path.tEnd > duration() + 0.05;
      $(sheet as HTMLElement, '[data-caption]').textContent =
        `Balle suivie ${fr(seen, 2)} s · suite calculée` + (cut ? ' · la vidéo s’arrête avant la chute' : '');
      impact.style.left = `${(path.t0 / duration()) * 100}%`;
    };
    fillStats();

    let scrubbing = false;
    syncTransport = () => {
      if (!sheet) return;
      const f = Math.min(1, Math.max(0, (scrubbing ? video.currentTime : frameTime || video.currentTime) / duration()));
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
      if (video.ended || video.currentTime >= duration() - 0.05 || video.currentTime > path.tEnd + 0.4) video.currentTime = Math.max(0, path.t0 - 1.6);
      void video.play().catch(() => {});
    };
    const toggle = () => (video.paused || video.ended ? play() : video.pause());
    playBtn.addEventListener('click', toggle);
    big.addEventListener('click', toggle);
    tap.onclick = () => {
      if (picking) return;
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
      video.currentTime = f * duration();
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
        });
        row.append(b);
      }
      return p;
    };

    const tunePanel = () => {
      const hz = analysis?.horizon ?? a.height * 0.45;
      const p = html(`
        <div class="panel">
          <div class="seg"><span class="label">Club</span>
            <button data-club="auto">Auto</button><button data-club="driver">Bois</button><button data-club="iron">Fer</button></div>
          <label class="slider"><span class="label">Hauteur</span><input type="range" data-k="height" min="60" max="160" step="1" value="${Math.round(adjust.height * 100)}"><output></output></label>
          <label class="slider"><span class="label">Courbe</span><input type="range" data-k="curve" min="-30" max="30" step="1" value="${Math.round(adjust.curve)}"><output></output></label>
          <label class="slider"><span class="label">Horizon</span><input type="range" data-k="horizon" min="${Math.round(a.height * 0.08)}" max="${Math.round(a.height * 0.85)}" step="1" value="${Math.round(hz)}"><output></output></label>
          <div class="panel__foot"><button data-reset>Réinitialiser</button></div>
        </div>`);
      const outs = () => {
        p.querySelectorAll<HTMLInputElement>('input').forEach((inp) => {
          const o = inp.nextElementSibling as HTMLElement;
          const v = Number(inp.value);
          o.textContent = inp.dataset.k === 'height' ? `${v} %` : inp.dataset.k === 'curve' ? (v === 0 ? '0' : v > 0 ? `D ${v}` : `G ${-v}`) : `${Math.round((v / a.height) * 100)} %`;
        });
        p.querySelectorAll<HTMLButtonElement>('[data-club]').forEach((b) => b.classList.toggle('is-on', b.dataset.club === club));
      };
      outs();
      const showEnd = () => {
        // Adjustments are judged on the whole flight: show it.
        if (path && frameTime < path.tEnd) {
          video.pause();
          frameTime = Math.min(duration(), path.tEnd + 0.01);
          video.currentTime = Math.min(duration() - 0.01, path.tEnd + 0.01);
        }
      };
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
        if (inp.dataset.k === 'height') adjust = { ...adjust, height: v / 100 };
        else if (inp.dataset.k === 'curve') adjust = { ...adjust, curve: v };
        else horizonGuide = v;
        outs();
        showEnd();
        if (inp.dataset.k === 'horizon') draw();
        else rebuild();
      });
      p.addEventListener('change', (e) => {
        const inp = e.target as HTMLInputElement;
        if (inp.dataset.k !== 'horizon') return;
        applyRefit({ horizon: Number(inp.value) });
        horizonGuide = null;
        draw();
      });
      p.querySelectorAll<HTMLButtonElement>('[data-club]').forEach((b) =>
        b.addEventListener('click', () => {
          club = b.dataset.club as Club;
          outs();
          showEnd();
          applyRefit({ club });
        }),
      );
      $(p, '[data-reset]').addEventListener('click', () => {
        adjust = { ...NO_ADJUST };
        p.querySelector<HTMLInputElement>('[data-k="height"]')!.value = '100';
        p.querySelector<HTMLInputElement>('[data-k="curve"]')!.value = '0';
        outs();
        rebuild();
      });
      return p;
    };

    // Start just before the strike; play if the browser lets us without a fresh tap.
    video.currentTime = Math.max(0, a.path.t0 - 1.6);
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
    const duration = () => (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : (src?.duration ?? 1));
    const place = () => {
      const f = video.currentTime / duration();
      fill.style.width = `${f * 100}%`;
      knob.style.left = `${f * 100}%`;
    };
    if (analysis) video.currentTime = Math.max(0, analysis.path.t0 - 0.25);
    place();
    let drag = false;
    const seek = (e: PointerEvent) => {
      const r = scrub.getBoundingClientRect();
      video.currentTime = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * duration();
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
      const out = await exportVideo(src, { path, analysis, style, signal: ctl.signal, onProgress: (f) => (fillBar.style.width = `${Math.round(f * 100)}%`) });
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
  void run();

  return {
    el,
    destroy: () => {
      disposed = true;
      abort.abort();
      cancelAnimationFrame(raf);
      ro.disconnect();
      video.removeEventListener('seeked', onSeeked);
      video.pause();
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
      src?.dispose();
    },
  };
}

