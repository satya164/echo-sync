# Echo Sync

A browser app for syncing music from [Navidrome](https://www.navidrome.org/).

<img src="demo-connection.png" alt="Connection settings" width="680" />

<img src="demo-sync.png" alt="Sync in progress" width="680" />

## Features

- Runs syncing and conversion entirely in your browser.
- Keeps source folder structure, lyrics, and playlists.
- Converts unsupported audio formats to FLAC during the sync.

Conversion is done using [Mediabunny](https://mediabunny.dev/) and [music-metadata](https://github.com/Borewit/music-metadata).

I made the app to sync music to my [SNOWSKY Echo Nano](https://www.fiio.com/ECHONANO), so the file structure, audio format etc. are tailored to it. But technically it can be used to sync the music to any folder.

> [!NOTE]
> Playlist support requires [ECHO NANO V2.0.0 firmware](https://forum.fiio.com/note/showNoteContent.do?id=202605161533005115232).

## Usage

Open the [GitHub Pages site](https://satya164.page/echo-sync) in Chrome or Edge, or [run the app locally](#development). If you're using GitHub Pages, you'll need an HTTPS URL for Navidrome and permission for requests from the app's origin in Navidrome or its reverse proxy.

1. Connect the player to your computer over USB, then choose its storage under **Destination**.
2. Enter your Navidrome URL, username, and password. For **Source**, use the path to your music library as seen by Navidrome.
3. In Navidrome's **Players** settings, enable **Report Real Path** for **EchoSync**. If it isn't listed yet, choose **Continue** in Echo Sync once, then check the Players settings again.
4. Choose **Continue** to preview what will be synced, then **Sync** to start. Keep the page open and the player connected until the sync is complete.

## Development

Install dependencies:

```sh
npm install
```

Run the app:

```sh
npm run dev
```

Then open [localhost:4320](http://localhost:4320) in your browser.

Build the app for production:

```sh
npm run build
```

Lint and typecheck:

```sh
npm run typecheck
npm run lint
```

Fix lint errors:

```sh
npm run lint -- --fix
```
