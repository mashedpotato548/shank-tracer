import { listEdits } from '../store/library';
import { $, html, type View } from './dom';
import { HUES, INK, PAPER, WALL, ballSvg, cellsSvg, holeSvg, markSvg, ringsSvg, wavesPath } from './opart';
import { pickVideo } from './pick';

export interface HomeActions {
  onFile: (file: Blob) => void;
  onCapture: () => void;
  onLibrary: () => void;
}

export function homeView(actions: HomeActions): View {
  const el = html(`
    <main class="view home">
      <div class="home__top">
        <div class="home__print" aria-hidden="true">
          <svg viewBox="0 0 400 300" preserveAspectRatio="xMidYMid slice"><path data-waves /></svg>
          <svg class="home__shot" viewBox="0 0 100 100" preserveAspectRatio="none">
            <path d="M0 100C14 46 52 6 100 0" stroke="${INK}" stroke-width="9" />
            <path d="M0 100C14 46 52 6 100 0" stroke="${HUES.red}" stroke-width="5" />
          </svg>
          <span class="home__tee"></span>
          <span class="home__ball">${ballSvg()}</span>
          <span class="wordmark wordmark--ghost">Shank<br />Tracer</span>
        </div>
        <div class="home__side">
          <span class="home__mark">${markSvg(PAPER, WALL)}</span>
          <span class="label">v${__VERSION__.split('.').slice(0, 2).join('.')} · Golf · Traceur de vol</span>
          <span class="pin" aria-hidden="true"><i class="pin__flag"></i><i class="pin__cup"></i></span>
        </div>
      </div>
      <h1 class="wordmark">Shank<br />Tracer</h1>
      <p class="home__lede">Le vol de votre balle, dessiné sur votre vidéo. Même quand elle part à droite.</p>
      <div class="hole" aria-hidden="true">${holeSvg()}</div>
      <nav class="menu">
        <button class="tile" data-act="capture">
          <span class="tile__art">${ringsSvg(8, HUES.red, true)}</span>
          <span class="tile__num">01</span><span class="tile__title">Filmer</span>
          <span class="tile__hint label">Caméra de l'iPhone</span>
        </button>
        <button class="tile" data-act="import">
          <span class="tile__art">${cellsSvg()}</span>
          <span class="tile__num">02</span><span class="tile__title">Importer</span>
          <span class="tile__hint label">Photothèque · Fichiers</span>
        </button>
      </nav>
      <button class="cta shelf" data-act="library" hidden><span>Mes tracés</span><b class="pennant" data-count></b><i>→</i></button>
      <footer class="home__foot">
        <span class="label">Derrière le joueur</span>
        <span class="label">Téléphone immobile</span>
      </footer>
      <p class="toast" data-toast hidden></p>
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
  const toast = $(el, '[data-toast]');
  $(el, '[data-act="import"]').addEventListener('click', () => {
    toast.hidden = true;
    pickVideo(actions.onFile, {
      onEmpty: () => {
        toast.classList.remove('is-waiting');
        toast.textContent = 'iOS a transmis une vidéo vide : elle est peut-être encore en cours de téléchargement depuis iCloud. Réessayez dans un instant.';
        toast.hidden = false;
      },
      onWait: (waiting) => {
        toast.classList.toggle('is-waiting', waiting);
        toast.textContent = 'iOS prépare la vidéo… L’analyse s’ouvrira dès qu’elle arrive. Une longue vidéo, ou une vidéo restée sur iCloud, peut demander une minute.';
        toast.hidden = !waiting;
      },
    });
  });
  $(el, '[data-act="capture"]').addEventListener('click', actions.onCapture);
  return { el, destroy: () => cancelAnimationFrame(raf) };
}
