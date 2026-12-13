// The models kept in the origin private file system, as the page sees them; the worker writes them.

import { MODELS } from './models';
import { MODEL_DIR, VERIFIED } from './worker/protocol';

export interface StoredModel {
  file: string;
  size: number;
  /** Whether the whole file is there and matched its checksum. */
  verified: boolean;
}

export const hasOpfs = () => typeof navigator.storage?.getDirectory === 'function';

async function dir(): Promise<FileSystemDirectoryHandle | null> {
  if (!hasOpfs()) return null;
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(MODEL_DIR, { create: true });
  } catch {
    return null;
  }
}

/** The catalogue's models found in storage, by file name. */
export async function storedModels(): Promise<Map<string, StoredModel>> {
  const found = new Map<string, StoredModel>();
  const d = await dir();
  if (!d) return found;
  for (const entry of MODELS) {
    try {
      const file = await (await d.getFileHandle(entry.file)).getFile();
      let verified = false;
      try {
        const marker = await (await d.getFileHandle(entry.file + VERIFIED)).getFile();
        verified = (await marker.text()).trim() === entry.sha256 && file.size === entry.size;
      } catch {
        verified = false;
      }
      if (file.size > 0) found.set(entry.file, { file: entry.file, size: file.size, verified });
    } catch {
      // Not stored.
    }
  }
  return found;
}

/** Deletes a model; throws a NoModificationAllowedError while another tab or window downloads or holds it. */
export async function removeModel(file: string): Promise<void> {
  const d = await dir();
  if (!d) return;
  // The file first: where it cannot go, the marker that says it is whole stays, rather than its being checked again.
  await d.removeEntry(file).catch((e: unknown) => {
    if (!(e instanceof DOMException && e.name === 'NotFoundError')) throw e;
  });
  await d.removeEntry(file + VERIFIED).catch(() => undefined);
}

export async function estimate(): Promise<{ usage: number; quota: number } | null> {
  try {
    const e = await navigator.storage?.estimate?.();
    return e && typeof e.quota === 'number' ? { usage: e.usage ?? 0, quota: e.quota } : null;
  } catch {
    return null;
  }
}

/** Asks the browser to keep the site's storage; false if it may still evict it. */
export async function persist(): Promise<boolean> {
  try {
    if (!navigator.storage?.persist) return false;
    if (await navigator.storage.persisted?.()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
