/** The gallery of saved edits: a wall of stills, newest first. */
import { deleteEdit, listEdits, type EditMeta } from '../store/library';
import { $, fr, html, type View } from './dom';
import { holeSvg } from './opart';

export interface LibraryActions {
  onOpen: (id: string) => void;
  onBack: () => void;
}

const day = (ms: number): string => {
  const d = new Date(ms);
  return `${d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })} · ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`.replace('.', '');
};

export function libraryView(actions: LibraryActions): View {
  const el = html(`
    <main class="view lib">
      <header class="topbar">
        <button class="topbar__back">Retour</button>
        <span class="topbar__title" data-count>Mes tracés</span>
      </header>
      <div class="lib__scroll">
        <h1 class="lib__title">Mes<br />tracés</h1>
        <p class="lib__note" data-note></p>
        <div class="hole" aria-hidden="true">${holeSvg()}</div>
        <div class="lib__grid"></div>
      </div>
    </main>`);
  const grid = $(el, '.lib__grid');
  const note = $(el, '[data-note]');
  const count = $(el, '[data-count]');
  const urls: string[] = [];
  let closed = false;

  const summary = (edits: EditMeta[]) => {
    const n = edits.length;
    count.textContent = n ? `${n} tracé${n > 1 ? 's' : ''}` : 'Mes tracés';
    const mb = edits.reduce((s, e) => s + e.bytes, 0) / 1e6;
    note.textContent = n
      ? `Enregistrés sur cet iPhone, vidéo comprise · ${fr(mb, mb < 10 ? 1 : 0)} Mo. Touchez un tracé pour le rouvrir et le modifier.`
      : 'Aucun tracé pour l’instant. Chaque vidéo analysée est enregistrée ici, avec vos corrections.';
  };

  const fill = (edits: EditMeta[]) => {
    summary(edits);
    grid.replaceChildren();
    edits.forEach((e, i) => {
      const card = html(`
        <article class="card">
          <button class="card__open" aria-label="Ouvrir le tracé">
            <span class="card__num pennant">${String(edits.length - i).padStart(2, '0')}</span>
          </button>
          <div class="card__meta">
            <b>${day(e.created)}</b>
            <span class="label">${fr(e.flightTime, 1)} s de vol</span>
          </div>
          <button class="card__del">Supprimer</button>
        </article>`);
      const openBtn = $(card, '.card__open');
      if (e.thumb) {
        const url = URL.createObjectURL(e.thumb);
        urls.push(url);
        const img = document.createElement('img');
        img.alt = '';
        img.src = url;
        openBtn.prepend(img);
      }
      openBtn.addEventListener('click', () => actions.onOpen(e.id));
      // Deleting takes two taps: the first one only asks.
      const del = $<HTMLButtonElement>(card, '.card__del');
      let armed = 0;
      del.addEventListener('click', () => {
        if (!armed) {
          del.textContent = 'Confirmer ?';
          del.classList.add('is-armed');
          armed = window.setTimeout(() => {
            armed = 0;
            del.textContent = 'Supprimer';
            del.classList.remove('is-armed');
          }, 3000);
          return;
        }
        clearTimeout(armed);
        del.disabled = true;
        void deleteEdit(e.id)
          .then(listEdits)
          .then((next) => !closed && fill(next))
          .catch(() => (del.disabled = false));
      });
      grid.append(card);
    });
  };

  listEdits()
    .then((edits) => !closed && fill(edits))
    .catch(() => {
      note.textContent = 'Le stockage de cet appareil n’est pas disponible : les tracés ne peuvent pas être enregistrés.';
    });
  $(el, '.topbar__back').addEventListener('click', actions.onBack);
  return {
    el,
    destroy: () => {
      closed = true;
      urls.forEach((u) => URL.revokeObjectURL(u));
    },
  };
}
