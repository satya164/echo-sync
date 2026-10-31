import { isValidPath, pathKey } from './player.js';
import { mapConcurrent } from './utils.js';

type Folder = { directory: FileSystemDirectoryHandle; prefix: string };

async function parentDirectory(
  root: FileSystemDirectoryHandle,
  path: string,
  create: boolean
) {
  // Names are checked only when we create entries. Leftover files with names
  // that aren't allowed on FAT can still be read and removed.
  if (create && !isValidPath(path)) {
    throw new Error('Invalid destination path.');
  }

  const parts = path.split('/');
  const name = parts.pop() ?? '';
  let directory = root;

  // A folder lookup takes about 0.1ms, which is cheap next to a file write. We
  // look up folders from the root each time rather than caching handles, as the
  // destination folders can change between runs.
  for (const part of parts) {
    directory = await directory.getDirectoryHandle(part, { create });
  }

  return { directory, name };
}

export async function readFile(root: FileSystemDirectoryHandle, path: string) {
  try {
    const { directory, name } = await parentDirectory(root, path, false);

    return await (await directory.getFileHandle(name)).getFile();
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') {
      return null;
    }

    throw error;
  }
}

// We list files and folders containing only hidden files (with a trailing "/").
// Hidden names are left alone, including operating system indexes, trash and
// resource forks, unless they're planned (like a band called ".38 Special").
export async function listFiles(
  root: FileSystemDirectoryHandle,
  signal: AbortSignal,
  plannedKeys: Set<string>
) {
  const found: { path: string; file: FileSystemFileHandle | null }[] = [];
  const directories: Folder[] = [{ directory: root, prefix: '' }];

  // Each folder read crosses into the browser process, and reads from a slow
  // drive are answered one by one. We read one level at a time, a few folders
  // at once.
  while (directories.length > 0) {
    const subfolders = await mapConcurrent(
      directories.splice(0),
      signal,
      async ({ directory, prefix }, folderSignal) => {
        const children: Folder[] = [];
        let empty = true;

        for await (const [name, entry] of directory.entries()) {
          folderSignal.throwIfAborted();

          const folder = entry instanceof FileSystemDirectoryHandle;

          if (
            (name.startsWith('.') || name === 'System Volume Information') &&
            !plannedKeys.has(pathKey(prefix + name))
          ) {
            empty &&= !folder;

            continue;
          }

          empty = false;

          if (entry instanceof FileSystemDirectoryHandle) {
            children.push({ directory: entry, prefix: `${prefix}${name}/` });
          } else if (entry instanceof FileSystemFileHandle) {
            found.push({ path: prefix + name, file: entry });
          }
        }

        if (empty && prefix !== '') {
          found.push({ path: prefix, file: null });
        }

        return children;
      }
    );

    directories.push(...subfolders.flat());
  }

  return found;
}

export function textSource(text: string) {
  const blob = new Blob([text]);

  return { body: blob.stream(), size: blob.size };
}

export const batchSize = 8 * 1024 * 1024;

// On a slow drive, reads and writes are faster with a few large chunks than
// many small ones. We batch the small network chunks, passing on whatever we
// have every 100ms to keep progress moving on a slow network. With one batch in
// the queue, we can receive the next batch while writing the current one.
function batches(body: ReadableStream<Uint8Array>) {
  const buffer = new Uint8Array(batchSize);
  let length = 0;
  let flushed = performance.now();

  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array<ArrayBuffer>>(
      {
        transform(chunk, controller) {
          let offset = 0;

          while (offset < chunk.byteLength) {
            const count = Math.min(
              batchSize - length,
              chunk.byteLength - offset
            );

            buffer.set(chunk.subarray(offset, offset + count), length);
            length += count;
            offset += count;

            if (length === batchSize || performance.now() - flushed >= 100) {
              controller.enqueue(buffer.slice(0, length));
              length = 0;
              flushed = performance.now();
            }
          }
        },
        flush(controller) {
          if (length) {
            controller.enqueue(buffer.slice(0, length));
          }
        },
      },
      undefined,
      { highWaterMark: 1 }
    )
  );
}

// While reading, we compare the destination copy (`existing`) with the source
// and start writing at the first difference. An unchanged file is only read.
// Any other file at this path is replaced, even if the user put it there.
export async function writeFile(
  root: FileSystemDirectoryHandle,
  path: string,
  existing: File | null,
  source: { body: ReadableStream<Uint8Array>; size: number },
  signal?: AbortSignal,
  onProgress?: (received: number, copying: boolean) => void
) {
  signal?.throwIfAborted();

  const reader = batches(source.body).getReader();
  let target: FileSystemFileHandle | undefined;
  let writable: FileSystemWritableFileStream | null = null;
  let received = 0;

  async function createReplacementStream() {
    signal?.throwIfAborted();

    const { directory, name } = await parentDirectory(root, path, true);
    target = await directory.getFileHandle(name, { create: true });

    const stream = await target.createWritable();

    try {
      // We stream the part already compared to avoid loading the whole file
      // into memory after a late mismatch.
      await existing
        ?.slice(0, received)
        .stream()
        .pipeTo(stream, { preventClose: true, signal });

      return stream;
    } catch (error) {
      await stream.abort().catch(() => {});

      throw error;
    }
  }

  try {
    while (true) {
      const result = await reader.read();

      if (result.done) {
        break;
      }

      signal?.throwIfAborted();

      const chunk = result.value;
      const nextOffset = received + chunk.byteLength;

      if (!writable) {
        const existingChunk =
          existing && (!source.size || existing.size === source.size)
            ? await existing.slice(received, nextOffset).bytes()
            : null;

        // A plain loop is several times faster than every() for 8 MB chunks.
        let matches = existingChunk?.length === chunk.length;

        for (let index = 0; matches && index < chunk.length; index++) {
          matches = existingChunk?.[index] === chunk[index];
        }

        if (!matches) {
          writable = await createReplacementStream();
        }
      }

      if (writable) {
        await writable.write(chunk);
      }

      received += chunk.byteLength;

      onProgress?.(received, writable !== null);
    }

    signal?.throwIfAborted();

    if (!writable && existing?.size !== received) {
      writable = await createReplacementStream();
    }

    if (writable) {
      signal?.throwIfAborted();

      await writable.close();

      writable = null;
    }
  } finally {
    await reader.cancel().catch(() => {});

    if (writable) {
      await writable.abort().catch(() => {});

      // A new file exists as soon as we open the stream. If copying fails while
      // the file is still empty, we remove it. Cleanup errors are ignored to
      // keep the original error for the report.
      if (!existing) {
        await removeEmptyFile(root, path).catch(() => {});
      }
    }
  }

  const written = target ? await target.getFile() : existing;

  if (!written || written.size !== received) {
    throw new Error(`A file changed on the destination after syncing: ${path}`);
  }

  return written;
}

async function removeEmptyFile(root: FileSystemDirectoryHandle, path: string) {
  if ((await readFile(root, path))?.size === 0) {
    const { directory, name } = await parentDirectory(root, path, false);

    await directory.removeEntry(name);
  }
}

// A path ending in "/" is a folder holding only hidden files. We remove it with
// the other empty folders.
export async function removeFile(
  root: FileSystemDirectoryHandle,
  path: string
) {
  if (path.endsWith('/')) {
    return;
  }

  const { directory, name } = await parentDirectory(root, path, false);

  await directory.removeEntry(name);
}

// After the removals, we remove folders left empty (like an album folder after
// a rename). We check each folder once, deepest first, so a parent is checked
// after its subfolders are gone. Hidden files, such as .DS_Store, don't count as
// a reason to keep a folder unless they're in `keep`.
export async function removeEmptyFolders(
  root: FileSystemDirectoryHandle,
  removed: string[],
  keep: Set<string>,
  signal: AbortSignal
) {
  const folders = new Set(
    removed.flatMap((path) =>
      path
        .split('/')
        .slice(0, -1)
        .map((_, index, parts) => parts.slice(0, index + 1).join('/'))
    )
  );

  for (const folder of [...folders].toSorted(
    (a, b) => b.split('/').length - a.split('/').length
  )) {
    signal.throwIfAborted();

    try {
      const { directory: parent, name } = await parentDirectory(
        root,
        folder,
        false
      );
      let empty = true;

      for await (const [entryName, entry] of (
        await parent.getDirectoryHandle(name)
      ).entries()) {
        if (
          !entryName.startsWith('.') ||
          entry instanceof FileSystemDirectoryHandle ||
          keep.has(pathKey(`${folder}/${entryName}`))
        ) {
          empty = false;

          break;
        }
      }

      if (empty) {
        await parent.removeEntry(name, { recursive: true });
      }
    } catch (error) {
      // After a paused sync, for example, the folder may already be gone.
      if (!(error instanceof DOMException && error.name === 'NotFoundError')) {
        throw error;
      }
    }
  }
}
