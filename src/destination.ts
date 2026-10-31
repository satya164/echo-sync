import { createStore, get, set } from 'idb-keyval';
import * as v from 'valibot';
import { readFile, textSource, writeFile } from './file-system.js';
import { idFileName } from './player.js';

export const storageSupported =
  typeof window.showDirectoryPicker === 'function';

const store = createStore('echo-sync', 'settings');
const idSchema = v.pipe(v.string(), v.uuid());
// The class only exists on secure pages. We check it inside the callback so
// we can still load the page and show its message over plain HTTP.
const handleSchema = v.custom<FileSystemDirectoryHandle>(
  (value) => value instanceof FileSystemDirectoryHandle
);

// We remember only the folder. Before a check, it's fine to have a different
// drive at that path because we check against that drive's own sync record.
export async function restoreDestination() {
  if (!storageSupported) {
    return null;
  }

  const saved = await get<unknown>('destination', store);

  return v.is(handleSchema, saved) ? saved : null;
}

export async function rememberDestination(handle: FileSystemDirectoryHandle) {
  await set('destination', handle, store);
}

export async function grantAccess(handle: FileSystemDirectoryHandle) {
  if ((await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') {
    throw new Error(
      'Allow read and write access to the selected folder to continue.'
    );
  }
}

export async function readId(handle: FileSystemDirectoryHandle) {
  const file = await readFile(handle, idFileName);

  // If the page closes during the first write, the ID file may be left empty.
  if (!file || file.size === 0) {
    return null;
  }

  const value = file.size < 128 ? (await file.text()).trim() : '';

  if (!v.is(idSchema, value)) {
    throw new Error('The Echo Sync ID file in the destination is invalid.');
  }

  return value;
}

// A folder handle refers to a path like /Volumes/NANO, where another drive with
// the same name could be mounted. We stop if the ID file differs from the one
// found during the check. That way, we can't remove files on one drive with a
// plan made for another.
export async function assertId(
  handle: FileSystemDirectoryHandle,
  id: string | null
) {
  if ((await readId(handle)) !== id) {
    throw new Error('The destination changed. Check it again.');
  }
}

export async function createId(
  handle: FileSystemDirectoryHandle,
  signal: AbortSignal
) {
  const id = crypto.randomUUID();

  await writeFile(
    handle,
    idFileName,
    await readFile(handle, idFileName),
    textSource(id + '\n'),
    signal
  );

  return id;
}
