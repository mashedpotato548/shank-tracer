import { $, clock, html, type View } from './dom';

export interface CaptureActions {
  onDone: (clip: Blob) => void;
  onBack: () => void;
}

/** In-app camera: records the swing and hands the clip straight to the analysis. */
export function captureView(actions: CaptureActions): View {
  const el = html(`
    <main class="view cam">
      <div class="stage"><video playsinline muted autoplay></video></div>
      <div class="cam__guide"><i class="cam__ball"></i></div>
      <header class="topbar">
        <button class="topbar__back">Retour</button>
        <span class="topbar__title" data-meta>Caméra</span>
      </header>
      <p class="hint" data-hint>Cadrez la balle dans le cercle.<small>Posez le téléphone derrière le joueur, face à la cible. Gardez le son&nbsp;: le bruit de l'impact sert à caler le tracé.</small></p>
      <footer class="cam__bar">
        <span class="cam__time" data-time>00:00</span>
        <button class="rec" aria-label="Enregistrer"><i></i></button>
        <span class="cam__meta label" data-res></span>
      </footer>
    </main>`);
  const video = $<HTMLVideoElement>(el, 'video');
  const rec = $<HTMLButtonElement>(el, '.rec');
  const time = $(el, '[data-time]');
  const hint = $(el, '[data-hint]');
  let stream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let chunks: Blob[] = [];
  let started = 0;
  let timer = 0;
  let closed = false;

  const stop = () => {
    closed = true;
    clearInterval(timer);
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
  };

  // Without the camera the screen says why, and offers the two ways out: asking again, or
  // filming with the phone's own camera and bringing the clip in.
  const picker = html<HTMLInputElement>(`<input type="file" accept="video/*" hidden>`);
  picker.addEventListener('change', () => {
    const file = picker.files?.[0];
    if (!file) return;
    stop();
    actions.onDone(file);
  });
  el.append(picker);
  let notice: HTMLElement | null = null;
  const fail = (title: string, text: string, retry: boolean) => {
    notice?.remove();
    notice = html(`<section class="veil"><span class="label">Caméra</span><h2>${title}</h2><p>${text}</p></section>`);
    const button = (label: string, quiet: boolean, act: () => void) => {
      const b = html<HTMLButtonElement>(`<button class="cta${quiet ? ' is-quiet' : ''}"><span>${label}</span>${quiet ? '' : '<i>→</i>'}</button>`);
      b.addEventListener('click', act);
      notice?.append(b);
    };
    if (retry) button('Réessayer', false, () => void start());
    button('Importer ou filmer avec iOS', retry, () => picker.click());
    button('Retour', true, () => {
      stop();
      actions.onBack();
    });
    el.append(notice);
  };

  const start = async () => {
    notice?.remove();
    notice = null;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      fail('Caméra indisponible', "Cette version d'iOS ne permet pas de filmer depuis l'application. Filmez avec l'appareil photo de l'iPhone, puis importez la vidéo.", false);
      return;
    }
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } },
        // Untouched sound: the processing meant for voice calls would soften the click of the strike.
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      if (closed) {
        s.getTracks().forEach((t) => t.stop());
        return;
      }
      stream = s;
      video.srcObject = s;
      const st = s.getVideoTracks()[0]?.getSettings();
      if (st?.width && st.height) $(el, '[data-res]').textContent = `${Math.min(st.width, st.height)}p · ${Math.round(st.frameRate ?? 30)} i/s`;
    } catch (err) {
      if (closed) return;
      const name = (err as { name?: string } | null)?.name ?? '';
      if (name === 'NotAllowedError' || name === 'SecurityError')
        fail(
          'Accès refusé',
          'Touchez « Réessayer », puis « Autoriser » quand iOS demande la caméra et le micro. Si rien n’est demandé, fermez complètement l’application et rouvrez-la, et vérifiez dans Réglages → Apps → Safari que Caméra et Micro ne sont pas sur « Refuser ».',
          true,
        );
      else if (name === 'NotFoundError' || name === 'OverconstrainedError') fail('Caméra introuvable', 'Aucune caméra arrière n’a répondu. Filmez avec l’appareil photo de l’iPhone, puis importez la vidéo.', true);
      else if (name === 'NotReadableError' || name === 'AbortError')
        fail('Caméra occupée', 'Une autre application utilise peut-être la caméra (appel, FaceTime, enregistrement). Fermez-la puis réessayez.', true);
      else fail('Caméra indisponible', 'La caméra n’a pas pu démarrer. Réessayez, ou filmez avec l’appareil photo de l’iPhone puis importez la vidéo.', true);
    }
  };
  void start();

  rec.addEventListener('click', () => {
    if (!stream) return;
    if (recorder) {
      recorder.stop();
      return;
    }
    const type = ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
    chunks = [];
    recorder = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 24_000_000 });
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    recorder.onstop = () => {
      const clip = new Blob(chunks, { type: recorder?.mimeType || type || 'video/mp4' });
      stop();
      actions.onDone(clip);
    };
    recorder.start();
    started = performance.now();
    rec.classList.add('is-on');
    hint.hidden = true;
    timer = window.setInterval(() => (time.textContent = clock((performance.now() - started) / 1000)), 250);
  });
  $(el, '.topbar__back').addEventListener('click', () => {
    if (recorder && recorder.state !== 'inactive') {
      recorder.onstop = null;
      recorder.stop();
    }
    stop();
    actions.onBack();
  });
  return { el, destroy: stop };
}
