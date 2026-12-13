/** Minimal DOM helpers: the app is small enough not to need a framework. */
export function html<T extends HTMLElement = HTMLElement>(markup: string): T {
  const t = document.createElement('template');
  t.innerHTML = markup.trim();
  return t.content.firstElementChild as T;
}

export function $<T extends Element = HTMLElement>(root: ParentNode, selector: string): T {
  const e = root.querySelector(selector);
  if (!e) throw new Error(`Missing element ${selector}`);
  return e as T;
}

export interface View {
  el: HTMLElement;
  destroy?: () => void;
}

/** French number formatting with a fixed number of decimals. */
export function fr(v: number, digits = 0): string {
  return v.toLocaleString('fr-FR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function clock(seconds: number): string {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}
