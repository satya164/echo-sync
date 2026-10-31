import { encoder } from './utils.js';
import type { Lyrics, Track } from './types.js';

// Limits for the SNOWSKY Echo Nano and the FAT32 drive. Conversions are capped
// at 268 MB because the tracks are converted in memory.
export const maxFileSize = 4_294_967_295;
export const maxBufferSize = 256 * 1024 * 1024;
export const maxSampleRate = 192_000;
export const maxDsdSampleRate = 11_289_600;
export const maxBitDepth = 24;
export const maxChannels = 2;
export const idFileName = '.echo-sync-id';
export const syncRecordName = '.echo-sync.json';

export const nativeFormats = [
  'mp3',
  'flac',
  'wav',
  'ape',
  'm4a',
  'ogg',
  'wma',
  'dsf',
  'dff',
];

export const convertibleFormats = [
  'aac',
  'adts',
  'opus',
  'oga',
  'mka',
  'mkv',
  'webm',
  'mp4',
  'mov',
  'wave',
  'ts',
  'm2ts',
];

// On FAT and exFAT, names are compared in uppercase. We do the same to give
// names treated as equal there (like σ and ς) the same key.
export function pathKey(path: string) {
  return path.normalize('NFC').toUpperCase();
}

export function lyricsPath(path: string) {
  return path.replace(/\.[^./]+$/, '.lrc');
}

export function lrcText(lyrics: Lyrics) {
  const offset = lyrics.offset ?? 0;
  const lines = lyrics.line.map((line) => {
    // Players differ in support for LRC offset tags, so we apply the offset
    // here. In OpenSubsonic, lyrics with a positive offset are shown sooner.
    const time = Math.max(0, Math.round((line.start - offset) / 10));
    const minutes = String(Math.floor(time / 6000)).padStart(2, '0');
    const seconds = String(Math.floor(time / 100) % 60).padStart(2, '0');
    const fraction = String(time % 100).padStart(2, '0');

    return {
      time,
      text: `[${minutes}:${seconds}.${fraction}]${line.value.replace(/[\r\n]+/g, ' ')}`,
    };
  });

  lines.sort((a, b) => a.time - b.time);

  return lines.map((line) => line.text).join('\r\n') + '\r\n';
}

export function m3uText(tracks: Track[], paths: Map<string, string>) {
  const lines = ['#EXTM3U'];

  for (const track of tracks) {
    const path = paths.get(track.id);

    if (path === undefined) {
      continue;
    }

    const title =
      `${track.artist ?? 'Unknown Artist'} - ${track.title}`.replace(
        /[\r\n]/g,
        ' '
      );

    lines.push(
      `#EXTINF:${String(Math.round(track.duration ?? -1))},${title}`,
      `./${path}`
    );
  }

  return lines.join('\r\n') + '\r\n';
}

// These characters and names aren't allowed on FAT32 or exFAT. On Windows,
// trailing dots and spaces are dropped too. We replace them because the
// original name wouldn't survive on the drive.
export function fixName(name: string) {
  const fixed = name.replace(/[\p{Cc}<>:"/\\|?*]/gu, '_').replace(/[. ]+$/, '');

  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(fixed)) {
    return `_${fixed}`;
  }

  return fixed || '_';
}

export function isValidPath(path: string) {
  return path
    .split('/')
    .every(
      (part) => fixName(part) === part && encoder.encode(part).byteLength <= 255
    );
}
