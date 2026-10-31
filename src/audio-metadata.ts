import type { AttachedImage, MetadataTags } from 'mediabunny';
import type { ICommonTagsResult } from 'music-metadata';
import type { Navidrome } from './navidrome.js';
import type { Track } from './types.js';

export async function preserveMetadata(
  tags: MetadataTags,
  common: ICommonTagsResult,
  track: Track,
  lyrics: string | null,
  client: Navidrome,
  signal: AbortSignal
): Promise<MetadataTags> {
  const raw: Record<string, string | string[]> = {};

  for (const [key, value] of Object.entries(tags.raw ?? {})) {
    if (
      !/^[\x20-\x3c\x3e-\x7d]+$/.test(key) ||
      ['VENDOR', 'METADATA_BLOCK_PICTURE', 'COVERART', 'COVERARTMIME'].includes(
        key.toUpperCase()
      )
    ) {
      continue;
    }

    if (
      typeof value === 'string' ||
      (Array.isArray(value) &&
        value.every((entry) => typeof entry === 'string'))
    ) {
      raw[key.toUpperCase()] = value;
    }
  }

  const extra = {
    DATE:
      raw.DATE ??
      common.date ??
      tags.date?.toISOString().slice(0, 10) ??
      common.year?.toString() ??
      ((track.year ?? 0) > 0 ? String(track.year) : undefined),
    ORIGINALDATE: common.originaldate ?? common.originalyear?.toString(),
    COMPOSER: common.composer,
    COMPILATION:
      common.compilation === undefined
        ? undefined
        : String(Number(common.compilation)),
    REPLAYGAIN_TRACK_GAIN: common.replaygain_track_gain
      ? `${String(common.replaygain_track_gain.dB)} dB`
      : undefined,
    REPLAYGAIN_ALBUM_GAIN: common.replaygain_album_gain
      ? `${String(common.replaygain_album_gain.dB)} dB`
      : undefined,
    REPLAYGAIN_TRACK_PEAK: common.replaygain_track_peak?.ratio.toString(),
    REPLAYGAIN_ALBUM_PEAK: common.replaygain_album_peak?.ratio.toString(),
  };

  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) {
      raw[key] = value;
    }
  }

  let images: AttachedImage[] =
    tags.images !== undefined && tags.images.length > 0
      ? tags.images
      : (common.picture?.map((picture) => ({
          data: picture.data,
          mimeType: picture.format,
          kind:
            picture.type === 'Cover (front)'
              ? 'coverFront'
              : picture.type === 'Cover (back)'
                ? 'coverBack'
                : 'unknown',
          description: picture.description,
        })) ?? []);

  if (
    images.length === 0 &&
    track.coverArt !== undefined &&
    track.coverArt !== ''
  ) {
    const data = await client.coverArt(track.coverArt, signal);

    images = data ? [{ data, mimeType: '', kind: 'coverFront' }] : [];
  }

  const covers: AttachedImage[] = [];

  for (const image of images.toSorted(
    (a, b) => Number(b.kind === 'coverFront') - Number(a.kind === 'coverFront')
  )) {
    signal.throwIfAborted();

    // If an image is damaged or the server sent an error page instead of a
    // cover, we drop that image and convert the track with the remaining tags.
    const bitmap = await createImageBitmap(
      new Blob([new Uint8Array(image.data)])
    ).catch(() => null);

    if (!bitmap) {
      continue;
    }

    try {
      // The player can show JPEG covers up to 500px. We redraw each cover as a
      // JPEG on a canvas to remove progressive encoding and put transparent
      // PNGs on white.
      const scale = Math.min(1, 500 / Math.max(bitmap.width, bitmap.height));
      const canvas = new OffscreenCanvas(
        Math.max(1, Math.round(bitmap.width * scale)),
        Math.max(1, Math.round(bitmap.height * scale))
      );
      const context = canvas.getContext('2d');

      if (!context) {
        throw new Error('Could not prepare the album artwork.');
      }

      context.fillStyle = 'white';

      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

      const cover = await canvas.convertToBlob({
        type: 'image/jpeg',
        quality: 0.95,
      });

      covers.push({
        ...image,
        data: await cover.bytes(),
        mimeType: 'image/jpeg',
      });
    } finally {
      bitmap.close();
    }
  }

  signal.throwIfAborted();

  return {
    ...tags,
    title: common.title ?? tags.title ?? track.title,
    artist: common.artist ?? tags.artist ?? track.artist,
    albumArtist: common.albumartist ?? tags.albumArtist ?? track.albumArtist,
    album: common.album ?? tags.album ?? track.album,
    genre: common.genre?.join('; ') ?? tags.genre ?? track.genre,
    trackNumber:
      common.track.no ??
      tags.trackNumber ??
      ((track.track ?? 0) > 0 ? track.track : undefined),
    tracksTotal: common.track.of ?? tags.tracksTotal,
    discNumber:
      common.disk.no ??
      tags.discNumber ??
      ((track.discNumber ?? 0) > 0 ? track.discNumber : undefined),
    discsTotal: common.disk.of ?? tags.discsTotal,
    beatsPerMinute: common.bpm ?? tags.beatsPerMinute,
    comment:
      common.comment?.map((comment) => comment.text).join('\n') ?? tags.comment,
    lyrics:
      common.lyrics?.find(
        (lyrics) => lyrics.text !== undefined && lyrics.text !== ''
      )?.text ??
      tags.lyrics ??
      lyrics ??
      undefined,
    date: undefined,
    creationTime: null,
    images: covers,
    raw,
  };
}
