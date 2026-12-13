import { listEdits } from '../store/library';
import { $, html, type View } from './dom';
import { HUES, PAPER, WALL, cellsSvg, markSvg, ringsSvg, wavesPath } from './opart';

export interface HomeActions {
  onFile: (file: Blob) => void;
  onCapture: () => void;
  onLibrary: () => void;
}

export function homeView(actions: HomeActions): View {
  const el = html(`
    <main class="view home">
      <div class="home__print" aria-hidden="true">
        <svg viewBox="0 0 400 300" preserveAspectRatio="xMidYMid slice"><path data-waves /></svg>
        <span class="wordmark wordmark--ghost">Shank<br />Tracer</span>
      </div>
      <div class="home__side"><span class="home__mark">${markSvg(PAPER, WALL)}</span><span class="label">Golf · Traceur de vol · v${__VERSION__.split('.').slice(0, 2).join('.')}</span></div>
      <h1 class="wordmark">Shank<br />Tracer</h1>
      <p class="home__lede">Le vol de votre balle, dessiné sur votre vidéo. Même quand elle part à droite.</p>
      <nav class="menu">
        <button class="tile" data-act="capture">
          <span class="tile__art">${ringsSvg(8, HUES.red)}</span>
          <span class="tile__num">01</span><span class="tile__title">Filmer</span>
          <span class="tile__hint label">Caméra de l'iPhone</span>
        </button>
        <button class="tile" data-act="import">
          <span class="tile__art">${cellsSvg()}</span>
          <span class="tile__num">02</span><span class="tile__title">Importer</span>
          <span class="tile__hint label">Photothèque · Fichiers</span>
        </button>
      </nav>
      <button class="cta shelf" data-act="library" hidden><span>Mes tracés</span><b data-count></b><i>→</i></button>
      <footer class="home__foot">
        <span class="label">Derrière le joueur</span>
        <span class="label">Téléphone immobile</span>
      </footer>
      <input type="file" accept="video/*" hidden />
    </main>`);
  // The stripes drift slowly: the sheet never quite sits still, as the eye expects of it.
  const waves = $<SVGPathElement>(el, '[data-waves]');
  const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  let raf = 0;
  let last = 0;
  const frame = (now: number) => {
    raf = requestAnimationFrame(frame);
    if (now - last < 33) return;
    last = now;
    waves.setAttribute('d', wavesPath(400, 300, now / 2600));
  };
  waves.setAttribute('d', wavesPath(400, 300, 0.6));
  if (!still) raf = requestAnimationFrame(frame);
  // The shelf of saved edits takes the place of the footer once there is something on it.
  const shelf = $<HTMLButtonElement>(el, '[data-act="library"]');
  shelf.addEventListener('click', actions.onLibrary);
  listEdits()
    .then((edits) => {
      if (!edits.length) return;
      $(shelf, '[data-count]').textContent = String(edits.length).padStart(2, '0');
      shelf.hidden = false;
      $(el, '.home__foot').hidden = true;
    })
    .catch(() => {});
  const input = $<HTMLInputElement>(el, 'input');
  $(el, '[data-act="import"]').addEventListener('click', () => input.click());
  $(el, '[data-act="capture"]').addEventListener('click', actions.onCapture);
  input.addEventListener('change', () => {
    const f = input.files?.[0];
    input.value = '';
    if (f) actions.onFile(f);
  });
  return { el, destroy: () => cancelAnimationFrame(raf) };
}
