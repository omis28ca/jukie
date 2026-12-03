# IrDJ

IrDJ is a local-network jukebox for a home automation system. Guests scan a QR code, open the web
app in a browser, enter a name or alias, and start requesting music. An Ubuntu host plays the audio
through `mpv`, and everyone sees live queue and player state in real time.

The project is intentionally optimized for **simple local deployment**: one server, one shared media
library, and a basic four-digit PIN for admin actions.

---

## Table of Contents

- [Feature Overview](#feature-overview)
- [Tech Stack](#tech-stack)
- [Repository Layout](#repository-layout)
- [Local Setup](#local-setup)
- [Configuration](#configuration)
- [Media Ingestion](#media-ingestion)
- [Room Chat](#room-chat)
- [Playback Behavior](#playback-behavior)
- [Data Model](#data-model)
- [HTTP API](#http-api)
- [WebSocket Contract](#websocket-contract)
- [Deploying on Ubuntu](#deploying-on-ubuntu)
- [Operational Notes](#operational-notes)

---

## Feature Overview

### Everyone

- Join by scanning a QR code and entering a name or alias (fallback identity is `ip:<request.ip>`).
- Browse and search the shared library by title, artist, album, or genre.
- Preview a track in the browser without affecting room playback (byte-range streaming).
- Add a track to the queue, or promote/demote it in the "play next" slot.
- Upvote a track: plays it next and saves it to the active mood if it is not already there.
- Downvote a track: removes it from the queue/playlist.
- Browse mood playlists and their songs.
- Upload audio or video (`.mp3`, `.mp4`, `.wav`, `.m4a`, `.flac`) via drag/drop, with a metadata
  preview after upload.
- Search YouTube from the homepage search bar and add a result straight to the library and the queue,
  or download a YouTube link or playlist into the folder-import inbox as a mood (see
  [YouTube downloads](#youtube-downloads-yt-dlp)).
- Watch now-playing and queue updates live.
- Chat with the room and see who is connected, right on the home screen (see
  [Room Chat](#room-chat)).
- Pause / resume, skip, and stop / start playback.
- Set the volume and toggle queue loop.
- Queue loop repeats songs loaded from a mood or selected by Party DJ. Individually requested songs,
  including admin requests and YouTube requests, play once and do not become part of the loop.
- Guests may have up to five waiting songs each by default; admins can change the limit in the
  Admin drawer. The currently playing song does not count, and admin requests are unlimited.
  Requesters are identified by their entered name (or IP address when unnamed), so guests sharing
  a name share the limit. Loading an admin mood and Party DJ selections are not limited.
- Songs are held for at least 60 minutes after playback before they can play again. Admins can
  change the interval in Playback (set it to 0 to disable it). It applies to all requesters,
  moods, looping, and Party DJ; eligible songs play first and held songs remain in the queue.

### Requester or admin

- Seek
- Clear their own queued entry

### Admin only (PIN-gated)

- Delete songs, including the one currently playing.
- Clear the entire queue.
- Clear the room chat.
- Create, update, delete, and select moods.
- Save the current playback history as a new mood, either whole or as a hand-picked selection.
- Set the server's audio output device.
- Manage storage: delete uploaded files and artwork, and prune orphaned files.
- Choose the drive or folder that holds the music, with optional migration of the existing library.
- Join, switch and forget Wi-Fi networks; after a move the box offers an **IrDJ-Setup** hotspot
  for this (see [Moving to a new location (Wi-Fi setup)](#moving-to-a-new-location-wi-fi-setup)).

---

## Tech Stack

| Layer | Technology |
| --- | --- |
| Frontend | Vue 3, Vite, Pinia, Vue Router, Socket.IO client, MQTT |
| Backend | Node.js (ESM), Fastify, Socket.IO |
| Data | SQLite via Prisma |
| Playback | `mpv` as a server-side process controlled over IPC |
| Media tooling | `ffprobe` and `ffmpeg` for metadata and artwork, `yt-dlp` for YouTube downloads |

MQTT is used for home-automation remote control and audio-output control.

### Experimental Party DJ

The Admin drawer has an opt-in experimental Party DJ. While enabled it scans existing and newly
added library tracks in the background, and chooses an analyzed song when no guest requests remain.
It favors similar tempos, keys and Essentia's estimated danceability, avoids recently played songs
and penalizes consecutive artists.
The analysis is stored in the database; failed tracks can be retried from the Admin drawer.
Admins can also review and correct individual tempo, danceability and key estimates there. A
manually corrected BPM disables beat matching for that track because its detected beat grid may
no longer match; ordinary crossfading still works.

Install Python packages from `apps/server/src/dj/requirements.txt` in a virtual environment and set
`PARTY_DJ_PYTHON` to that environment's Python executable before starting IrDJ. For example, on
Ubuntu run `python3 -m venv /opt/irdj-dj-venv`, then
`/opt/irdj-dj-venv/bin/pip install -r apps/server/src/dj/requirements.txt`, and set
`PARTY_DJ_PYTHON=/opt/irdj-dj-venv/bin/python` in the server environment. Tracks must be 10 seconds
to 20 minutes long; decoding or analysis failures are reported in the Admin drawer. The standalone
analyzer can also be run with `python apps/server/src/dj/analyze.py <audio-file>`.

When Party DJ is enabled, IrDJ prepares a six-second overlap near the end of a track. It aligns
estimated beats with at most a 6% temporary tempo adjustment, then returns the incoming song to
normal speed over four seconds; if beat confidence is low or tempos
are incompatible, it uses an ordinary crossfade. The overlap is rendered ahead of time and played
through the same mpv output, so a second audio device is not required. Once the overlap starts, the
incoming track becomes now playing; skip and seek apply to it. Pause and volume also work during
the overlap. If the overlap cannot be prepared in time, normal sequential playback continues.

**Limitations:** danceability is an algorithmic estimate, not a trained mood model, and BPM is not a
reliable measure of energy. Beat, key and danceability estimates can be incorrect. Essentia has separate
[licensing requirements](https://essentia.upf.edu/licensing_information.html); its optional
pretrained models are not included or used here.

### Generate a mood from a song

Admins can preview a mood in the Moods drawer by choosing a library seed and a maximum duration
of up to 240 minutes. The seed and candidates need Party DJ analysis and known durations. The Moods
drawer's Analyze library button starts a scan without enabling automatic playback. Enabling Party DJ
also starts scanning and may automatically play music when the queue is empty. The preview
uses seed-relative tempo (including half/double time), estimated danceability and neighboring-song
compatibility. It gives a small preference to title-and-artist matches in the top 100 of the
[ListenBrainz](https://listenbrainz.org/) sitewide weekly chart. Matches may be ambiguous, and
danceability is not a direct measure of energy. The chart reflects ListenBrainz users, not all
music listeners; its entries are not seed-based recommendations. The public chart requires no
ListenBrainz account or token. An unavailable chart prevents preview generation.

Optionally search ListenBrainz Labs' MusicBrainz catalog and explicitly select the seed's recording
and version. ListenBrainz Labs' experimental 180-day listening-session associations then give
matching local songs a preference and provide related recordings to review. These associations do
not establish audio compatibility, and the Labs service may change or have no data for a seed.
Searching sends the seed's title and artist to ListenBrainz.

The preview reports its actual duration, excluded unanalyzed tracks and chart or related entries not
found by title and artist. Those entries are not necessarily compatible with the seed. For a missing
entry an admin can search YouTube, select and review each matching video, then confirm permission
to download and store all selected recordings before queueing imports. Search results are not
verified matches. The drawer can also search up to 15 missing tracks at a time and propose
unambiguous exact title-and-artist video titles; these are still unverified and must be reviewed.
Imports do not queue
playback, and download progress and errors appear in the drawer until the server restarts. A
successful import is not automatically added to a mood: run analysis after it finishes, then
preview again to evaluate compatibility. Automatic downloading is not performed. Saving creates a
mood but does not change the active playback queue.

### AI DJ shout-outs

Admins can type a shout-out in the Admin drawer. With an ElevenLabs API key and voice ID configured
as `DJ_VOICE_API_KEY` and `DJ_VOICE_ID` in the server environment, the message is sent to
ElevenLabs for speech synthesis and queued after the current song, before the next song.
This optional service may incur charges and receives the message text; do not send private content
without consent. Only one shout-out can be queued at a time, and it is discarded if playback is
skipped or stopped before it plays. It uses the current player volume and audio device. A song
must be playing and not currently crossfading to queue a shout-out. Automatic track announcements
and guest submissions are not included. The Admin drawer shows the last 10 successfully queued
shout-outs, newest first; they are stored in the database even if later skipped or stopped. History
begins when this feature is installed and is only accessible to admins. Newly generated clips are
saved, so replaying them does not contact ElevenLabs or use credits. Older history entries have no
saved audio; the admin can choose to generate them again, which uses credits.

Admins can mark saved clips as station IDs and enable a schedule, defaulting to 15 minutes. When due,
one enabled clip is queued after the current song; clips rotate, and playback may occur later if a
song is paused, an announcement is already queued, or a crossfade is underway. No station IDs play
when the queue is idle or stopped. The interval starts when enabled or edited and restarts when an ID
is queued; a skipped or stopped ID still counts. The schedule and clip list persist across restarts.
Audio files are stored in the `PLAYER_STATE_FILE` path with `.voice-clips` appended; back them up
alongside the database. Existing shout-out history cannot recover old audio.

### Scheduled announcements

The Announcements drawer is a separate admin-only feature. Set `ANNOUNCEMENT_VOICE_ID` to a
second ElevenLabs voice ID; it shares `DJ_VOICE_API_KEY` but never uses `DJ_VOICE_ID`. Creating an
announcement sends its text to ElevenLabs and consumes credits once; saved audio is reused for later plays. Choose an
interval and either a finite count or indefinite repetition. The first play is due after one
interval, and later intervals begin after a completed play. The interval slider covers 5 seconds
to 60 minutes; adjusting a saved announcement's interval restarts its timer. Older schedules
longer than 60 minutes remain unchanged until edited. Scheduling checks approximately once per
second, so playback can start slightly after it is due. When music is paused or idle, the
announcement waits; a track must have enough remaining time, and crossfades and other voice clips
take precedence. The clip is mixed into the running mpv through a labelled audio filter
(`@irdj-announcement`): music is ducked to 15% (about -16.5 dB), the voice is speech-normalized
and boosted by about 3 dB to help quiet synthesized clips stand out, and removing the filter restores the music at the
currently selected volume. Adding and removing the filter causes a brief (well under a second) dip
while mpv rebuilds its filter chain. A skipped or interrupted clip is retried and does not count.
The voice speed can be adjusted per announcement from 0.5× to 1.5×, including for previously saved
clips; changing speed does not regenerate audio or use credits. Slower clips need more remaining
time in the song. Existing announcements default to normal speed.
Disabling and re-enabling restarts the interval. Schedules survive restarts; generated clips are
stored at `PLAYER_STATE_FILE` with `.scheduled-voices` appended and must be included in backups.
A completed fixed-count announcement cannot currently be restarted, although its audio remains
saved. Deleting it also deletes its audio; creating it again uses credits.
A failure to save the count after playback may cause a repeat. The current audio mixer requires a
Linux-style player-state path without filtergraph special characters such as apostrophes, colons,
commas, brackets, semicolons or backslashes.

---

## Repository Layout

```
apps/
  server/            Fastify + Prisma + Socket.IO backend that drives mpv
    prisma/          Prisma schema and SQLite database
    src/
      routes/        HTTP route plugins (songs, queue, player, moods, admin, external, chat, info)
      services/      player (mpv IPC), queue, moods, library, imports, yt-dlp, Wi-Fi, chat, MQTT
      media/         ffprobe/ffmpeg metadata and artwork extraction
      lib/           identity, serializers, HTTP helpers
  web/               Vue 3 + Vite single-page app served to guests
deploy/
  wifi-setup/        Setup-hotspot daemon, systemd unit, polkit rule and installer
docs/                Project documentation and the GUI reference
storage/
  uploads/           Uploaded and imported media files
  artwork/           Extracted cover images
  imports/           Drop folders for mood imports
```

In production the server also serves `apps/web/dist`, so one process answers the API, the WebSocket,
and the web app.

### Homepage tools

The UI stays on `/`. Library, Upload, Moods, and Admin open in a side drawer from the homepage
(full-width on phones), without navigating away from playback or search. Switch sections inside
the drawer, or close it with Close, Escape, or a click on the backdrop. Forms retain their state
while switching sections or closing and reopening the drawer. Admin actions still require the PIN.
A join QR code and room link stay visible at the top of the homepage while scrolling, so other
guests can join from their phones on the same Wi-Fi.
Recent guest messages appear in a floating chat overlay. Hide the preview to minimize it, or
choose Open chat (or the Chat tool) to see the conversation, online guests, and send a message
in the drawer. Admins can clear the conversation there.
The homepage also shows live connection status, a Change name button, and guest room-volume
controls. YouTube results display waiting/downloading status until they join the queue.
PIN-verified admins can edit a mood's songs (add, remove, and reorder, then Save songs) in the
Moods drawer. The Admin drawer includes storage usage and confirmation-gated cleanup of
unreferenced upload and artwork files.

| Homepage area | Purpose |
| --- | --- |
| Main content | Now playing, queue, and search across Queue, Library, and YouTube |
| Library drawer | Browse, filter, enqueue, preview, YouTube download, delete (admin) |
| Upload drawer | Drag/drop uploader |
| Moods drawer | Browse moods and their songs; admins can select a mood to play |
| Chat overlay and drawer | Recent messages, live conversation, online guests, and admin chat clearing |
| Admin drawer | PIN entry, volume, moods, mood-from-history, audio output, storage management |

---

## Local Setup

Prerequisites: Node.js (ESM-capable LTS), `mpv`, and `ffmpeg`/`ffprobe` available on `PATH` or
configured explicitly (see [Configuration](#configuration)). `yt-dlp` is optional and only needed for
the YouTube download tab.

Backend:

```powershell
cd apps\server
copy .env.example .env
npm install
npm run prisma:generate
npm run prisma:push
npm run dev
```

Frontend (second terminal):

```powershell
cd apps\web
npm install
npm run dev
```

The Vite dev server proxies `/api` and `/socket.io` to `http://localhost:3000`. For a single-process
deployment, run `npm run build` in `apps/web` and start only the server — it serves `apps/web/dist`
automatically.

Server scripts:

| Script | Description |
| --- | --- |
| `npm run dev` | Start the server with file watching |
| `npm start` | Start the server |
| `npm run prisma:generate` | Generate the Prisma client |
| `npm run prisma:push` | Push the schema to SQLite without migrations |
| `npm run prisma:migrate` | Create and apply a development migration |
| `npm run prisma:migrate:deploy` | Apply pending migrations in production |

Web scripts:

| Script | Description |
| --- | --- |
| `npm run dev` | Start Vite with the API/WebSocket proxy |
| `npm run build` | Build the production bundle into `dist/` |
| `npm run preview` | Preview the production bundle |

---

## Configuration

Copy `apps/server/.env.example` to `apps/server/.env` and adjust the values below.

### Core

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP/WebSocket listen port |
| `HOST` | `0.0.0.0` | Listen address |
| `DATABASE_URL` | `file:./dev.db` | Prisma SQLite connection string |
| `ADMIN_PIN` | `1234` | Four-digit PIN for admin actions |
| `PUBLIC_URL` | auto-detected | Absolute URL encoded into the join QR code |
| `TRUST_PROXY` | unset | Set to `loopback` when nginx or `cloudflared` on the same host proxies requests, so client-IP rate limits stay accurate |
| `WEB_DIST_DIR` | `../web/dist` | Built web app served by the server when present |

### Storage and uploads

| Variable | Default | Description |
| --- | --- | --- |
| `STORAGE_ROOT` | `../../storage` | Drive/folder holding the music library; `uploads/`, `artwork/` and `imports/` are created inside it |
| `UPLOAD_DIR` | `<STORAGE_ROOT>/uploads` | Media file storage (override only if it must live outside the root) |
| `ARTWORK_DIR` | `<STORAGE_ROOT>/artwork` | Extracted cover art |
| `MAX_UPLOAD_MB` | `5120` (5 GB) | Maximum upload size |
| `ALLOWED_AUDIO_EXTENSIONS` | `.mp3,.mp4,.wav,.m4a,.flac` | Accepted media extensions |

An admin can repoint the library at another drive at runtime from the Admin page; that choice is
stored in the database and takes precedence over these variables on the next start. See
[Choosing the music storage drive](#choosing-the-music-storage-drive).

### Folder imports

| Variable | Default | Description |
| --- | --- | --- |
| `IMPORT_DIR` | `<STORAGE_ROOT>/imports` | Watched drop folder for mood imports |
| `IMPORT_SETTLE_MS` | `10000` | How long a folder must be unchanged before import starts |
| `IMPORT_POLL_MS` | `5000` | Poll interval for the import watcher |

### YouTube downloads (yt-dlp)

| Variable | Default | Description |
| --- | --- | --- |
| `YTDLP_EXEC` | bundled `yt-dlp/yt-dlp.exe` on Windows, otherwise `yt-dlp` on `PATH` | Full path to the `yt-dlp` binary |
| `YTDLP_MAX_FILE_MB` | `500` | Per-file size cap for guest downloads |
| `YTDLP_MAX_PLAYLIST_ITEMS` | `50` | Maximum items fetched when playlist mode is enabled |
| `YTDLP_MAX_SONG_MINUTES` | `20` | Longest video guests can add as a single song |
| `YTDLP_TIMEOUT_MS` | `1800000` | Timeout before a guest download is killed |
| `YTDLP_FALLBACK_CLIENTS` | `android,mweb,tv_simply` | Player clients retried once when YouTube rejects the default one; empty disables the retry |
| `YTDLP_ARGS` | unset | Extra arguments appended to every `yt-dlp` call, including admin downloads (for example `--cookies /path/cookies.txt`) |

### External binaries

| Variable | Default | Description |
| --- | --- | --- |
| `PLAYER_EXEC` | `mpv` on `PATH` | Full path to the `mpv` binary |
| `PLAYER_STATE_FILE` | `../../storage/player-state.json` | IPC ownership record used to stop orphaned playback after a restart |
| `AUDIO_PROBE_EXEC` | `ffprobe` on `PATH` | Full path to `ffprobe` |
| `AUDIO_TRANSCODE_EXEC` | `ffmpeg` on `PATH` | Full path to `ffmpeg`, used to extract embedded artwork |

On Windows development machines the server auto-detects bundled binaries before falling back to
`PATH`:

- `PLAYER_EXEC` → `../../mpv-x86_64-v3/mpv.exe`
- `AUDIO_PROBE_EXEC` → `../../ffmpeg-8.1.2/bin/ffprobe.exe`

On Ubuntu, leave these unset; the packaged binaries are already on `PATH`.

### AI DJ voice (optional)

| Variable | Default | Description |
| --- | --- | --- |
| `DJ_VOICE_API_KEY` | unset | ElevenLabs API key; keep private and never commit it |
| `DJ_VOICE_ID` | unset | ID of the ElevenLabs voice to use |
| `ANNOUNCEMENT_VOICE_ID` | unset | Separate ElevenLabs voice ID for scheduled announcements; uses `DJ_VOICE_API_KEY` |

### MQTT bridge (optional)

| Variable | Default | Description |
| --- | --- | --- |
| `MQTT_URL` | unset | Broker URL (for example `mqtt://homeassistant.local:1883`). The bridge stays off when unset |
| `MQTT_USERNAME` / `MQTT_PASSWORD` | unset | Broker credentials |
| `MQTT_TOPIC_PREFIX` | `jukie` | Publishes retained state to `<prefix>/state`, listens on `<prefix>/command` |

Commands are JSON objects such as `{"action":"pause"}` or `{"action":"volume","value":40}`.
Supported actions: `play`/`start`, `resume`, `pause`, `stop`, `skip`/`next`, `volume`, `seek`,
`loop`, `audio-output`.

### Web app (`apps/web/.env`)

| Variable | Default | Description |
| --- | --- | --- |
| `VITE_API_BASE` | same origin | API base URL when the web app is hosted separately |
| `VITE_MQTT_URL` | unset | Optional browser MQTT (WebSocket) broker URL |
| `VITE_MQTT_TOPIC_PREFIX` | `jukie` | Topic prefix for the browser bridge |

---

## Media Ingestion

### Choosing the music storage drive

Everything IrDJ stores — uploaded media, extracted artwork and the folder-import inbox — lives under
one root directory. It defaults to `storage/` at the repository root (or `STORAGE_ROOT`), and an
admin can move it to a different disk at any time from **Admin → Music storage drive**.

The panel lists the drives the server can see with their free space, pre-fills a suggested folder
such as `/mnt/music/irdj-music` or `D:\irdj-music`, and accepts any absolute path. IrDJ creates
`uploads/`, `artwork/` and `imports/` inside the folder you choose.

- **Move the existing library** (checked by default) relocates the stored media, artwork and pending
  imports, then rewrites every stored file path so old songs keep playing. Leave it unchecked to
  keep the current files where they are and only send *new* media to the new drive.
- A move is refused with `409` while a track is playing — stop playback first, because the player
  holds the current file open.
- The new folder must be writable and cannot sit inside the current storage folder.
- The choice is saved in the database, so it survives restarts and outranks `STORAGE_ROOT`. If the
  drive is missing at boot (an unplugged USB disk), IrDJ logs a warning and falls back to the
  configured default instead of refusing to start.
- **Reset to default** clears the override and returns to the `STORAGE_ROOT` layout.

```bash
curl -s localhost:3000/api/admin/storage/location -H 'x-admin-pin: 1234'

curl -s -X POST localhost:3000/api/admin/storage/location \
  -H 'content-type: application/json' -H 'x-admin-pin: 1234' \
  -d '{"root":"/mnt/music/jukie","move":true}'
```

### Uploads

Uploads run through a configurable endpoint with file-type and size guardrails. Embedded metadata
and album artwork are scanned during upload, and the UI shows a metadata preview afterwards.

### Folder imports (one folder per mood)

Copy a playlist folder into `IMPORT_DIR` (by default `storage/imports` at the repository root). The
server waits until the folder's supported media files stop changing, imports them recursively in
relative-path order, and creates or replaces a mood named after the top-level folder.

- Imported media is copied into `UPLOAD_DIR`, so the source folder is deleted once the whole mood
  succeeds.
- Unsupported files are ignored and removed along with the source folder.
- If any song or database operation fails, newly imported songs are rolled back and the source
  folder remains for an automatic retry.
- Up to 10,000 supported songs may be imported into a single mood.

For slow or intermittent network copies, copy the folder with an `.uploading` suffix and rename it
when the copy finishes (for example, `Road Trip.uploading` → `Road Trip`). Folders with that suffix
are ignored until renamed. Alternatively, increase `IMPORT_SETTLE_MS`.

### YouTube downloads (yt-dlp)

#### Create a mood from Spotify

Admins can paste a public `open.spotify.com/playlist/...` URL into **Create a mood from a Spotify
playlist** in the Moods panel. IrDJ reads the public Spotify embed, reuses library songs matched by
title and artist, and searches YouTube for missing tracks. It downloads confident matches without
adding them to the playback queue, then creates a mood in playlist order. Duplicate songs are
included once; unavailable, ambiguous, and failed tracks are reported individually. If none can
be imported, no mood is created. Only one Spotify import runs at a time.

Spotify's public embed may truncate large playlists. IrDJ checks Spotify's public track count and
rejects incomplete or unverifiable lists rather than silently creating an incomplete mood. Private,
unavailable, and non-music entries may also be inaccessible. Progress and failures are saved in the database; an
import interrupted by a server restart is marked interrupted and can be started again, reusing
previously downloaded songs. Automatic matching is not a guarantee of the correct recording.
Only import recordings you have permission to download and store.

No Spotify API credentials are required. The mood uses the Spotify playlist name and is saved as a
new mood, without replacing an existing mood or selecting it for playback. The Moods panel shows
the 20 most recently updated import jobs and their per-track results.

#### Search and add a song

The `/library` search bar filters the library as you type. Pressing Enter (or the **Search YouTube**
prompt under the bar) searches YouTube through yt-dlp — no API key is needed — and lists the top 10
videos. Pasting a YouTube link searches for exactly that video.

- **Add** on a result already in the library queues it immediately.
- Otherwise the server downloads the audio (YouTube's native M4A stream, so nothing is transcoded),
  splits `Artist - Title` uploads into tags, strips suffixes like "(Official Video)", keeps the
  thumbnail as cover art, stores the song with `sourceProvider: "youtube"`, and queues it for the
  requester. Requests for the same video and download policy share a job; if a different-policy
  job finishes first, its saved song is reused. Each requester still gets a queue entry.
- Live streams are refused. Guests cannot add videos longer than `YTDLP_MAX_SONG_MINUTES` or
  download files larger than `YTDLP_MAX_FILE_MB`; authenticated admins are exempt from these
  limits and from the guest download timeout. Admin downloads remain subject to available disk
  space, other operational constraints, and any limits explicitly set in `YTDLP_ARGS`.
- Searches take a few seconds on small boards, so results are cached for 10 minutes, at most 2 run at
  once, and each IP may search 20 times a minute. Non-admin callers may add 30 new songs per hour per
  IP; songs already in the library are not counted.

#### Download a link or playlist as a mood

The **Download a YouTube link or playlist as a mood** panel at the bottom of `/library` accepts a
YouTube link and hands it to
[yt-dlp](https://github.com/yt-dlp/yt-dlp), which writes the result into the folder-import inbox so
the normal [folder importer](#folder-imports-one-folder-per-mood) turns it into a mood.

- Accepted links: `youtube.com/watch`, `youtu.be`, `/shorts`, `/embed`, `/live`, `youtube-nocookie.com`
  and `music.youtube.com`. Everything else is rejected before any process starts.
- **Audio** mode extracts M4A (best audio, embedded metadata); **video** mode keeps the merged MP4.
- Optional **mood name** overrides the folder name; otherwise the video (or playlist) title is used.
  As with any folder import, an existing mood with that name is replaced.
- **Playlist** mode downloads up to `YTDLP_MAX_PLAYLIST_ITEMS` entries into one folder, numbered by
  playlist position; this count limit also applies to admins.
- yt-dlp writes into a hidden staging folder, and the finished folder is renamed through an
  `.uploading` suffix, so the importer never sees a half-written download.
- One download runs at a time (song adds included); the rest wait in a FIFO queue of up to 20.
  Progress, the resolved title, and failures stream to every client over the `ytdlp:job` Socket.IO
  event, and a waiting or running job can be cancelled. The server keeps the last 20 jobs in memory.
- Non-admin callers are limited to 5 downloads per hour per IP.
- Guest downloads use the `YTDLP_MAX_FILE_MB` size limit and `YTDLP_TIMEOUT_MS` timeout; authenticated
  admins are exempt from both, subject to disk space and any limits in `YTDLP_ARGS`.
- If YouTube refuses the default player client, the download is retried once using
  `YTDLP_FALLBACK_CLIENTS`.

yt-dlp is not bundled: install it (`pipx install yt-dlp`, `pip install -U yt-dlp`, or a distro
package) and keep it updated, or point `YTDLP_EXEC` at the binary. The download panel shows the
detected version, and YouTube search hides itself when yt-dlp is missing. Video/merged output also needs `ffmpeg`.

> Downloading from YouTube may violate YouTube's Terms of Service and the rights of the copyright
> holder. Only download material you own or that is licensed for reuse; you are responsible for what
> you put in the jukebox.

---

## Room Chat

The home screen carries a small live chat so the room can talk without shouting over the music.

- Everyone who has a socket open is listed under "people online". Presence is keyed the same way
  queue requests are (display name, falling back to `ip:<address>`), so several tabs from one person
  count once, and the row shows how many connections they have.
- Messages carry the sender's name, a timestamp and an `admin` badge when the sender is
  authenticated with the PIN. A display name is required — anonymous guests cannot post.
- Limits: 280 characters per message, one message per 750 ms per person, 30 messages per minute, and
  only the last 100 messages are kept.
- Admins can wipe the board with `DELETE /api/chat`, which clears every connected screen.
- Chat is **in-memory only**. Nothing is written to the database, so a server restart empties both
  the message list and the presence list — it is party banter, not library data.

---

## Playback Behavior

- Active queue statuses: `queued` and `playing`. Finished rows are retained as `played`, `skipped`,
  `removed`, `cleared`, `replaced`, or `error`.
- Requester identity: the name entered on the join screen (sent as the `x-jukebox-user` header),
  with fallback `ip:<request.ip>`.
- Queue order: tracks flagged `playNext` play first, alternating between requesters while preserving
  each requester's order. Remaining tracks use artist-spacing so the same artist does not play
  back-to-back when an alternative exists. Play now overrides the play-next rotation.
- Admins can reshuffle the upcoming queue from Home with **Shuffle queue** (keeps `playNext` tracks
  pinned at the front).
- Loop mode: mood and Party DJ tracks that finish naturally return to the tail; individual requests
  play once.
- Volume: anyone can change it. The last level is saved and restored when the server restarts.
- Downvoting removes a track immediately (and skips it when it is playing), removes it from the
  active mood, and each person may vote once per queue item.
- Upvoting promotes a track to play next and appends it to the active mood when it is missing.
- Selecting a mood replaces the upcoming queue with that mood and makes it the active mood that
  upvotes save into.
- Playback history: every track that finishes (`played`) or is skipped (`skipped`) stays queryable
  through `GET /api/queue/history`, newest first. Admins can turn that history into a mood in one
  step — see [Saving a mood from the playback history](#saving-a-mood-from-the-playback-history).

### Saving a mood from the playback history

A good night is easier to recreate than to plan. Once tracks have played, an admin can turn them
into a reusable playlist from **Admin → Save a mood from what was played**:

1. The panel lists recent plays, newest first, each one ticked by default.
2. Untick anything that did not land.
3. Name the mood and save it.

Rules:

- Tracks are stored in the order the room heard them (oldest first), not in the order shown.
- A song that played several times is saved once, at its first appearance.
- Songs deleted from the library disappear from the history with their queue items.
- The result is an ordinary mood: it can be renamed, selected, or deleted like any other.

The same thing over HTTP — the whole window, or an explicit selection:

```http
POST /api/moods/from-history
x-admin-pin: 1234
Content-Type: application/json

{ "name": "Friday night set", "limit": 25 }
{ "name": "Friday night set", "songIds": ["<song-id>", "<song-id>"] }
```

---

## Data Model

Prisma models backed by SQLite.

### `Song`

- Identity: `id`, `title`, `artist`, `album`, `genre`, `year`
- File: `filename`, `path`, `mimeType`
- Artwork: `artworkFilename`, `artworkMimeType`, `artworkPath`
- Metadata: `duration`, `uploadedBy`, `createdAt`
- External provenance: `sourceProvider`, `sourceId`, `sourceUrl`, `licenseUrl`
  (unique on `(sourceProvider, sourceId)` so an import cannot be duplicated)

### `QueueItem`

- `id`, `songId` (relation to `Song`), `requestedBy`, `requesterKey`, `status`, `playNext`, `loopEligible`
- `createdAt`, `updatedAt`
- Indexes: `(status, playNext, createdAt)`, `(status, createdAt)` and `(requesterKey, status)`

### `QueueItemVote`

- `queueItemId`, `voterKey`, `kind` (`down` or `up`), `createdAt`
- Unique constraint on `(queueItemId, voterKey)` so a requester cannot vote twice on the same item

### `Mood` / `MoodSong`

- `Mood`: `id`, `name`, `createdAt`, `updatedAt`
- `MoodSong`: ordered join rows (`moodId`, `songId`, `position`), unique per position and per song

### `AppSetting` / `FolderImport`

- `AppSetting`: key/value store for the selected audio output device, active mood, room volume and
  music storage root
- `FolderImport`: in-flight folder import bookkeeping used for crash recovery

---

## HTTP API

Base path: `/api`. Requests identify the caller with headers:

| Header | Purpose |
| --- | --- |
| `x-jukebox-user` | Display name/alias chosen on the join screen |
| `x-admin-pin` | Four-digit admin PIN; unlocks admin-only endpoints |

Errors are returned as `{ "error": "message" }` with a matching HTTP status.

### Server info

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/info` | Server name, version, `joinUrl` for the QR code, and `wifiSetup` while the setup hotspot is up (the password only for the kiosk on the box itself) |
| `GET` | `/api/health` | Liveness probe |
| `GET` | `/api/config` | Upload limits, allowed extensions, enabled integrations |

### Songs

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/songs?search=&genre=` | Search by title/artist/album/genre |
| `GET` | `/api/songs/genres` | Distinct genres for filter chips |
| `POST` | `/api/songs/upload` | Multipart: `file`, optional `title`, `artist`, `uploadedBy` |
| `GET` | `/api/songs/:id/artwork` | Cover image |
| `GET` | `/api/songs/:id/media` | Byte-range streaming for browser previews |
| `DELETE` | `/api/songs/:id` | Admin |

### Queue

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/queue` | `{ queue, nowPlaying }` from the caller's perspective |
| `GET` | `/api/queue/history?limit=` | Recently played or skipped tracks, newest first (`limit` 1-200, default 50) |
| `POST` | `/api/queue` | Enqueue `{ songId, playNext? }` |
| `DELETE` | `/api/queue/:id` | Remove one upcoming item (requester or admin) |
| `DELETE` | `/api/queue` | Admin clears the upcoming queue |
| `POST` | `/api/queue/shuffle` | Admin — reshuffles upcoming tracks (keeps `playNext` pins first) |
| `POST` | `/api/queue/:id/vote` | Downvote (removes the track) |
| `POST` | `/api/queue/:id/upvote` | Upvote (play next + save to the active mood) |
| `POST` | `/api/queue/:id/play-next` | Admin or requester |
| `POST` | `/api/queue/:id/remove-play-next` | Admin or requester |
| `POST` | `/api/queue/:id/skip` | Anyone |
| `POST` | `/api/queue/:id/seek` | Admin or requester |
| `POST` | `/api/queue/:id/loop` | Admin or requester |
| `POST` | `/api/queue/:id/volume` | Admin or requester |
| `POST` | `/api/queue/:id/pause` | Anyone |
| `POST` | `/api/queue/:id/resume` | Anyone |
| `POST` | `/api/queue/:id/start` | Anyone |
| `POST` | `/api/queue/:id/stop` | Anyone |
| `POST` | `/api/queue/:id/clear` | Admin clears the upcoming queue |
| `POST` | `/api/queue/:id/now-playing` | Play this track immediately |

### Player

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/player` | Current player state |
| `POST` | `/api/player/skip` | Anyone |
| `POST` | `/api/player/pause` | Anyone |
| `POST` | `/api/player/resume` | Anyone |
| `POST` | `/api/player/stop` | Anyone; stops the queue until someone starts it again |
| `POST` | `/api/player/start` | Anyone |
| `POST` | `/api/player/seek` | `{ positionSeconds }` |
| `POST` | `/api/player/volume` | `{ volume }` (0-100) |
| `POST` | `/api/player/loop` | `{ enabled }` |

### Moods

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/moods` | List moods with song counts |
| `GET` | `/api/moods/:id` | Mood with its ordered songs |
| `POST` | `/api/moods` | Admin |
| `GET` | `/api/moods/spotify-imports` | Admin — recent Spotify playlist import progress and track errors |
| `POST` | `/api/moods/spotify-imports` | Admin — start a public Spotify playlist import: `{ url }` |
| `POST` | `/api/moods/generate-preview` | Admin — preview analyzed library tracks: `{ seedId, durationMinutes, recordingId? }` (maximum 240 minutes) |
| `POST` | `/api/moods/seed-recordings` | Admin — find MusicBrainz recording choices: `{ seedId }` |
| `POST` | `/api/moods/similar-recordings` | Admin — fetch ListenBrainz Labs associations: `{ recordingId }` |
| `POST` | `/api/external/youtube/import` | Admin — import a reviewed video without requesting playback: `{ videoId, authorized: true, title?, channel? }` |
| `POST` | `/api/moods/from-history` | Admin — build a mood from the playback history: `{ name, limit? }` or `{ name, songIds }` |
| `PUT` | `/api/moods/:id` | Admin |
| `DELETE` | `/api/moods/:id` | Admin |
| `POST` | `/api/moods/:id/select` | Admin replaces the queue with this mood and makes it active |

### Admin

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/api/admin/auth` | Validate a PIN before storing it in the browser |
| `GET` | `/api/admin/dj-voice` | Whether the optional voice service is configured |
| `POST` | `/api/admin/dj-voice` | Generate and queue an admin shout-out: `{ text }` (1–250 characters) |
| `POST` | `/api/admin/dj-voice/clips/:id/queue` | Queue saved audio without regenerating |
| `POST` | `/api/admin/dj-voice/clips/:id/station` | Enable or disable a saved clip as a station ID: `{ enabled }` |
| `POST` | `/api/admin/dj-voice/schedule` | Configure station IDs: `{ enabled, intervalMinutes }` (1–1440) |
| `GET` | `/api/admin/settings/audio-output` | Current device plus the devices mpv reports |
| `POST` | `/api/admin/settings/audio-output` | `{ deviceId }`, applied live when possible |
| `GET` | `/api/admin/storage` | Upload/artwork file counts, bytes, and orphan counts |
| `POST` | `/api/admin/storage/prune` | Delete files no song references any more |
| `GET` | `/api/admin/storage/location` | Current music folder, free/total space, and the detected drives |
| `POST` | `/api/admin/storage/location` | `{ root, move? }` or `{ useDefault: true, move? }` to repoint the library |
| `GET` | `/api/admin/wifi` | Current Wi-Fi (network, signal, IP), Ethernet, setup hotspot, last join attempt, saved networks |
| `GET` | `/api/admin/wifi/networks?rescan=1` | Nearby networks, strongest first (`cached: true` while the hotspot is up) |
| `POST` | `/api/admin/wifi/connect` | `{ ssid, password?, hidden? }`; `202` when sent from the setup hotspot, which drops as the radio switches |
| `DELETE` | `/api/admin/wifi/saved/:uuid` | Forget a saved network |

### YouTube downloads

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/external/youtube` | yt-dlp availability, version and limits |
| `GET` | `/api/external/youtube/search?q=` | Top 10 YouTube videos for `q` (or the video a pasted link points at), each with `songId` when already in the library |
| `POST` | `/api/external/youtube/songs` | `{ videoId, title?, channel?, playNext? }` → `201 { song, item }` if already in the library, else `202` with the job; queued when ready |
| `GET` | `/api/external/youtube/jobs` | Recent download jobs (newest first) |
| `POST` | `/api/external/youtube/download` | `{ url, folderName?, mode: "audio"\|"video", playlist? }` → `202` with the job |
| `DELETE` | `/api/external/youtube/jobs/:id` | Cancel a queued or running download |

### Chat

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/chat` | `{ messages, presence }` — the last 100 messages and who is connected |
| `POST` | `/api/chat` | `{ body }` — post a message (a display name is required) |
| `DELETE` | `/api/chat` | Admin clears the board |

---

## WebSocket Contract

Socket.IO is used for live updates. Clients pass their name (and PIN, when known) in the connection
`auth` payload so queue broadcasts are personalized.

**Server → client**

- `queue:updated` — `{ queue, nowPlaying }`
- `player:state` — full player state
- `player:now-playing` — the playing song or `null`
- `song:uploaded` — a newly uploaded or imported song
- `songs:updated` — the library changed (import or deletion)
- `moods:updated` — `{ moods }`
- `chat:snapshot` — `{ messages, presence }`, sent on connect
- `chat:message` — one new chat message
- `chat:presence` — `{ presence }` whenever somebody connects or disconnects
- `chat:cleared` — an admin wiped the chat board
- `ytdlp:job` — a YouTube download job snapshot (progress, status, resulting mood name)
- `wifi:status` — `{ lastAttempt }` while joining a Wi-Fi network and when it finishes
- `player:error` — `{ message }`

**Client → server**

- `queue:refresh`
- `player:refresh`
- `moods:refresh`
- `chat:refresh`

---

## Deploying on Ubuntu

For the existing `music.local` server, use the [production deployment runbook](deploy/DEPLOYMENT.md)
instead of assuming the server checkout is clean. It covers backups, updates, verification and
rollback, including the Party DJ Python environment.

Single process: the server serves the built web app, so only `apps/server` needs to run.

```bash
sudo apt update
sudo apt install -y git nodejs npm mpv ffmpeg
# optional, only for the YouTube download tab
sudo apt install -y yt-dlp

git clone https://github.com/omis28ca/jukie.git
cd jukie/apps/server
cp .env.example .env
$EDITOR .env          # set ADMIN_PIN, HOST=0.0.0.0, PUBLIC_URL, STORAGE_ROOT
npm install
npm run prisma:generate
npm run prisma:push

cd ../web
npm install
npm run build         # writes apps/web/dist, which the server picks up automatically

cd ../server
npm start             # or: npx pm2 start ecosystem.config.cjs
```

Notes for a headless box:

- Playback happens on the **server**, so the machine needs a working audio output and the service
  user must be in the `audio` group. Pick the device from `/admin` once it is running.
- `mpv`, `ffprobe` and `ffmpeg` are expected on `PATH`; override with `PLAYER_EXEC`,
  `AUDIO_PROBE_EXEC` and `AUDIO_TRANSCODE_EXEC` if they live elsewhere.
- `STORAGE_ROOT` (or the drive picker in `/admin`) should point at the mount that holds the music —
  `uploads/`, `artwork/` and `imports/` are created inside it.
- Open the port for the LAN: `sudo ufw allow 3000/tcp`. Set `PUBLIC_URL` so the join QR code points
  at the LAN address rather than `localhost`, and set `TRUST_PROXY` when nginx sits in front.
- `ecosystem.config.cjs` is ready for pm2 (`pm2 start ecosystem.config.cjs && pm2 save && pm2 startup`);
  a plain systemd unit running `node src/index.js` from `apps/server` works just as well.
- Before updating, inspect the worktree and back up the application and database. Do not pull over
  uncommitted deployment changes; see the [production runbook](deploy/DEPLOYMENT.md).

### Moving to a new location (Wi-Fi setup)

**Admin → Wi-Fi** shows the current network and lets an admin scan, join a network (with its
password, or a hidden one by name), switch between saved networks and forget old ones. It drives
NetworkManager through `nmcli`, so the account that runs the server needs permission to manage
networking. That, and the setup hotspot below, come from `deploy/wifi-setup`:

```bash
sudo deploy/wifi-setup/install.sh            # server user defaults to the sudo caller
```

The installer adds:

- `/etc/polkit-1/rules.d/50-irdj-network.rules` — lets the server user manage NetworkManager
  without a password prompt.
- `irdj-wifi-setup.service` running `/usr/local/bin/irdj-wifi-setup` — if the box has no Wi-Fi or
  Ethernet connection for 90 seconds (`OFFLINE_GRACE`), it starts its own **IrDJ-Setup** Wi-Fi
  hotspot. With nobody on the hotspot for 5 minutes (`IDLE_RETRY`), it drops the hotspot for a
  minute to retry the saved networks, then brings it back.
- `/etc/irdj/wifi-setup.conf` — hotspot name, password (generated at install and printed once),
  interface, and the timings above. Restart `irdj-wifi-setup` after editing it.

After a move:

1. Power the box on. After about 90 seconds the kiosk screen shows a **Wi-Fi setup** card with a QR
   code and the hotspot password.
2. Scan the QR code with a phone (or join **IrDJ-Setup** by hand), then open the address on the
   card — `http://10.42.0.1:3000/admin`.
3. Enter the admin PIN and pick the location's network under **Wi-Fi**. The radio cannot scan
   while it is a hotspot, so the list is the one saved just before the hotspot started; use
   **Join a hidden network** for anything missing.
4. The phone loses the hotspot as the box switches over. The kiosk confirms the new connection (or
   the hotspot returns with the error so you can try again). Join the same network on the phone to
   keep using IrDJ; the Cloudflare tunnel reconnects on its own once there is internet.

Plugging in Ethernet also works: the hotspot never starts while any wired or Wi-Fi connection is
up. `sudo irdj-wifi-setup start|stop|status` controls the hotspot by hand.

### Remote access with Cloudflare Tunnel

To reach IrDJ from a public domain when the box sits on a dynamic IP or behind a firewall/CGNAT,
run a Cloudflare Tunnel. `cloudflared` dials out to Cloudflare, so no inbound ports or DNS updates
are needed. The domain's DNS must be hosted on Cloudflare.

```bash
# install (Debian/Ubuntu, any architecture)
sudo mkdir -p --mode=0755 /usr/share/keyrings
curl -fsSL https://pkg.cloudflare.com/cloudflare-public-v2.gpg \
  | sudo tee /usr/share/keyrings/cloudflare-public-v2.gpg >/dev/null
echo 'deb [signed-by=/usr/share/keyrings/cloudflare-public-v2.gpg] https://pkg.cloudflare.com/cloudflared any main' \
  | sudo tee /etc/apt/sources.list.d/cloudflared.list
sudo apt update && sudo apt install -y cloudflared

cloudflared tunnel login                      # opens a URL; pick the domain
cloudflared tunnel create jukie               # writes ~/.cloudflared/<tunnel-id>.json
cloudflared tunnel route dns jukie jukie.example.com
```

Copy the credentials file to `/etc/cloudflared/` and create `/etc/cloudflared/config.yml`:

```yaml
tunnel: <tunnel-id>
credentials-file: /etc/cloudflared/<tunnel-id>.json
ingress:
  - hostname: jukie.example.com
    service: http://localhost:3000
  - service: http_status:404
```

```bash
sudo cloudflared tunnel --config /etc/cloudflared/config.yml ingress validate
sudo cloudflared service install              # systemd unit, starts on boot
```

Then set `PUBLIC_URL=https://jukie.example.com` and `TRUST_PROXY=loopback` in `apps/server/.env`
and restart the server, so the join QR code uses the public URL and rate limits see real client
IPs. The admin area is then internet-facing behind only `ADMIN_PIN`; consider Cloudflare Access in
front of it. Check the tunnel with `systemctl status cloudflared` / `journalctl -u cloudflared -f`.

---

## Operational Notes

- `pause`, `resume`, and `volume` use `mpv` IPC via `--input-ipc-server` over a Unix socket (a named
  pipe on Windows).
- If the IPC socket is not ready yet (roughly the first second of a track), pause/resume falls back
  to `SIGSTOP`/`SIGCONT`.
- IPC socket files are written to `$TMPDIR` (typically `/tmp`) and cleaned up after each track.
- Volume changes mid-track apply immediately over IPC and persist to the next track.
- Shutdown waits for `mpv` to exit before disconnecting the database. The active IPC endpoint is
  persisted so startup can stop orphaned playback before resuming the queue.
