import type * as v from 'valibot';
import type { trackSchema, syncRecordSchema } from './schemas.js';

export type Track = v.InferOutput<typeof trackSchema>;

export type Lyrics = {
  offset?: number;
  line: { start: number; value: string }[];
};

// Counts for the summary rows, covering work to do and work already done.
export type Counts = Record<
  PlannedFile['kind'] | 'conversion' | 'removal',
  number
>;

export type Summary = {
  totals: Counts;
  pending: Counts;
  requiredBytes: number;
  // No valid sync record, such as for a folder that's never been synced.
  firstSync: boolean;
  upToDate: boolean;
};

export type SyncProgress = {
  message: string;
  // Work left in this run, reduced as files are written.
  pending: Counts;
  // Estimated bytes completed in this run, used for the progress bar.
  completedBytes: number;
  currentBytes: number;
  currentSize: number;
  // Progress of the current track's conversion, from 0 to 1.
  converted: number | null;
};

export type Skipped = {
  name: string;
  reason: string;
  // Set for a skipped track to keep the earlier copy. Without this ID, that
  // copy would be deleted.
  trackId?: string;
};

// For text files, the estimated and exact sizes are the same.
export type PlannedTrack = {
  kind: 'track';
  path: string;
  estimatedSize: number;
  track: Track;
  convert: boolean;
  lyrics: string | null;
};

export type PlannedText = {
  path: string;
  estimatedSize: number;
  text: string;
} & (
  { kind: 'playlist'; entries: Track[] } | { kind: 'lyrics'; trackId: string }
);

export type PlannedFile = PlannedTrack | PlannedText;

// Track audio ready to write, either the original download or converted FLAC.
export type Download = {
  body: ReadableStream<Uint8Array>;
  size: number;
};

type PlannedPlaylist = {
  path: string;
  entries: Track[];
};

export type LibraryPlan = {
  source: string;
  tracks: PlannedTrack[];
  playlists: PlannedPlaylist[];
  lyrics: PlannedText[];
  skipped: Skipped[];
  // Path keys for all files to be written by the sync and the containing
  // folders.
  plannedKeys: Set<string>;
  plannedFolders: Set<string>;
};

export type SyncRecord = v.InferOutput<typeof syncRecordSchema>;

export type DestinationPlan = {
  // Files to be written, with fingerprints for the new sync entries.
  writes: (PlannedFile & { fingerprint: string })[];
  skipped: Skipped[];
  handle: FileSystemDirectoryHandle;
  // The ID file found during the check, or null for a folder without one yet.
  id: string | null;
  // Entries for files on the destination, each replaced when the corresponding
  // file is written.
  record: SyncRecord;
  // Path keys for files to be kept on the destination, including planned files
  // and earlier copies of skipped tracks.
  keptKeys: Set<string>;
  removals: string[];
  // Destination paths for all tracks available to list in a playlist.
  trackPaths: Map<string, string>;
  summary: Summary;
};
