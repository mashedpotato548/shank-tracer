/**
 * The player's saved edits, kept on the device (IndexedDB). Three stores share an id: a light
 * record for the gallery, the analysis with the corrections made to it, and the clip itself.
 */
import type { Analysis, ClipRange } from '../core/analyze';
import type { Adjust } from '../core/tracer';
import type { Club } from '../core/track';
import type { TracerStyle } from '../render/tracer';

export interface EditMeta {
  id: string;
  created: number;
  updated: number;
  /** Size of the clip kept with the edit. */
  bytes: number;
  apex: number;
  flightTime: number;
  /** A still of the clip with the line drawn on it. */
  thumb: Blob | null;
}

export interface EditData {
  analysis: Analysis;
  adjust: Adjust;
  style: TracerStyle;
  club: Club;
  /** The part of the clip that was kept, when it was shortened before the analysis. */
  range?: ClipRange | null;
}

export interface EditSummary {
  apex: number;
  flightTime: number;
  thumb: Blob | null;
}

interface ClipRow {
  id: string;
  blob?: Blob;
  buffer?: ArrayBuffer;
  type: string;
}

const NAME = 'shank-tracer';
const STORES = ['edits', 'data', 'clips'] as const;
type Store = (typeof STORES)[number];

let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (opening) return opening;
  opening = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('no storage'));
      return;
    }
    const req = indexedDB.open(NAME, 1);
    req.onupgradeneeded = () => {
      for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('storage unavailable'));
    req.onblocked = () => reject(new Error('storage blocked'));
  });
  opening.catch(() => (opening = null));
  return opening;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('storage error'));
    tx.onabort = () => reject(tx.error ?? new Error('storage aborted'));
  });
}

function ask<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('storage error'));
  });
}

async function read<T>(store: Store, id?: string): Promise<T> {
  const db = await open();
  const os = db.transaction(store, 'readonly').objectStore(store);
  return ask(id === undefined ? os.getAll() : os.get(id)) as Promise<T>;
}

/** What is stored must be plain data: the diagnostics hook of the tracker is a function. */
function plain(data: EditData): EditData {
  return { ...data, analysis: { ...data.analysis, input: { ...data.analysis.input, debug: undefined } } };
}

/** Every edit, newest first. */
export async function listEdits(): Promise<EditMeta[]> {
  const all = await read<EditMeta[]>('edits');
  return all.sort((a, b) => b.created - a.created);
}

export async function createEdit(clip: Blob, data: EditData, summary: EditSummary): Promise<string> {
  const db = await open();
  // Asked once: tells the browser these are the player's own files, not a cache it may clear.
  void navigator.storage?.persist?.().catch(() => false);
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const now = Date.now();
  const meta: EditMeta = { id, created: now, updated: now, bytes: clip.size, ...summary };
  const write = async (row: ClipRow) => {
    const tx = db.transaction(STORES as unknown as string[], 'readwrite');
    tx.objectStore('edits').put(meta);
    tx.objectStore('data').put({ id, ...plain(data) });
    tx.objectStore('clips').put(row);
    await done(tx);
  };
  try {
    await write({ id, blob: clip, type: clip.type });
  } catch (err) {
    // Some browsers refuse files in the database but take their bytes.
    if ((err as { name?: string } | null)?.name === 'QuotaExceededError') throw err;
    await write({ id, buffer: await clip.arrayBuffer(), type: clip.type });
  }
  return id;
}

export async function updateEdit(id: string, data: EditData, summary: EditSummary): Promise<void> {
  const db = await open();
  const tx = db.transaction(['edits', 'data'], 'readwrite');
  const edits = tx.objectStore('edits');
  const req = edits.get(id);
  req.onsuccess = () => {
    const meta = req.result as EditMeta | undefined;
    if (!meta) return;
    edits.put({ ...meta, ...summary, thumb: summary.thumb ?? meta.thumb, updated: Date.now() });
    tx.objectStore('data').put({ id, ...plain(data) });
  };
  await done(tx);
}

export async function loadEdit(id: string): Promise<{ clip: Blob; data: EditData } | null> {
  const [row, data] = await Promise.all([read<ClipRow | undefined>('clips', id), read<(EditData & { id: string }) | undefined>('data', id)]);
  if (!row || !data) return null;
  const clip = row.blob ?? new Blob([row.buffer ?? new ArrayBuffer(0)], { type: row.type });
  return { clip, data };
}

export async function deleteEdit(id: string): Promise<void> {
  const db = await open();
  const tx = db.transaction(STORES as unknown as string[], 'readwrite');
  for (const s of STORES) tx.objectStore(s).delete(id);
  await done(tx);
}
