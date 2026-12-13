// The voices and the generated speech, kept in IndexedDB. Each call opens its own transaction; a failure (a browser
// without IndexedDB, a private window) leaves the app working without the store.

export interface VoiceRecord {
  id?: number;
  name: string;
  created: number;
  /**
   * latent: a reference's codec latent [length, 32]; speaker: a speaker condition [length, 768]; audio: a recording
   * not yet encoded (mono at `rate`), encoded once a model is open.
   */
  kind: 'latent' | 'speaker' | 'audio';
  data: Float32Array;
  length: number;
  /** The SHA-256 of the codec that made a latent. */
  codec?: string;
  rate?: number;
  normalized?: boolean;
  lufs?: number;
  /** The recordings' lengths and sample rates, as a voice file records them. */
  seconds?: number[];
  rates?: number[];
}

export interface HistoryRecord {
  id?: number;
  created: number;
  text: string;
  seconds: number;
  wav: Blob;
  model: string;
  seed: number;
}

const NAME = 'irodori';
const VERSION = 1;
let database: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable'));
      return;
    }
    const req = indexedDB.open(NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('voices')) db.createObjectStore('voices', { keyPath: 'id', autoIncrement: true });
      if (!db.objectStoreNames.contains('history')) db.createObjectStore('history', { keyPath: 'id', autoIncrement: true });
    };
    req.onsuccess = () => {
      const db = req.result;
      // A later version opened in another tab waits for every connection to close; this one closes, and the next call
      // opens it again.
      db.onversionchange = () => {
        db.close();
        database = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('IndexedDB failed'));
    req.onblocked = () => reject(new Error('IndexedDB is blocked'));
  });
  database.catch(() => {
    database = null;
  });
  return database;
}

async function run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error ?? req.error ?? new Error('IndexedDB failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB aborted'));
  });
}

export const voicesStore = {
  all: () => run<VoiceRecord[]>('voices', 'readonly', (s) => s.getAll() as IDBRequest<VoiceRecord[]>),
  put: (v: VoiceRecord) => run<IDBValidKey>('voices', 'readwrite', (s) => s.put(v)).then((k) => Number(k)),
  remove: (id: number) => run('voices', 'readwrite', (s) => s.delete(id)),
};

export const historyStore = {
  all: () => run<HistoryRecord[]>('history', 'readonly', (s) => s.getAll() as IDBRequest<HistoryRecord[]>),
  add: (h: HistoryRecord) => run<IDBValidKey>('history', 'readwrite', (s) => s.add(h)).then((k) => Number(k)),
  remove: (id: number) => run('history', 'readwrite', (s) => s.delete(id)),
  clear: () => run('history', 'readwrite', (s) => s.clear()),
};
