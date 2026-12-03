import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";

let tempDir;
let prisma;
let spotify;
let app;
const playlistId = "7m9Kx3Jtn42MivBD6Y0UDk";
const playlistUrl = `https://open.spotify.com/playlist/${playlistId}?si=example`;

function embed(tracks) {
  const entity = { type: "playlist", id: playlistId, name: "Test playlist", trackList: tracks };
  return `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { state: { data: { entity } } } }
  })}</script>`;
}

function statePage(total) {
  return `<script id="initialState">${Buffer.from(JSON.stringify({
    entities: { items: { [`spotify:playlist:${playlistId}`]: { content: { totalCount: total } } } }
  })).toString("base64")}</script>`;
}

before(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "irdj-spotify-"));
  process.env.DATABASE_URL = `file:${join(tempDir, "test.db").replaceAll("\\", "/")}`;
  process.env.ADMIN_PIN = "7531";
  execFileSync(process.execPath, [join(process.cwd(), "node_modules", "prisma", "build", "index.js"),
    "db", "push", "--skip-generate"], { cwd: process.cwd(), env: process.env, stdio: "pipe" });
  ({ prisma } = await import("../src/db.js"));
  spotify = await import("../src/services/spotify-moods.js");
  const { setRuntime } = await import("../src/runtime.js");
  setRuntime({ realtime: { broadcastMoods: async () => {} }, logger: { error() {} } });
  const { moodRoutes } = await import("../src/routes/moods.js");
  app = Fastify();
  await app.register(moodRoutes);
  await app.ready();
});

after(async () => {
  await app?.close();
  await prisma?.$disconnect();
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

test("validates URLs and reads public Spotify embed metadata without redirects", async () => {
  assert.equal(spotify.spotifyPlaylistId(playlistUrl), playlistId);
  for (const url of ["https://open.spotify.com.evil.test/playlist/" + playlistId,
    "http://open.spotify.com/playlist/" + playlistId, "https://open.spotify.com/track/" + playlistId,
    "https://user@open.spotify.com/playlist/" + playlistId, "not a url"]) {
    assert.throws(() => spotify.spotifyPlaylistId(url), { statusCode: 400 });
  }
  const track = { uri: "spotify:track:abc", title: "Song", subtitle: "Artist", duration: 123000 };
  const parsed = await spotify.fetchSpotifyPlaylist(playlistUrl, async (url, options) => {
    assert.ok([`https://open.spotify.com/embed/playlist/${playlistId}`,
      `https://open.spotify.com/playlist/${playlistId}`].includes(url));
    assert.equal(options.redirect, "error");
    return new Response(url.includes("/embed/") ? embed([track]) : statePage(1), { status: 200 });
  });
  assert.equal(parsed.name, "Test playlist");
  assert.deepEqual(parsed.tracks.map(({ title, artist, duration }) => ({ title, artist, duration })),
    [{ title: "Song", artist: "Artist", duration: 123 }]);
  const fetchLarge = (total) => async (url) => new Response(url.includes("/embed/")
    ? embed(Array(100).fill(track)) : statePage(total), { status: 200 });
  assert.equal((await spotify.fetchSpotifyPlaylist(playlistUrl, fetchLarge(100))).tracks.length, 100);
  await assert.rejects(spotify.fetchSpotifyPlaylist(playlistUrl, fetchLarge(150)), { statusCode: 422 });
  assert.throws(() => spotify.spotifyPlaylistTotal("bad html", playlistId), { statusCode: 502 });
  assert.throws(() => spotify.parseSpotifyEmbed("bad html", playlistId), { statusCode: 502 });
});

test("matches precise titles and artists, not live, different versions, or mismatched durations", () => {
  const track = { title: "A Song", artist: "First, Second", duration: 200 };
  const candidates = [
    { videoId: "abcdefghijk", title: "First - A Song (Remix)", duration: 200 },
    { videoId: "abcdefghijk", title: "First - A Song", isLive: true, duration: 200 },
    { videoId: "abcdefghijk", title: "First - A Song", duration: 500 },
    { videoId: "12345678901", title: "First - A Song (Official Audio)", duration: 205 }
  ];
  assert.equal(spotify.findYoutubeMatch(track, candidates).videoId, "12345678901");
  assert.equal(spotify.findYoutubeMatch(track, candidates.slice(0, 3)), null);
  assert.ok(spotify.findYoutubeMatch({ title: "Put It On Me", artist: "Ja Rule, Vita", duration: 263 },
    [{ videoId: "abcdefghijk", title: "Ja Rule - Put It On Me (Official Music Video) ft. Vita, Lil' Mo", duration: 285 }]));
  assert.ok(spotify.findYoutubeMatch({ title: "I'm Good (Blue)", artist: "David Guetta, Bebe Rexha", duration: 176 },
    [{ videoId: "abcdefghijk", title: "David Guetta & Bebe Rexha - I'm Good (Blue) [Official Music Video]", duration: 178 }]));
  assert.equal(spotify.findLibraryTrack(track, [
    { id: "wrong", title: "A Song", artist: "Unrelated" },
    { id: "correct", title: "A Song", artist: "Second" }
  ]).id, "correct");
});

test("imports missing songs without playback, creates an ordered partial mood, and records failures", async () => {
  const existing = await prisma.song.create({ data: { title: "Existing", artist: "Artist",
    filename: "existing.mp3", path: "existing.mp3" } });
  const downloaded = await prisma.song.create({ data: { title: "Downloaded", artist: "Someone",
    filename: "downloaded.mp3", path: "downloaded.mp3" } });
  const makeTrack = (title, artist) => ({ title, artist, duration: 200, uri: "spotify:track:abc",
    status: "pending", songId: null, error: null });
  const job = { id: "test-import", name: "Playlist", status: "running",
    tracks: [makeTrack("Existing", "Artist"), makeTrack("New", "Artist"), makeTrack("Missing", "Artist"),
      makeTrack("Existing", "Artist"), makeTrack("Broken", "Artist")] };
  const downloadRequests = [];
  await spotify.processSpotifyMood(job, { isAdmin: true, name: "Admin" }, {
    search: async (query) => query.includes("Missing") ? [] : [{
      videoId: query.includes("Broken") ? "12345678901" : "abcdefghijk",
      title: query.includes("Broken") ? "Artist - Broken" : "Artist - New", duration: 200
    }],
    download: async (request) => { downloadRequests.push(request); return { id: request.videoId }; },
    wait: async (id) => id === "12345678901" ? { status: "failed", error: "Download failed" }
      : { status: "completed", songId: downloaded.id }
  });
  assert.equal(job.status, "completed");
  assert.deepEqual(job.tracks.map((entry) => entry.status), ["ready", "ready", "failed", "duplicate", "failed"]);
  assert.equal(job.tracks[2].error, "No confident YouTube match found");
  assert.equal(job.tracks[4].error, "Download failed");
  assert.ok(downloadRequests.every((request) => request.importOnly && request.viewer.isAdmin));
  const mood = await prisma.mood.findUnique({ where: { id: job.moodId }, include: { songs: { orderBy: { position: "asc" } } } });
  assert.deepEqual(mood.songs.map((entry) => entry.songId), [existing.id, downloaded.id]);
  const stored = JSON.parse((await prisma.appSetting.findUnique({ where: { key: `spotifyMoodImport.${job.id}` } })).value);
  assert.equal(stored.status, "completed");
  assert.equal(stored.moodId, mood.id);
});

test("Spotify import endpoints require an authenticated admin", async () => {
  for (const method of ["GET", "POST"]) {
    const response = await app.inject({ method, url: "/api/moods/spotify-imports",
      ...(method === "POST" ? { payload: { url: playlistUrl, isAdmin: true } } : {}) });
    assert.equal(response.statusCode, 401);
  }
  const response = await app.inject({ method: "POST", url: "/api/moods/spotify-imports",
    headers: { "x-admin-pin": "7531" }, payload: { url: "https://example.com/playlist" } });
  assert.equal(response.statusCode, 400);
});

test("admin starts a persisted import and an existing track creates a mood", async () => {
  const previousFetch = globalThis.fetch;
  const track = { uri: "spotify:track:abc", title: "Existing", subtitle: "Artist", duration: 200000 };
  globalThis.fetch = async (url) => new Response(url.includes("/embed/") ? embed([track]) : statePage(1), { status: 200 });
  try {
    const response = await app.inject({ method: "POST", url: "/api/moods/spotify-imports",
      headers: { "x-admin-pin": "7531" }, payload: { url: playlistUrl } });
    assert.equal(response.statusCode, 202, response.body);
    const id = response.json().job.id;
    let job;
    const deadline = Date.now() + 5000;
    do {
      const list = await app.inject({ method: "GET", url: "/api/moods/spotify-imports",
        headers: { "x-admin-pin": "7531" } });
      job = list.json().jobs.find((entry) => entry.id === id);
      if (job?.status !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    } while (Date.now() < deadline);
    assert.equal(job.status, "completed");
    assert.equal(job.tracks[0].status, "ready");
    assert.ok(await prisma.mood.findUnique({ where: { id: job.moodId } }));
  } finally { globalThis.fetch = previousFetch; }
});

test("zero successful tracks do not create an empty mood and interrupted jobs are recorded", async () => {
  const job = { id: "failed-import", name: "Empty", status: "running",
    tracks: [{ title: "Unknown", artist: "Unknown", uri: "spotify:track:abc", status: "pending" }] };
  await spotify.processSpotifyMood(job, { isAdmin: true }, { search: async () => [] });
  assert.equal(job.status, "failed");
  assert.equal(job.moodId, undefined);
  assert.equal(job.tracks[0].status, "failed");
  const interrupted = { id: "interrupted", status: "running", tracks: [] };
  await prisma.appSetting.create({ data: {
    key: "spotifyMoodImport.interrupted", value: JSON.stringify(interrupted)
  } });
  await spotify.recoverSpotifyMoodImports();
  const saved = JSON.parse((await prisma.appSetting.findUnique({
    where: { key: "spotifyMoodImport.interrupted" }
  })).value);
  assert.equal(saved.status, "interrupted");
  assert.match(saved.error, /start the playlist import again/i);
});
