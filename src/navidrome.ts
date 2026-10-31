import { md5 } from '@noble/hashes/legacy.js';
import * as v from 'valibot';
import { responseSchemas } from './schemas.js';
import { maxFileSize } from './player.js';
import { encoder, mapConcurrent } from './utils.js';
import type { Lyrics, Track } from './types.js';

type Credentials = {
  url: string;
  username: string;
  password: string;
};

const envelopeSchema = v.object({
  'subsonic-response': v.looseObject({
    status: v.string(),
    error: v.optional(v.object({ code: v.number() })),
  }),
});

// An audio failure for a single track. The track is skipped and reported at the
// end while the sync continues.
export class TrackError extends Error {}

export class Navidrome {
  #url: URL;
  #username: string;
  #password: string;
  #auth: 'token' | 'password' = 'token';

  constructor(credentials: Credentials) {
    this.#url = new URL(credentials.url);

    if (
      !['http:', 'https:'].includes(this.#url.protocol) ||
      this.#url.username ||
      this.#url.password ||
      this.#url.search ||
      this.#url.hash
    ) {
      throw new Error(
        'Enter an HTTP or HTTPS server URL without query parameters.'
      );
    }

    this.#url.pathname = `${this.#url.pathname.replace(/\/(rest)?\/?$/, '')}/`;
    this.#username = credentials.username;
    this.#password = credentials.password;
  }

  // We omit the protocol to keep the sync record valid after a move to HTTPS.
  get source() {
    return `${this.#url.host}${this.#url.pathname}\n${this.#username}`;
  }

  async #request(
    endpoint: string,
    parameters: Record<string, string>,
    signal: AbortSignal,
    expectedSize?: number
  ) {
    const url = new URL(`rest/${endpoint}.view`, this.#url);
    let connection: AbortController;
    let requestSignal: AbortSignal;
    let response: Response | undefined;

    // A large library takes tens of thousands of requests. We retry temporary
    // failures (honoring Retry-After) rather than stopping the whole scan or
    // sync.
    for (let attempt = 0; ; attempt++) {
      const body = new URLSearchParams(parameters);

      body.set('u', this.#username);
      body.set('v', '1.16.1');
      body.set('c', 'EchoSync');
      body.set('f', 'json');

      if (this.#auth === 'password') {
        body.set('p', `enc:${encoder.encode(this.#password).toHex()}`);
      } else {
        const salt = crypto.getRandomValues(new Uint8Array(16)).toHex();

        body.set('s', salt);
        body.set('t', md5(encoder.encode(this.#password + salt)).toHex());
      }

      const attemptConnection = new AbortController();

      connection = attemptConnection;
      requestSignal = AbortSignal.any([signal, attemptConnection.signal]);

      const timeout = setTimeout(() => {
        attemptConnection.abort(
          new Error('Navidrome stopped responding. Try again.')
        );
      }, 120_000);

      try {
        response = await fetch(url, {
          method: 'POST',
          body,
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          redirect: 'error',
          signal: requestSignal,
        });
      } catch {
        signal.throwIfAborted();

        response = undefined;
      } finally {
        clearTimeout(timeout);
      }

      if (
        attempt === 3 ||
        (response && ![429, 502, 503, 504].includes(response.status))
      ) {
        break;
      }

      await response?.body?.cancel();

      const delay =
        Number(response?.headers.get('Retry-After')) * 1000 ||
        1000 * 2 ** attempt;

      await scheduler.postTask(() => {}, {
        delay: Math.min(delay, 30_000),
        signal,
      });
    }

    if (!response) {
      throw connection.signal.aborted
        ? connection.signal.reason
        : new Error(
            'Could not reach Navidrome. Check the URL, HTTPS, and cross-origin access.'
          );
    }

    if (!response.body) {
      throw new Error('Navidrome returned an empty response.');
    }

    const reader = response.body.getReader();
    // Errors are returned as Subsonic JSON instead of audio. We check the
    // expected size only for other response bodies.
    const expected =
      expectedSize !== undefined &&
      expectedSize > 0 &&
      !/json|xml|html/i.test(response.headers.get('Content-Type') ?? '')
        ? expectedSize
        : undefined;
    let received = 0;

    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          // During conversion or slow USB writes, reads can pause longer than
          // the network timeout. We time only pending network reads.
          const timeout = setTimeout(() => {
            connection.abort(
              new Error('Navidrome stopped responding. Try again.')
            );
          }, 120_000);

          try {
            const chunk = await reader.read();

            if (chunk.done) {
              if (
                !received ||
                (expected !== undefined && received !== expected)
              ) {
                throw new Error('Navidrome returned an incomplete response.');
              }

              controller.close();

              return;
            }

            received += chunk.value.byteLength;

            if (received > (expected ?? maxFileSize)) {
              throw new Error('Navidrome returned more data than expected.');
            }

            controller.enqueue(chunk.value);
          } catch (error) {
            // A read failure is limited to this response. For a download, we
            // skip just that track, but cancellation still stops the sync.
            const reason: unknown = requestSignal.aborted
              ? requestSignal.reason
              : error;

            controller.error(
              signal.aborted
                ? signal.reason
                : new TrackError(
                    reason instanceof Error
                      ? reason.message
                      : 'Download failed.',
                    { cause: reason }
                  )
            );

            await reader.cancel().catch(() => {});
          } finally {
            clearTimeout(timeout);
          }
        },
        async cancel(reason) {
          await reader.cancel(reason);
        },
      }),
      { status: response.status, headers: response.headers }
    );
  }

  async download(id: string, size: number | undefined, signal: AbortSignal) {
    const response = await this.#request('download', { id }, signal, size);

    if (!response.ok) {
      await response.body?.cancel();

      // If permission is missing or the server is still busy or down after
      // retries, we stop the sync because every track is affected. For other
      // errors, we skip this track only.
      const error = `Navidrome returned HTTP ${String(response.status)}. Check the URL and account access.`;

      throw [401, 403, 429, 502, 503, 504].includes(response.status)
        ? new Error(error)
        : new TrackError(error);
    }

    if (/json|xml|html/i.test(response.headers.get('Content-Type') ?? '')) {
      // Subsonic errors are returned with HTTP 200. With code 70, the track is
      // gone (for example, deleted after the scan), and we skip just that
      // track. A body that isn't Subsonic JSON is treated like any other error.
      const result = v.safeParse(
        envelopeSchema,
        await response.json().catch(() => null)
      );

      if (
        result.success &&
        result.output['subsonic-response'].error?.code === 70
      ) {
        throw new TrackError('Navidrome could not find this track.');
      }

      throw new Error(
        'Navidrome did not return audio. Check download permission.'
      );
    }

    return response;
  }

  // Cover art is optional. If the request fails, we drop the image as we would
  // a damaged one and still convert the track.
  async coverArt(id: string, signal: AbortSignal) {
    try {
      const response = await this.#request(
        'getCoverArt',
        { id, size: '500' },
        signal
      );

      if (!response.ok) {
        await response.body?.cancel();

        return null;
      }

      return await response.bytes();
    } catch {
      signal.throwIfAborted();

      return null;
    }
  }

  async api<K extends keyof typeof responseSchemas>(
    endpoint: K,
    parameters: Record<string, string>,
    signal: AbortSignal
  ): Promise<v.InferOutput<(typeof responseSchemas)[K]>> {
    const response = await this.#request(endpoint, parameters, signal);

    if (!response.ok) {
      await response.body?.cancel();

      throw new Error(
        `Navidrome returned HTTP ${String(response.status)}. Check the URL and account access.`
      );
    }

    let data: unknown;

    try {
      data = await response.json();
    } catch (error) {
      signal.throwIfAborted();

      if (error instanceof SyntaxError) {
        throw new Error(
          'Navidrome returned an invalid response. Enter the server’s base URL.',
          { cause: error }
        );
      }

      throw new Error(
        'Navidrome’s response was interrupted. Check the network and try again.',
        { cause: error }
      );
    }

    const envelope = v.safeParse(envelopeSchema, data);
    const result = envelope.success
      ? envelope.output['subsonic-response']
      : undefined;

    if (!result || result.status !== 'ok') {
      const code = result?.error?.code;

      if (endpoint === 'ping' && this.#auth === 'token' && code === 41) {
        this.#auth = 'password';

        return this.api(endpoint, parameters, signal);
      }

      if (code === 40) {
        throw new Error('Navidrome rejected the username or password.');
      }

      throw new Error(
        `Navidrome error ${String(code ?? 'unknown')}. Check account access and server settings.`
      );
    }

    const parsed = v.safeParse(responseSchemas[endpoint], result);

    if (!parsed.success) {
      throw new Error('Navidrome returned an unexpected response.');
    }

    return parsed.output;
  }

  async lyrics(id: string, signal: AbortSignal): Promise<Lyrics | null> {
    const result = await this.api('getLyricsBySongId', { id }, signal);
    const versions = result.lyricsList.structuredLyrics ?? [];
    const timed = versions.find(
      (lyrics) => lyrics.synced && lyrics.line.length > 0
    );

    return timed?.synced === true ? timed : null;
  }

  async library(signal: AbortSignal, report: (message: string) => void) {
    const tracks = new Map<string, Track>();

    const readSongs = async () => {
      let offset = 0;

      while (true) {
        // An empty search3 query works for reading the whole library on
        // Navidrome. We can't rely on that with every Subsonic server.
        const result = await this.api(
          'search3',
          {
            query: '',
            artistCount: '0',
            albumCount: '0',
            songCount: '5000',
            songOffset: String(offset),
          },
          signal
        );
        const page = result.searchResult3.song ?? [];

        if (!page.length) {
          break;
        }

        const previousSize = tracks.size;

        for (const track of page) {
          if (track.isVideo !== true && !tracks.has(track.id)) {
            tracks.set(track.id, track);
          }
        }

        if (tracks.size === previousSize) {
          throw new Error('Navidrome returned a duplicate page of songs.');
        }

        offset += page.length;

        report(`Reading library: ${tracks.size.toLocaleString()} tracks`);
      }
    };

    const readPlaylists = async () => {
      const response = await this.api('getPlaylists', {}, signal);

      return mapConcurrent(
        response.playlists.playlist ?? [],
        signal,
        async (item, requestSignal) => {
          const result = await this.api(
            'getPlaylist',
            { id: item.id },
            requestSignal
          );

          if (result.playlist.id !== item.id) {
            throw new Error(
              `Navidrome returned the wrong playlist: ${item.name}`
            );
          }

          return {
            id: result.playlist.id,
            name: result.playlist.name,
            entry: (result.playlist.entry ?? []).filter(
              (track) => track.isVideo !== true
            ),
          };
        }
      );
    };

    // Song pages must be read one after another, so we read playlists and
    // favorites in the meantime.
    const [, playlists, starred] = await Promise.all([
      readSongs(),
      readPlaylists(),
      this.api('getStarred2', {}, signal),
    ]);

    for (const playlist of playlists) {
      for (const track of playlist.entry) {
        tracks.set(track.id, track);
      }
    }

    const favorites = [
      ...new Map(
        (starred.starred2.song ?? [])
          .filter((track) => track.isVideo !== true)
          .map((track) => [track.id, track])
      ).values(),
    ];

    for (const track of favorites) {
      if (!tracks.has(track.id)) {
        tracks.set(track.id, track);
      }
    }

    return { tracks: [...tracks.values()], playlists, favorites };
  }
}
