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

  const fail = (title: string, text: string) => {
    hint.innerHTML = `${title}<small>${text}</small>`;
    hint.hidden = false;
    rec.disabled = true;
    rec.style.opacity = '0.3';
  };

  (async () => {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      fail('Caméra indisponible.', "Filmez avec l'appareil photo de l'iPhone, puis importez la vidéo.");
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
    } catch {
      fail('Accès à la caméra refusé.', "Autorisez la caméra et le micro pour ce site dans Réglages, ou importez une vidéo déjà filmée.");
    }
  })();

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
