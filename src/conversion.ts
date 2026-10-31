import type { Conversion, Input } from 'mediabunny';
import { preserveMetadata } from './audio-metadata.js';
import { batchSize } from './file-system.js';
import type { Navidrome } from './navidrome.js';
import {
  maxBitDepth,
  maxBufferSize,
  maxChannels,
  maxSampleRate,
} from './player.js';
import type { Download, Track } from './types.js';

export async function prepareFlac(
  response: Response,
  track: Track,
  lyrics: string | null,
  client: Navidrome,
  signal: AbortSignal,
  report: (fraction: number) => void
): Promise<Download> {
  signal.throwIfAborted();

  let input: Input | undefined;
  let conversion: Conversion | undefined;
  const cancel = () => {
    void conversion?.cancel().catch(() => {});
  };

  signal.addEventListener('abort', cancel, { once: true });

  try {
    const [media, { parseBuffer }, { registerFlacEncoder }] = await Promise.all(
      [
        import('mediabunny'),
        import('music-metadata'),
        import('@mediabunny/flac-encoder'),
      ]
    );

    signal.throwIfAborted();
    registerFlacEncoder();
    // Only tracks with a known size within the buffer limit are planned for
    // conversion. A download of a different size fails, so we can read the
    // whole thing into memory here.
    const source = await response.bytes();
    const metadata = await parseBuffer(source);

    signal.throwIfAborted();

    input = new media.Input({
      source: new media.BufferSource(source),
      formats: media.ALL_FORMATS,
    });

    const audio = await input.getPrimaryAudioTrack();

    if (!audio || !(await audio.canDecode())) {
      throw new Error('This browser cannot decode the audio.');
    }

    const codec = await audio.getCodec();
    const format = await input.getFormat();

    if (
      codec === 'opus' &&
      (format instanceof media.MatroskaInputFormat ||
        format instanceof media.WebMInputFormat)
    ) {
      throw new Error(
        'Browser conversion cannot preserve Opus timing in Matroska or WebM. Use Ogg Opus or FLAC.'
      );
    }

    const sampleRate = await audio.getSampleRate();
    const numberOfChannels = await audio.getNumberOfChannels();
    const lossy =
      codec !== null &&
      ['aac', 'opus', 'vorbis', 'mp3', 'ac3', 'eac3', 'dts'].includes(codec);
    const bitDepth =
      metadata.format.trackInfo.find((track) => track.id === audio.id)?.audio
        ?.bitDepth ??
      ((await input.getAudioTracks()).length === 1
        ? metadata.format.bitsPerSample
        : undefined);

    if (
      !lossy &&
      ((bitDepth ?? 0) === 0 ||
        (bitDepth ?? 0) > maxBitDepth ||
        codec?.startsWith('pcm-f') === true)
    ) {
      throw new Error('Cannot preserve the audio precision as FLAC.');
    }

    if (sampleRate > maxSampleRate || numberOfChannels > maxChannels) {
      throw new Error('Exceeds the player’s audio limits.');
    }

    let outputError: Error | undefined;
    const target = new media.BufferTarget();

    target.on('write', ({ end }) => {
      if (end > maxBufferSize && !outputError) {
        outputError = new Error(
          'In-memory conversion supports FLAC output up to 268 MB.'
        );

        cancel();
      }
    });

    const output = new media.Output({
      format: new media.FlacOutputFormat(),
      target,
    });

    conversion = await media.Conversion.init({
      input,
      output,
      tracks: 'primary',
      audio: { codec: 'flac', sampleRate, numberOfChannels },
      video: { discard: true },
      // Without trimming, padding in the last decoded Ogg frame would add
      // silence between album tracks. We trim to the exact end time from the
      // granule positions.
      trim:
        format instanceof media.OggInputFormat
          ? { end: await audio.computeDuration() }
          : undefined,
      tags: async (tags) =>
        preserveMetadata(tags, metadata.common, track, lyrics, client, signal),
      showWarnings: false,
    });

    if (
      !conversion.isValid ||
      conversion.discardedTracks.some((entry) => entry.track === audio)
    ) {
      throw new Error('This browser cannot convert the audio to FLAC.');
    }

    conversion.onProgress = report;

    signal.throwIfAborted();

    try {
      await conversion.execute();
    } catch (error) {
      throw outputError ?? error;
    }

    signal.throwIfAborted();

    if (target.buffer === null || target.buffer.byteLength === 0) {
      throw new Error('Conversion produced an empty file.');
    }

    const bytes = new Uint8Array(target.buffer);
    let offset = 0;

    // We pass out buffer views one batch at a time, as requested, rather than
    // copying the whole file at once.
    return {
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(bytes.subarray(offset, offset + batchSize));
          offset += batchSize;

          if (offset >= bytes.byteLength) {
            controller.close();
          }
        },
      }),
      size: bytes.byteLength,
    };
  } finally {
    signal.removeEventListener('abort', cancel);

    if (conversion && conversion.state !== 'canceled') {
      await conversion.cancel().catch(() => {});
    }

    input?.dispose();

    await response.body?.cancel().catch(() => {});
  }
}
