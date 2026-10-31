import type { Navidrome } from './navidrome.js';
import {
  convertibleFormats,
  fixName,
  idFileName,
  isValidPath,
  lrcText,
  lyricsPath,
  maxBitDepth,
  maxBufferSize,
  maxDsdSampleRate,
  maxFileSize,
  maxSampleRate,
  nativeFormats,
  pathKey,
  syncRecordName,
} from './player.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { encoder, mapConcurrent } from './utils.js';
import type {
  LibraryPlan,
  PlannedTrack,
  Skipped,
  PlannedText,
  Track,
} from './types.js';

function safePlaylistName(value: string) {
  let name = '';

  for (const { segment } of new Intl.Segmenter().segment(
    value.normalize('NFC').trim()
  )) {
    if (encoder.encode(name + segment).byteLength > 50) {
      break;
    }

    name += segment;
  }

  return /^[. ]*$/.test(name) ? 'Untitled' : fixName(name.trim());
}

// For a track that can't be synced, we return the reason. If the problem
// affects every track (like a missing server setting), we stop the whole plan.
function planTrack(track: Track, prefix: string): PlannedTrack | string {
  const suffix =
    track.suffix?.toLowerCase() ??
    /\.([^./]+)$/.exec(track.path ?? '')?.[1]?.toLowerCase() ??
    '';

  if (!/^[a-z0-9]{1,8}$/.test(suffix)) {
    return 'No valid file extension. Fix its metadata in Navidrome.';
  }

  if ((track.size ?? 0) > maxFileSize) {
    return 'Exceeds the FAT32 limit of 4.29 GB per file.';
  }

  const convert = !nativeFormats.includes(suffix);

  if (convert && !convertibleFormats.includes(suffix)) {
    return `Cannot convert .${suffix} files.`;
  }

  // For conversion, we read the track into memory. The size is needed up front
  // to stop the download at the limit.
  if (
    convert &&
    ((track.size ?? 0) <= 0 || (track.size ?? 0) > maxBufferSize)
  ) {
    return 'Conversion needs a known file size up to 268 MB.';
  }

  if (
    ['dsf', 'dff'].includes(suffix)
      ? (track.samplingRate ?? 0) > maxDsdSampleRate
      : (track.samplingRate ?? 0) > maxSampleRate ||
        (track.bitDepth ?? 0) > maxBitDepth
  ) {
    return 'Exceeds the player’s audio limits.';
  }

  if (track.path === undefined || track.path === '') {
    return 'No source path.';
  }

  const reportedPath = track.path.replace(/\\/g, '/');

  // To keep the source folder structure, we need real file paths. In Navidrome,
  // they're only reported with Report Real Path turned on for the player.
  if (!/^(\/|[a-z]:\/)/i.test(reportedPath)) {
    throw new Error(
      "Enable Report Real Path for EchoSync in Navidrome's Players settings."
    );
  }

  const matchesFolder = /^[a-z]:\//i.test(prefix)
    ? reportedPath.toLowerCase().startsWith(prefix.toLowerCase())
    : reportedPath.startsWith(prefix);

  if (!matchesFolder) {
    return `Outside the source folder: ${track.path}`;
  }

  const sourcePath = reportedPath
    .slice(prefix.length)
    .split('/')
    .filter(Boolean)
    .map(fixName)
    .join('/');
  // Conversion can lengthen the extension, so we check the final name.
  const path = convert ? sourcePath.replace(/\.[^./]+$/, '.flac') : sourcePath;

  if (!/\.[^./]+$/.test(sourcePath) || !isValidPath(path)) {
    return `The source path cannot be used in the destination: ${track.path}`;
  }

  const estimatedSize = convert
    ? Math.max(
        track.size ?? 0,
        Math.ceil(
          (track.duration ?? 0) * (track.samplingRate ?? 48_000) * 2 * 3
        ) +
          1024 * 1024
      )
    : (track.size ?? 0);

  return {
    kind: 'track',
    track,
    path,
    convert,
    estimatedSize,
    lyrics: null,
  };
}

export async function createLibraryPlan(
  client: Navidrome,
  musicFolder: string,
  signal: AbortSignal,
  report: (message: string) => void
): Promise<Omit<LibraryPlan, 'lyrics'>> {
  const folder = musicFolder.trim().replace(/\\/g, '/');

  if (
    !/^(\/|[a-z]:\/)/i.test(folder) ||
    folder.split('/').some((part) => part === '.' || part === '..')
  ) {
    throw new Error('Enter the absolute source folder path used by Navidrome.');
  }

  const prefix = folder.replace(/\/+$/, '') + '/';
  const library = await client.library(signal, report);
  const plannedKeys = new Set([pathKey(syncRecordName), pathKey(idFileName)]);
  const tracks: PlannedTrack[] = [];
  const skipped: Skipped[] = [];

  for (const track of library.tracks) {
    const item = planTrack(track, prefix);

    if (typeof item === 'string') {
      skipped.push({ name: track.title, reason: item, trackId: track.id });

      continue;
    }

    if (plannedKeys.has(pathKey(item.path))) {
      skipped.push({
        name: track.title,
        reason: `Another track uses the same path: ${item.path}`,
        trackId: track.id,
      });

      continue;
    }

    plannedKeys.add(pathKey(item.path));
    tracks.push(item);
  }

  const playlistNames = library.playlists.map((playlist) => ({
    playlist,
    path: `${safePlaylistName(playlist.name)}.m3u`,
  }));
  const playlistNameCounts = Map.groupBy(playlistNames, ({ path }) =>
    pathKey(path)
  );
  // If playlist file names match when compared without case (as on FAT), we add
  // a short hash of the playlist ID to each name. Favorites.m3u is reserved for
  // starred tracks.
  const reservedNames = new Set([
    ...playlistNameCounts.keys(),
    pathKey('Favorites.m3u'),
  ]);

  for (const item of playlistNames.toSorted((a, b) =>
    a.playlist.id.localeCompare(b.playlist.id)
  )) {
    const key = pathKey(item.path);

    if (
      playlistNameCounts.get(key)?.length === 1 &&
      key !== pathKey('Favorites.m3u')
    ) {
      continue;
    }

    const name = item.path.slice(0, -4);
    const identifier = sha256(encoder.encode(item.playlist.id))
      .toHex()
      .slice(0, 8);
    let path = `${name} (${identifier}).m3u`;
    let number = 2;

    while (reservedNames.has(pathKey(path))) {
      path = `${name} (${identifier}-${String(number++)}).m3u`;
    }

    reservedNames.add(pathKey(path));
    item.path = path;
  }

  const playlists = [
    ...playlistNames.map(({ playlist, path }) => ({
      path,
      entries: playlist.entry,
    })),
    { path: 'Favorites.m3u', entries: library.favorites },
  ];

  for (const { path } of playlists) {
    plannedKeys.add(pathKey(path));
  }

  const plannedFolders = new Set(
    [...plannedKeys].flatMap((key) =>
      key
        .split('/')
        .slice(0, -1)
        .map((_, index, parts) => parts.slice(0, index + 1).join('/'))
    )
  );

  for (const key of plannedKeys) {
    if (plannedFolders.has(key)) {
      throw new Error(`A file and a folder would use the same path: ${key}`);
    }
  }

  return {
    // With a hash in the drive's sync record, we don't expose the server or
    // username.
    source: sha256(encoder.encode(client.source)).toHex(),
    tracks,
    playlists,
    skipped,
    plannedKeys,
    plannedFolders,
  };
}

// Lyrics take a request per track, so we read them separately while the
// destination is scanned. Lyrics files sit next to their tracks and don't add
// any folders.
export async function addLyrics(
  client: Navidrome,
  plan: Omit<LibraryPlan, 'lyrics'>,
  signal: AbortSignal,
  report: (message: string) => void
): Promise<LibraryPlan> {
  let scannedTracks = 0;

  const tracks = await mapConcurrent(
    plan.tracks,
    signal,
    async (item, requestSignal) => {
      const lyrics = await client.lyrics(item.track.id, requestSignal);

      scannedTracks++;

      report(
        `Reading lyrics: ${scannedTracks.toLocaleString()} of ${plan.tracks.length.toLocaleString()}`
      );

      return { ...item, lyrics: lyrics ? lrcText(lyrics) : null };
    },
    8
  );

  const plannedKeys = new Set(plan.plannedKeys);
  const skipped = [...plan.skipped];
  const lyricsByKey = new Map<string, string>();
  const lyrics: PlannedText[] = [];

  for (const item of tracks) {
    if (item.lyrics === null) {
      continue;
    }

    const path = lyricsPath(item.path);
    const key = pathKey(path);
    const existing = lyricsByKey.get(key);

    if (existing === item.lyrics) {
      continue;
    }

    // Tracks differing only in extension (like a.mp3 and a.flac) share an .lrc
    // path. We skip lyrics if they differ from those already there or would
    // replace another file or folder.
    if (
      existing !== undefined ||
      plannedKeys.has(key) ||
      plan.plannedFolders.has(key)
    ) {
      skipped.push({
        name: path,
        reason: 'Other lyrics or another file use the same path.',
      });

      continue;
    }

    lyricsByKey.set(key, item.lyrics);
    plannedKeys.add(key);
    lyrics.push({
      kind: 'lyrics',
      trackId: item.track.id,
      path,
      text: item.lyrics,
      estimatedSize: encoder.encode(item.lyrics).byteLength,
    });
  }

  return { ...plan, tracks, lyrics, skipped, plannedKeys };
}
