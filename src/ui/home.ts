import { $, MARK, html, type View } from './dom';

export interface HomeActions {
  onFile: (file: Blob) => void;
  onCapture: () => void;
}

export function homeView(actions: HomeActions): View {
  const el = html(`
    <main class="view home">
      <header class="home__top">
        <span class="home__mark">${MARK}</span>
        <span class="label">Golf · Traceur de vol</span>
      </header>
      <section class="home__hero">
        <svg class="home__arc" viewBox="0 0 400 520" preserveAspectRatio="none" aria-hidden="true">
          <path pathLength="1" d="M 96 508 C 128 300, 214 96, 404 52" vector-effect="non-scaling-stroke"/>
          <circle cx="96" cy="508" r="3.2"/>
        </svg>
        <h1 class="wordmark"><em>Shank</em><span>Tracer</span></h1>
        <p class="home__lede">Le vol de votre balle, dessiné sur votre vidéo. Même quand elle part à droite.</p>
      </section>
      <nav class="menu">
        <button class="menu__item" data-act="capture">
          <span class="menu__num">01</span><span class="menu__title">Filmer un swing</span><span class="menu__go">→</span>
          <span class="menu__hint label">Caméra · tracé dès l'arrêt</span>
        </button>
        <button class="menu__item" data-act="import">
          <span class="menu__num">02</span><span class="menu__title">Importer une vidéo</span><span class="menu__go">→</span>
          <span class="menu__hint label">Photothèque · Fichiers</span>
        </button>
      </nav>
      <footer class="home__foot">
        <span class="label">Derrière le joueur, dans l'axe</span>
        <span class="label">Téléphone immobile</span>
      </footer>
      <input type="file" accept="video/*" hidden />
    </main>`);
  const input = $<HTMLInputElement>(el, 'input');
  $(el, '[data-act="import"]').addEventListener('click', () => input.click());
  $(el, '[data-act="capture"]').addEventListener('click', actions.onCapture);
  input.addEventListener('change', () => {
    const f = input.files?.[0];
    input.value = '';
    if (f) actions.onFile(f);
  });
  return { el };
}
