import * as v from 'valibot';
import { assertId, readId } from './destination.js';
import { listFiles, readFile } from './file-system.js';
import { lyricsPath, m3uText, pathKey, syncRecordName } from './player.js';
import { syncRecordSchema } from './schemas.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { encoder, mapConcurrent } from './utils.js';
import type {
  Counts,
  DestinationPlan,
  LibraryPlan,
  PlannedFile,
  SyncRecord,
} from './types.js';

type DestinationScan = Awaited<ReturnType<typeof scanDestination>>;

function countFiles(files: PlannedFile[], removals: number): Counts {
  const count = (kind: PlannedFile['kind']) =>
    files.filter((file) => file.kind === kind).length;

  return {
    track: count('track'),
    playlist: count('playlist'),
    lyrics: count('lyrics'),
    conversion: files.filter((file) => file.kind === 'track' && file.convert)
      .length,
    removal: removals,
  };
}

// We scan the destination while lyrics are read. Every track may get an .lrc
// file, so we include those paths for hidden names. A hidden .lrc without
// lyrics to write is removed with the other unplanned files.
export async function scanDestination(
  libraryPlan: Omit<LibraryPlan, 'lyrics'>,
  handle: FileSystemDirectoryHandle,
  signal: AbortSignal
) {
  const scanKeys = new Set([
    ...libraryPlan.plannedKeys,
    ...libraryPlan.plannedFolders,
    ...libraryPlan.tracks.map((item) => pathKey(lyricsPath(item.path))),
  ]);

  signal.throwIfAborted();

  const id = await readId(handle);
  const recordFile = await readFile(handle, syncRecordName);
  const parsedRecord = v.safeParse(
    v.pipe(v.string(), v.parseJson(), syncRecordSchema),
    recordFile ? await recordFile.text() : null
  );

  // With the sync record, we can skip matching files and keep earlier copies of
  // skipped tracks. An invalid record, or one for another server or account, is
  // ignored and replaced. In that case, we treat the folder as never synced and
  // ask the user to confirm removals first.
  const previousFiles =
    parsedRecord.success && parsedRecord.output.source === libraryPlan.source
      ? parsedRecord.output.files
      : null;

  return {
    handle,
    id,
    previousFiles,
    found: await listFiles(handle, signal, scanKeys),
  };
}

export async function createDestinationPlan(
  libraryPlan: LibraryPlan,
  { handle, id, previousFiles, found }: DestinationScan,
  signal: AbortSignal,
  report: (message: string) => void
): Promise<DestinationPlan> {
  const previousEntries = new Map(
    Object.entries(previousFiles ?? {}).map(([path, entry]) => [
      pathKey(path),
      entry,
    ])
  );
  const { plannedKeys } = libraryPlan;
  const existingFiles = new Map(
    found.map((entry) => [pathKey(entry.path), entry])
  );
  const aliases: string[] = [];
  const files: SyncRecord['files'] = {};
  const keptKeys = new Set(plannedKeys);
  const trackPaths = new Map<string, string>();

  // For skipped tracks, we keep the earlier audio and lyrics if they're in the
  // sync record. A temporary track problem or a wrong source folder shouldn't
  // delete the destination library.
  const skippedIds = new Set(
    libraryPlan.skipped.flatMap(({ trackId }) => trackId ?? [])
  );

  for (const [path, entry] of Object.entries(previousFiles ?? {})) {
    const key = pathKey(path);

    if (
      entry.trackId === undefined ||
      !skippedIds.has(entry.trackId) ||
      plannedKeys.has(key) ||
      !existingFiles.has(key)
    ) {
      continue;
    }

    const lyrics = lyricsPath(path);
    const lyricsKey = pathKey(lyrics);
    const lyricsEntry = previousEntries.get(lyricsKey);

    files[path] = entry;
    trackPaths.set(entry.trackId, path);
    keptKeys.add(key).add(lyricsKey);

    if (lyricsEntry && !plannedKeys.has(lyricsKey)) {
      files[lyrics] = lyricsEntry;
    }
  }

  for (const item of libraryPlan.tracks) {
    trackPaths.set(item.track.id, item.path);
  }

  const planned: PlannedFile[] = [
    ...libraryPlan.tracks,
    ...libraryPlan.playlists.map(({ path, entries }) => {
      const text = m3uText(entries, trackPaths);

      return {
        kind: 'playlist' as const,
        entries,
        path,
        text,
        estimatedSize: encoder.encode(text).byteLength,
      };
    }),
    ...libraryPlan.lyrics,
  ];
  let checkedFiles = 0;

  // Each entry is for the copy currently on the destination. Even if the
  // file needs writing, we keep the entry to identify the track after an
  // interrupted sync.
  const checked = await mapConcurrent(planned, signal, async (file) => {
    report(
      `Checking files: ${(++checkedFiles).toLocaleString()} of ${planned.length.toLocaleString()}`
    );

    // Converted tracks have lyrics embedded in the FLAC file, so we include
    // them in the fingerprint. For other tracks, lyrics are written to an .lrc
    // file.
    const fingerprint = sha256(
      encoder.encode(
        file.kind === 'track'
          ? JSON.stringify([
              file.track,
              file.convert,
              file.convert ? file.lyrics : null,
            ])
          : file.text
      )
    ).toHex();
    const key = pathKey(file.path);
    const previous = previousEntries.get(key);
    const scanned = existingFiles.get(key);

    // On a case-sensitive drive, names that differ only in case refer to
    // separate files. When the spelling differs, we look up the planned name
    // directly and remove the other file if the planned one is missing.
    const existing =
      scanned === undefined
        ? null
        : scanned.path !== file.path
          ? await readFile(handle, file.path)
          : previous || file.kind !== 'track'
            ? ((await scanned.file?.getFile()) ?? null)
            : null;

    if (scanned && scanned.path !== file.path && existing === null) {
      aliases.push(scanned.path);
    }
    const recorded =
      existing !== null &&
      existing.size === previous?.size &&
      existing.lastModified === previous.lastModified
        ? previous
        : null;

    // If a text file has no matching entry (as on the first sync), we compare
    // the text. Matching files are left alone, even if the user put them there.
    // Any other file at this path is replaced.
    const entry =
      file.kind !== 'track' &&
      recorded?.fingerprint !== fingerprint &&
      existing !== null &&
      (await existing.text()) === file.text
        ? {
            fingerprint,
            size: existing.size,
            lastModified: existing.lastModified,
          }
        : recorded;

    return { ...file, fingerprint, entry };
  });

  for (const file of checked) {
    if (file.entry) {
      files[file.path] = file.entry;
    }
  }

  // We remove all other files we find to match the destination to the library.
  const removals = [
    ...found
      .map(({ path }) => path)
      .filter((path) => !keptKeys.has(pathKey(path))),
    ...aliases,
  ];
  const writes = checked.filter(
    (file) => file.entry?.fingerprint !== file.fingerprint
  );

  // Even if there's nothing to copy, we may need to update the sync record or
  // write the destination's ID file.
  const recordCurrent =
    previousFiles !== null &&
    Object.keys(files).length === Object.keys(previousFiles).length &&
    Object.entries(files).every(
      ([path, entry]) => previousFiles[path] === entry
    );

  await assertId(handle, id);

  return {
    writes,
    skipped: libraryPlan.skipped,
    handle,
    id,
    record: { source: libraryPlan.source, files },
    keptKeys,
    removals,
    trackPaths,
    summary: {
      totals: countFiles(planned, removals.length),
      pending: countFiles(writes, removals.length),
      requiredBytes: writes.reduce((sum, file) => sum + file.estimatedSize, 0),
      firstSync: previousFiles === null,
      upToDate:
        recordCurrent &&
        id !== null &&
        writes.length === 0 &&
        removals.length === 0,
    },
  };
}
