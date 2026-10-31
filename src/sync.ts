import { TrackError, type Navidrome } from './navidrome.js';
import { prepareFlac } from './conversion.js';
import { assertId, createId } from './destination.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  readFile,
  removeEmptyFolders,
  removeFile,
  textSource,
  writeFile,
} from './file-system.js';
import { m3uText, syncRecordName } from './player.js';
import { encoder } from './utils.js';
import type {
  DestinationPlan,
  Download,
  PlannedFile,
  Skipped,
  SyncProgress,
  SyncRecord,
} from './types.js';

const maxPrefetchSize = 32 * 1024 * 1024;

export async function runSync(
  plan: DestinationPlan,
  client: Navidrome,
  signal: AbortSignal,
  onProgress: (progress: SyncProgress) => void
): Promise<Skipped[]> {
  const { handle } = plan;
  const skipped = [...plan.skipped];
  const progress: SyncProgress = {
    message: 'Preparing the destination…',
    pending: { ...plan.summary.pending },
    completedBytes: 0,
    currentBytes: 0,
    currentSize: 0,
    converted: null,
  };

  signal.throwIfAborted();
  onProgress(progress);

  // Before writing, we check that this isn't another drive's ID file.
  await assertId(handle, plan.id);

  const id = plan.id ?? (await createId(handle, signal));

  // Files must be written before we record them. An interruption mustn't leave
  // a sync entry for a file that isn't there.
  const record: SyncRecord = {
    ...plan.record,
    files: { ...plan.record.files },
  };

  // We remove only files in the plan the user reviewed. Removals come first to
  // make room for a new copy when a track has moved to another path.
  if (plan.removals.length > 0) {
    Object.assign(progress, { message: 'Removing files…' });
  }

  for (const path of plan.removals) {
    signal.throwIfAborted();
    await assertId(handle, id);

    // After a paused sync, for example, the file may already be gone.
    await removeFile(handle, path).catch((error: unknown) => {
      if (!(error instanceof DOMException && error.name === 'NotFoundError')) {
        throw error;
      }
    });

    progress.pending.removal--;
    onProgress(progress);
  }

  if (plan.removals.length > 0) {
    await assertId(handle, id);
    await removeEmptyFolders(handle, plan.removals, plan.keptKeys, signal);
  }

  let written = 0;
  // We start below zero to always write the plan's record on the first save.
  const lastSave = { written: -1, at: performance.now() };

  // We save the sync record every 50 files or 30 seconds. After a disconnect or
  // a closed page, only files since the last save need checking again.
  async function saveRecord(saveSignal?: AbortSignal) {
    if (written === lastSave.written) {
      return;
    }

    await assertId(handle, id);
    await writeFile(
      handle,
      syncRecordName,
      await readFile(handle, syncRecordName),
      textSource(JSON.stringify(record)),
      saveSignal
    );

    Object.assign(lastSave, { written, at: performance.now() });
  }

  const downloadController = new AbortController();
  const downloadSignal = AbortSignal.any([signal, downloadController.signal]);
  let current: PlannedFile | undefined;

  async function open(file: PlannedFile, buffer = false): Promise<Download> {
    if (file.kind !== 'track') {
      return textSource(file.text);
    }

    const response = await client.download(
      file.track.id,
      file.track.size,
      downloadSignal
    );

    if (!file.convert) {
      if (!response.body) {
        throw new TrackError('The audio stream is unavailable.');
      }

      // With response.bytes(), a read error becomes a generic TypeError and
      // would stop the sync. Reading the chunks ourselves keeps the TrackError.
      if (buffer) {
        const blob = new Blob(await Array.fromAsync(response.body));

        return { body: blob.stream(), size: blob.size };
      }

      return { body: response.body, size: file.track.size ?? 0 };
    }

    try {
      return await prepareFlac(
        response,
        file.track,
        file.lyrics,
        client,
        downloadSignal,
        (fraction) => {
          if (current === file) {
            progress.converted = fraction;
            onProgress(progress);
          }
        }
      );
    } catch (error) {
      throw downloadSignal.aborted
        ? error
        : new TrackError(
            error instanceof Error ? error.message : 'Conversion failed.',
            { cause: error }
          );
    }
  }

  const missing = new Set<string>();
  let pendingDownload: Promise<Download> | undefined;

  // To avoid competing writes on the destination, we write one file at a time.
  // We write tracks before playlists to include only files already there.
  try {
    for (const [index, planned] of plan.writes.entries()) {
      signal.throwIfAborted();
      await assertId(handle, id);

      // Without an earlier copy, a failed track isn't on the destination. We
      // skip its lyrics and omit it from playlists. All track results are known
      // by now because we write tracks first.
      if (planned.kind === 'lyrics' && missing.has(planned.trackId)) {
        continue;
      }

      const text =
        planned.kind === 'playlist' &&
        planned.entries.some((track) => missing.has(track.id))
          ? m3uText(
              planned.entries.filter((track) => !missing.has(track.id)),
              plan.trackPaths
            )
          : null;
      const file =
        text === null
          ? planned
          : {
              ...planned,
              text,
              fingerprint: sha256(encoder.encode(text)).toHex(),
            };

      current = file;

      const name =
        file.kind === 'track'
          ? file.track.title
          : file.path.slice(file.path.lastIndexOf('/') + 1);
      const converting = file.kind === 'track' && file.convert;
      const existing = await readFile(handle, file.path);
      const startBytes = progress.completedBytes;

      progress.message = `${converting ? 'Converting' : existing ? 'Checking' : 'Copying'} “${name}”`;
      progress.currentBytes = 0;
      progress.currentSize = 0;
      progress.converted = null;
      onProgress(progress);

      const download = pendingDownload ?? open(file);

      // We wait for this download to settle before starting the next, keeping
      // at most two tracks in memory. If the next download fails, we handle
      // that when its turn comes.
      await download.catch(() => {});

      const next = plan.writes[index + 1];

      // While writing this track, we prepare the next one to overlap downloads
      // and conversion with slow destination writes. We read a plain download
      // into memory right away, since an unread response could time out at a
      // proxy. To limit memory, larger plain tracks wait for their turn.
      pendingDownload =
        next?.kind === 'track' &&
        (next.convert ||
          ((next.track.size ?? 0) > 0 &&
            (next.track.size ?? 0) <= maxPrefetchSize))
          ? open(next, true)
          : undefined;
      void pendingDownload?.catch(() => {});

      try {
        const source = await download;

        Object.assign(progress, { currentSize: source.size, converted: null });
        onProgress(progress);

        const copied = await writeFile(
          handle,
          file.path,
          existing,
          source,
          signal,
          (received, copying) => {
            progress.message = `${copying ? 'Copying' : 'Checking'} “${name}”`;
            progress.currentBytes = received;
            progress.completedBytes =
              startBytes +
              (source.size ? (received / source.size) * file.estimatedSize : 0);
            onProgress(progress);
          }
        );

        record.files[file.path] = {
          fingerprint: file.fingerprint,
          size: copied.size,
          lastModified: copied.lastModified,
          ...(file.kind === 'track' ? { trackId: file.track.id } : {}),
        };
      } catch (error) {
        if (signal.aborted || !(error instanceof TrackError)) {
          throw error;
        }

        if (file.kind === 'track' && !existing) {
          missing.add(file.track.id);
        }

        skipped.push({ name, reason: error.message });

        continue;
      } finally {
        // We count a skipped track as done to keep progress moving.
        Object.assign(progress, {
          completedBytes: startBytes + file.estimatedSize,
        });
      }

      written++;
      progress.pending[file.kind]--;

      if (converting) {
        progress.pending.conversion--;
      }

      onProgress(progress);

      if (
        written - lastSave.written >= 50 ||
        performance.now() - lastSave.at >= 30_000
      ) {
        await saveRecord();
      }
    }
  } catch (error) {
    downloadController.abort();

    // On cancellation, we still save the files written so far. Errors here are
    // ignored to keep the original error if the destination was disconnected or
    // swapped.
    await saveRecord().catch(() => {});

    throw error;
  } finally {
    downloadController.abort();

    await pendingDownload?.then(
      async (download) => download.body.cancel(),
      () => {}
    );
  }

  Object.assign(progress, {
    message: 'Saving sync record…',
    currentBytes: 0,
    currentSize: 0,
  });
  onProgress(progress);

  await saveRecord(signal);

  return skipped;
}
