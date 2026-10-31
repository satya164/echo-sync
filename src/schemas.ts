import * as v from 'valibot';
import { isValidPath } from './player.js';

// Arrays are accepted by Valibot's object check. We reject them here to avoid
// treating a malformed empty response as an empty library or sync record.
function notArray<
  TSchema extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>,
>(schema: TSchema) {
  return v.pipe(
    v.unknown(),
    v.check((value) => !Array.isArray(value)),
    schema
  );
}

function jsonObject<TEntries extends v.ObjectEntries>(entries: TEntries) {
  return notArray(v.object(entries));
}

const nonnegativeInteger = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const nonnegativeNumber = v.pipe(v.number(), v.finite(), v.minValue(0));
const identifier = v.pipe(v.string(), v.nonEmpty());

export const trackSchema = jsonObject({
  id: identifier,
  title: v.string(),
  artist: v.optional(v.string()),
  albumArtist: v.optional(v.string()),
  album: v.optional(v.string()),
  genre: v.optional(v.string()),
  year: v.optional(nonnegativeInteger),
  coverArt: v.optional(v.string()),
  track: v.optional(nonnegativeInteger),
  discNumber: v.optional(nonnegativeInteger),
  suffix: v.optional(v.string()),
  path: v.optional(v.string()),
  size: v.optional(nonnegativeInteger),
  duration: v.optional(nonnegativeNumber),
  samplingRate: v.optional(nonnegativeInteger),
  bitDepth: v.optional(nonnegativeInteger),
  isVideo: v.optional(v.boolean()),
});

const destinationPath = v.pipe(v.string(), v.check(isValidPath));
const sha256 = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/));

const recordEntrySchema = jsonObject({
  // For tracks, a fingerprint of the server metadata and conversion. For
  // playlists and lyrics, a fingerprint of the file's text.
  fingerprint: sha256,
  size: nonnegativeInteger,
  lastModified: nonnegativeInteger,
  trackId: v.optional(identifier),
});

export const syncRecordSchema = jsonObject({
  // A hash of the server and account. A record for another library is treated
  // as missing.
  source: v.string(),
  files: notArray(v.record(destinationPath, recordEntrySchema)),
});

const playlistEntries = {
  id: identifier,
  name: v.string(),
  songCount: nonnegativeInteger,
};

const playlistSchema = v.pipe(
  jsonObject({ ...playlistEntries, entry: v.optional(v.array(trackSchema)) }),
  v.check((playlist) => playlist.songCount === (playlist.entry?.length ?? 0))
);

const lyricsSchema = v.variant('synced', [
  v.object({
    synced: v.literal(true),
    offset: v.optional(v.pipe(v.number(), v.finite())),
    line: v.array(jsonObject({ start: nonnegativeNumber, value: v.string() })),
  }),
  v.object({
    synced: v.literal(false),
    offset: v.optional(v.pipe(v.number(), v.finite())),
    line: v.array(
      jsonObject({ start: v.optional(nonnegativeNumber), value: v.string() })
    ),
  }),
]);

export const responseSchemas = {
  ping: jsonObject({}),
  search3: jsonObject({
    searchResult3: jsonObject({ song: v.optional(v.array(trackSchema)) }),
  }),
  getPlaylists: jsonObject({
    playlists: jsonObject({
      playlist: v.optional(v.array(jsonObject(playlistEntries))),
    }),
  }),
  getPlaylist: jsonObject({ playlist: playlistSchema }),
  getStarred2: jsonObject({
    starred2: jsonObject({ song: v.optional(v.array(trackSchema)) }),
  }),
  getLyricsBySongId: jsonObject({
    lyricsList: jsonObject({
      structuredLyrics: v.optional(v.array(lyricsSchema)),
    }),
  }),
};
