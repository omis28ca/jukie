import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";

let app;
let prisma;
let tempDir;
let song;
let mood;
let queue;
let clearQueue;
let selectMood;
const admin = { "x-admin-pin": "7531", "x-jukebox-user": "Admin" };
const guest = { "x-jukebox-user": "Guest" };

before(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "irdj-auth-"));
  process.env.DATABASE_URL = `file:${join(tempDir, "test.db").replaceAll("\\", "/")}`;
  process.env.ADMIN_PIN = admin["x-admin-pin"];
  process.env.DJ_VOICE_API_KEY = "test-key";
  process.env.DJ_VOICE_ID = "test-voice";
  process.env.PLAYER_STATE_FILE = join(tempDir, "player-state.json");
  const prismaCli = join(process.cwd(), "node_modules", "prisma", "build", "index.js");
  execFileSync(process.execPath, [prismaCli, "db", "push", "--skip-generate"], {
    cwd: process.cwd(),
    env: process.env,
    stdio: "pipe"
  });

  ({ prisma } = await import("../src/db.js"));
  const { setRuntime } = await import("../src/runtime.js");
  ({ clearQueue } = await import("../src/services/queue.js"));
  ({ selectMood } = await import("../src/services/moods.js"));
  const { queueRoutes } = await import("../src/routes/queue.js");
  const { moodRoutes } = await import("../src/routes/moods.js");
  const { adminRoutes } = await import("../src/routes/admin.js");
  const { externalRoutes } = await import("../src/routes/external.js");
  setRuntime({
    realtime: { broadcastQueue: async () => {}, broadcastMoods: async () => {} },
    player: { start: async () => {}, ensurePlaying: async () => {} }
  });
  app = Fastify();
  await app.register(queueRoutes);
  await app.register(moodRoutes);
  await app.register(adminRoutes);
  await app.register(externalRoutes);
  await app.ready();

  song = await prisma.song.create({ data: { title: "Test", filename: "test.mp3", path: "test.mp3" } });
  mood = await prisma.mood.create({
    data: { name: "Test mood", songs: { create: [{ songId: song.id, position: 0 }] } }
  });
});

after(async () => {
  await app?.close();
  await prisma?.$disconnect();
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

test("song repeat interval is admin-only and follows playback history", async () => {
  const { getRepeatBlockedSongIds, recordSongStart } = await import("../src/services/song-repeat.js");
  const { setRuntime } = await import("../src/runtime.js");
  setRuntime({ player: { ensurePlaying: async () => {} } });
  const url = "/api/admin/settings/song-repeat";
  assert.equal((await app.inject({ method: "GET", url, headers: guest })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url, headers: guest, payload: { minutes: 1 } })).statusCode, 401);
  assert.equal((await app.inject({ method: "GET", url, headers: admin })).json().minutes, 60);
  for (const minutes of [-1, 1.5, 10081, "60"]) {
    assert.equal((await app.inject({ method: "POST", url, headers: admin, payload: { minutes } })).statusCode, 400);
  }
  await recordSongStart(prisma, song.id);
  assert.ok((await getRepeatBlockedSongIds(prisma, [song.id])).has(song.id));
  assert.equal((await app.inject({ method: "POST", url, headers: admin, payload: { minutes: 1 } })).statusCode, 200);
  const key = `playback.lastStarted.${song.id}`;
  await prisma.appSetting.update({ where: { key }, data: { value: new Date(Date.now() - 61000).toISOString() } });
  assert.equal((await getRepeatBlockedSongIds(prisma, [song.id])).has(song.id), false);
  await prisma.queueItem.create({ data: { songId: song.id, status: "skipped" } });
  assert.ok((await getRepeatBlockedSongIds(prisma, [song.id])).has(song.id));
  assert.equal((await app.inject({ method: "POST", url, headers: admin, payload: { minutes: 0 } })).statusCode, 200);
  assert.equal((await getRepeatBlockedSongIds(prisma, [song.id])).has(song.id), false);
  assert.equal((await getRepeatBlockedSongIds(prisma, [song.id], song.id)).has(song.id), false);
  await prisma.queueItem.deleteMany();
  await prisma.appSetting.deleteMany({ where: { key: { in: [key, "queue.songRepeatMinutes"] } } });
});

test("DJ voice generation is admin-only and validates input", async () => {
  const { setRuntime } = await import("../src/runtime.js");
  let queued = 0;
  setRuntime({ player: {
    getState: () => ({ state: "playing", nowPlaying: { id: "song" }, announcement: null, transition: null }),
    queueAnnouncement: async (_path, directory) => {
      queued += 1;
      await rm(directory, { recursive: true, force: true });
    }
  } });
  const previousFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return new Response(Buffer.from("audio"), { headers: { "content-type": "audio/mpeg" } });
  };
  try {
    for (const method of ["GET", "POST"]) {
      const response = await app.inject({ method, url: "/api/admin/dj-voice", headers: guest,
        ...(method === "POST" ? { payload: { text: "hello" } } : {}) });
      assert.equal(response.statusCode, 401);
    }
    assert.equal(requests, 0);
    assert.equal((await app.inject({ method: "POST", url: "/api/admin/dj-voice", headers: admin,
      payload: { text: " " } })).statusCode, 400);
    const response = await app.inject({ method: "POST", url: "/api/admin/dj-voice", headers: admin,
      payload: { text: "Hello party!" } });
    assert.equal(response.statusCode, 202);
    assert.equal(queued, 1);
    assert.equal(requests, 1);
    assert.deepEqual(response.json().history.map((entry) => entry.text), ["Hello party!"]);
    const voiceStatus = (await app.inject({ method: "GET", url: "/api/admin/dj-voice", headers: admin })).json();
    assert.equal(voiceStatus.clips.length, 1);
    const clipId = voiceStatus.clips[0].id;
    for (const url of [`/api/admin/dj-voice/clips/${clipId}/queue`, `/api/admin/dj-voice/clips/${clipId}/station`, "/api/admin/dj-voice/schedule"]) {
      assert.equal((await app.inject({ method: "POST", url, headers: guest, payload: { enabled: true, intervalMinutes: 15 } })).statusCode, 401);
    }
    assert.equal((await app.inject({ method: "POST", url: `/api/admin/dj-voice/clips/${clipId}/queue`, headers: admin })).statusCode, 202);
    assert.equal(requests, 1, "replaying a saved clip must not call ElevenLabs");
    const station = await app.inject({ method: "POST", url: `/api/admin/dj-voice/clips/${clipId}/station`, headers: admin, payload: { enabled: true } });
    assert.equal(station.json().clips[0].stationId, true);
    assert.equal((await app.inject({ method: "POST", url: "/api/admin/dj-voice/schedule", headers: admin,
      payload: { enabled: true, intervalMinutes: 0 } })).statusCode, 400);
    const schedule = await app.inject({ method: "POST", url: "/api/admin/dj-voice/schedule", headers: admin,
      payload: { enabled: true, intervalMinutes: 15 } });
    assert.equal(schedule.json().intervalMinutes, 15);
    await prisma.appSetting.update({ where: { key: "djVoice.stationSchedule" },
      data: { value: JSON.stringify({ enabled: true, intervalMinutes: 15, lastQueuedAt: new Date(Date.now() - 16 * 60000).toISOString() }) } });
    const deadline = Date.now() + 7000;
    while (queued < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(queued, 3, "due station ID should be queued");
    assert.equal(requests, 1, "station ID must not call ElevenLabs");
    let disabled;
    do {
      disabled = await app.inject({ method: "POST", url: "/api/admin/dj-voice/schedule", headers: admin,
        payload: { enabled: false, intervalMinutes: 15 } });
      if (disabled.statusCode === 409) await new Promise((resolve) => setTimeout(resolve, 50));
    } while (disabled.statusCode === 409 && Date.now() < deadline);
    assert.equal(disabled.statusCode, 200);
    for (let i = 1; i <= 11; i += 1) {
      const next = await app.inject({ method: "POST", url: "/api/admin/dj-voice", headers: admin,
        payload: { text: `  Shout-out ${i}  ` } });
      assert.equal(next.statusCode, 202);
    }
    const history = (await app.inject({ method: "GET", url: "/api/admin/dj-voice", headers: admin })).json().history;
    assert.equal(history.length, 10);
    assert.deepEqual(history.map((entry) => entry.text),
      Array.from({ length: 10 }, (_, index) => `Shout-out ${11 - index}`));
    assert.ok(history.every((entry) => Number.isFinite(Date.parse(entry.queuedAt))));
    const saved = await prisma.appSetting.findUnique({ where: { key: "djVoice.shoutoutHistory" } });
    assert.deepEqual(JSON.parse(saved.value), history);
    globalThis.fetch = async () => new Response("error", { status: 500 });
    assert.equal((await app.inject({ method: "POST", url: "/api/admin/dj-voice", headers: admin,
      payload: { text: "Not queued" } })).statusCode, 502);
    assert.deepEqual((await app.inject({ method: "GET", url: "/api/admin/dj-voice", headers: admin })).json().history, history);
    globalThis.fetch = async () => new Response(Buffer.from("audio"), { headers: { "content-type": "audio/mpeg" } });
    const transaction = prisma.$transaction;
    let transactionCalls = 0;
    prisma.$transaction = async (...args) => {
      transactionCalls += 1;
      if (transactionCalls === 2) throw new Error("database unavailable");
      return transaction.apply(prisma, args);
    };
    try {
      const partial = await app.inject({ method: "POST", url: "/api/admin/dj-voice", headers: admin,
        payload: { text: "Queued but not saved" } });
      assert.equal(partial.statusCode, 202);
      assert.deepEqual(partial.json(), { queued: true, history: null });
    } finally {
      prisma.$transaction = transaction;
    }
  } finally {
    globalThis.fetch = previousFetch;
    setRuntime({ player: { start: async () => {}, ensurePlaying: async () => {} } });
  }
});

test("mood generation preview requires admin", async () => {
  for (const url of ["/api/moods/generate-preview", "/api/moods/seed-recordings", "/api/moods/similar-recordings"]) {
    const response = await app.inject({ method: "POST", url, headers: guest,
      payload: { seedId: song.id, durationMinutes: 60 } });
    assert.equal(response.statusCode, 401);
  }
});

test("requester queue limits are configurable, atomic, and do not limit admins", async () => {
  const { setRuntime } = await import("../src/runtime.js");
  setRuntime({ player: { start: async () => {}, ensurePlaying: async () => {} } });
  const settings = "/api/admin/settings/queue-limit";
  const enqueue = (headers) => app.inject({ method: "POST", url: "/api/queue", headers, payload: { songId: song.id } });
  try {
    assert.equal((await app.inject({ method: "GET", url: settings, headers: guest })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: settings, headers: guest, payload: { limit: 3 } })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: settings, headers: admin })).json().limit, 5);
    for (const limit of [0, 1001, 1.5, "5"]) {
      assert.equal((await app.inject({ method: "POST", url: settings, headers: admin, payload: { limit } })).statusCode, 400);
    }
    await prisma.queueItem.create({ data: { songId: song.id, requesterKey: "Guest", status: "playing" } });
    const responses = await Promise.all(Array.from({ length: 8 }, () => enqueue(guest)));
    assert.equal(responses.filter((response) => response.statusCode === 201).length, 5);
    assert.equal(responses.filter((response) => response.statusCode === 429).length, 3);
    assert.match(responses.find((response) => response.statusCode === 429).json().message, /5 songs waiting/);
    assert.equal((await enqueue({ "x-jukebox-user": "Other" })).statusCode, 201);
    for (let i = 0; i < 7; i += 1) assert.equal((await enqueue(admin)).statusCode, 201);
    assert.equal(await prisma.queueItem.count({ where: { status: "queued", loopEligible: true } }), 0);
    const waiting = await prisma.queueItem.findFirstOrThrow({ where: { requesterKey: "Guest", status: "queued" } });
    assert.equal((await app.inject({ method: "DELETE", url: `/api/queue/${waiting.id}`, headers: guest })).statusCode, 200);
    assert.equal((await enqueue(guest)).statusCode, 201);
    assert.equal((await app.inject({ method: "POST", url: settings, headers: admin, payload: { limit: 2 } })).json().limit, 2);
    assert.equal((await enqueue(guest)).statusCode, 429);
    const videoId = "abcdefghijk";
    await prisma.song.update({ where: { id: song.id }, data: { sourceProvider: "youtube", sourceId: videoId } });
    const youtube = await app.inject({ method: "POST", url: "/api/external/youtube/songs", headers: admin,
      payload: { videoId } });
    assert.equal(youtube.statusCode, 201);
    assert.equal((await prisma.queueItem.findFirstOrThrow({
      where: { songId: song.id, requesterKey: "Admin", status: "queued" },
      orderBy: { createdAt: "desc" }
    })).loopEligible, false);
    assert.equal((await app.inject({ method: "POST", url: "/api/external/youtube/songs", headers: guest,
      payload: { videoId } })).statusCode, 429);
    assert.equal((await app.inject({ method: "POST", url: "/api/external/youtube/songs", headers: guest,
      payload: { videoId: "zzzzzzzzzzz" } })).statusCode, 429);
  } finally {
    await prisma.queueItem.deleteMany();
    await prisma.appSetting.deleteMany({ where: { key: "queue.requesterLimit" } });
    await prisma.song.update({ where: { id: song.id }, data: { sourceProvider: null, sourceId: null } });
  }
});

test("scheduled announcement endpoints require admin", async () => {
  for (const [method, url] of [["GET", "/api/admin/announcements"], ["POST", "/api/admin/announcements"],
    ["POST", "/api/admin/announcements/123/enabled"], ["POST", "/api/admin/announcements/123/speed"],
    ["POST", "/api/admin/announcements/123/interval"], ["DELETE", "/api/admin/announcements/123"]]) {
    const response = await app.inject({ method, url, headers: guest, ...(method === "POST" ? { payload: {} } : {}) });
    assert.equal(response.statusCode, 401);
  }
  const status = await app.inject({ method: "GET", url: "/api/admin/announcements", headers: admin });
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().configured, false);
  assert.equal((await app.inject({ method: "POST", url: "/api/admin/announcements", headers: admin,
    payload: { text: "test", intervalMinutes: 0, repeatCount: null } })).statusCode, 400);
});

test("invalid saved announcement records are rejected", async () => {
  const { listAnnouncements } = await import("../src/services/scheduled-announcements.js");
  const valid = { id: "b9d1c26c-f489-4a2d-b3c8-33209822b88e", text: "Test", durationSeconds: 2,
    intervalMinutes: 1, repeatCount: null, playedCount: 0, enabled: true,
    nextAt: new Date().toISOString(), lastError: null };
  const read = (items) => listAnnouncements({ appSetting: { findUnique: async () => ({ value: JSON.stringify(items) }) } });
  assert.deepEqual(await read([valid]), [{ ...valid, speed: 1, intervalSeconds: 60 }]);
  for (const bad of [
    { ...valid, id: "../outside" }, { ...valid, durationSeconds: 121 },
    { ...valid, nextAt: "not a date" }, { ...valid, intervalMinutes: 0 },
    { ...valid, repeatCount: 1, playedCount: 1 }, { ...valid, lastError: {} }, { ...valid, speed: 0.4 },
    { ...valid, intervalSeconds: 4 }, { ...valid, intervalSeconds: 86401 }
  ]) await assert.rejects(read([bad]), /Invalid announcement schedule/);
  await assert.rejects(read([valid, valid]), /Invalid announcement schedule/);
});

test("saved announcement intervals support seconds and preserve legacy schedules", async () => {
  const { requireAnnouncementInterval } = await import("../src/services/scheduled-announcements.js");
  assert.equal(requireAnnouncementInterval(5), 5);
  assert.equal(requireAnnouncementInterval(3600), 3600);
  for (const value of [4, 3601, 5.5, "5", null]) assert.throws(() => requireAnnouncementInterval(value), { statusCode: 400 });
  const id = "b9d1c26c-f489-4a2d-b3c8-33209822b88e";
  const item = { id, text: "Test", durationSeconds: 2, intervalMinutes: 120, repeatCount: null, playedCount: 0,
    enabled: false, nextAt: new Date().toISOString(), lastError: null };
  await prisma.appSetting.upsert({ where: { key: "announcements.schedules" },
    create: { key: "announcements.schedules", value: JSON.stringify([item]) }, update: { value: JSON.stringify([item]) } });
  try {
    let response = await app.inject({ method: "GET", url: "/api/admin/announcements", headers: admin });
    assert.equal(response.json().announcements[0].intervalSeconds, 7200);
    const url = `/api/admin/announcements/${id}/interval`;
    for (const intervalSeconds of [4, 3601, 5.5, "5", null]) {
      response = await app.inject({ method: "POST", url, headers: admin, payload: { intervalSeconds } });
      assert.equal(response.statusCode, 400);
    }
    response = await app.inject({ method: "POST", url, headers: admin, payload: { intervalSeconds: 5 } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().announcement.intervalSeconds, 5);
    response = await app.inject({ method: "POST", url: `/api/admin/announcements/${id}/enabled`, headers: admin, payload: { enabled: true } });
    assert.equal(response.statusCode, 200);
    const delay = Date.parse(response.json().announcement.nextAt) - Date.now();
    assert.ok(delay > 4000 && delay <= 5000, `unexpected first-play delay ${delay}`);
  } finally { await prisma.appSetting.deleteMany({ where: { key: "announcements.schedules" } }); }
});

test("saved announcement speed can be adjusted without synthesis", async () => {
  const id = "b9d1c26c-f489-4a2d-b3c8-33209822b88e";
  const item = { id, text: "Test", durationSeconds: 2, intervalMinutes: 1, repeatCount: null, playedCount: 0,
    enabled: false, nextAt: new Date().toISOString(), lastError: null };
  await prisma.appSetting.upsert({ where: { key: "announcements.schedules" },
    create: { key: "announcements.schedules", value: JSON.stringify([item]) }, update: { value: JSON.stringify([item]) } });
  const previousFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests += 1; throw new Error("unexpected synthesis"); };
  try {
    const url = `/api/admin/announcements/${id}/speed`;
    for (const speed of [0, 0.49, 1.51, "0.8", null]) {
      assert.equal((await app.inject({ method: "POST", url, headers: admin, payload: { speed } })).statusCode, 400);
    }
    const response = await app.inject({ method: "POST", url, headers: admin, payload: { speed: 0.8 } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().announcement.speed, 0.8);
    const saved = (await app.inject({ method: "GET", url: "/api/admin/announcements", headers: admin })).json().announcements[0];
    assert.equal(saved.speed, 0.8);
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = previousFetch;
    await prisma.appSetting.deleteMany({ where: { key: "announcements.schedules" } });
  }
});

test("unsupported storage paths are rejected before voice synthesis", async () => {
  const { createAnnouncement } = await import("../src/services/scheduled-announcements.js");
  let requests = 0;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => { requests += 1; throw new Error("unexpected synthesis"); };
  try {
    await assert.rejects(createAnnouncement({ prisma, directory: "C:\\unsupported", text: "Test",
      intervalMinutes: 1, repeatCount: null, apiKey: "test", voiceId: "test" }), { statusCode: 503 });
    assert.equal(requests, 0);
  } finally { globalThis.fetch = previousFetch; }
});

test("scheduler waits for playing music and stops after the requested play count", { timeout: 25000 }, async () => {
  const { setRuntime } = await import("../src/runtime.js");
  const id = "b9d1c26c-f489-4a2d-b3c8-33209822b88e";
  const items = [{ id, text: "Test", durationSeconds: 2, intervalMinutes: 1, repeatCount: 1, playedCount: 0,
    enabled: true, nextAt: new Date(Date.now() - 60000).toISOString(), lastError: null }];
  await prisma.appSetting.upsert({ where: { key: "announcements.schedules" },
    create: { key: "announcements.schedules", value: JSON.stringify(items) }, update: { value: JSON.stringify(items) } });
  let state = "paused";
  let plays = 0;
  setRuntime({ player: {
    getState: () => ({ state, nowPlaying: { id: song.id }, transition: null, announcement: null }),
    playScheduledAnnouncement: async (_path, _duration, speed) => { assert.equal(speed, 1); plays += 1; }
  } });
  try {
    await new Promise((resolve) => setTimeout(resolve, 6000));
    assert.equal(plays, 0);
    state = "playing";
    const deadline = Date.now() + 8000;
    let result;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const row = await prisma.appSetting.findUnique({ where: { key: "announcements.schedules" } });
      result = JSON.parse(row.value)[0];
      if (!result.enabled) break;
    }
    assert.equal(plays, 1);
    assert.equal(result.playedCount, 1);
    assert.equal(result.enabled, false);
  } finally {
    await prisma.appSetting.deleteMany({ where: { key: "announcements.schedules" } });
    setRuntime({ player: { start: async () => {}, ensurePlaying: async () => {} } });
  }
});

test("scheduler repeats at five-second intervals using the stored speed", { timeout: 15000 }, async () => {
  const { setRuntime } = await import("../src/runtime.js");
  const id = "b9d1c26c-f489-4a2d-b3c8-33209822b88e";
  const item = { id, text: "Test", durationSeconds: 2, intervalSeconds: 5, speed: 0.8, repeatCount: 2, playedCount: 0,
    enabled: true, nextAt: new Date(Date.now() - 1000).toISOString(), lastError: null };
  await prisma.appSetting.upsert({ where: { key: "announcements.schedules" },
    create: { key: "announcements.schedules", value: JSON.stringify([item]) }, update: { value: JSON.stringify([item]) } });
  const plays = [];
  setRuntime({ player: {
    getState: () => ({ state: "playing", nowPlaying: { id: song.id }, transition: null, announcement: null }),
    playScheduledAnnouncement: async (_path, _duration, speed) => { plays.push({ at: Date.now(), speed }); }
  } });
  try {
    const deadline = Date.now() + 10000;
    let result;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const row = await prisma.appSetting.findUnique({ where: { key: "announcements.schedules" } });
      result = JSON.parse(row.value)[0];
      if (!result.enabled) break;
    }
    assert.equal(result.playedCount, 2);
    assert.equal(plays.length, 2);
    assert.equal(plays[0].speed, 0.8);
    assert.equal(plays[1].speed, 0.8);
    const elapsed = plays[1].at - plays[0].at;
    assert.ok(elapsed >= 5000 && elapsed < 7000, `unexpected repeat delay ${elapsed}`);
  } finally {
    await prisma.appSetting.deleteMany({ where: { key: "announcements.schedules" } });
    setRuntime({ player: { start: async () => {}, ensurePlaying: async () => {} } });
  }
});

test("reviewed YouTube imports require admin and explicit permission, without queueing existing songs", async () => {
  const videoId = "abcdefghijk";
  await prisma.song.update({ where: { id: song.id }, data: { sourceProvider: "youtube", sourceId: videoId } });
  const url = "/api/external/youtube/import";
  assert.equal((await app.inject({ method: "POST", url, headers: guest,
    payload: { videoId, authorized: true } })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url, headers: admin,
    payload: { videoId } })).statusCode, 400);
  assert.equal((await app.inject({ method: "POST", url, headers: admin,
    payload: { videoId: "bad", authorized: true } })).statusCode, 400);
  const beforeQueue = await prisma.queueItem.count();
  const response = await app.inject({ method: "POST", url, headers: admin,
    payload: { videoId, authorized: true } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().song.id, song.id);
  assert.equal(await prisma.queueItem.count(), beforeQueue);
});

test("admin preview and save do not change playback queue", async () => {
  const { setRuntime } = await import("../src/runtime.js");
  const previousFetch = globalThis.fetch;
  await prisma.song.update({ where: { id: song.id }, data: { duration: 180 } });
  setRuntime({ partyDj: { getAnalysis: async () => ({ bpm: 100, danceability: 1 }) } });
  globalThis.fetch = async () => Response.json({ payload: { recordings: [] } });
  try {
    const beforeQueue = await prisma.queueItem.count();
    const preview = await app.inject({ method: "POST", url: "/api/moods/generate-preview", headers: admin,
      payload: { seedId: song.id, durationMinutes: 10 } });
    assert.equal(preview.statusCode, 200);
    assert.deepEqual(preview.json().songs.map((entry) => entry.id), [song.id]);
    const saved = await app.inject({ method: "POST", url: "/api/moods", headers: admin,
      payload: { name: "Generated", songIds: preview.json().songs.map((entry) => entry.id) } });
    assert.equal(saved.statusCode, 201);
    assert.equal(await prisma.queueItem.count(), beforeQueue);
  } finally {
    globalThis.fetch = previousFetch;
    setRuntime({ partyDj: null });
  }
});

test("queue clearing requires admin on both routes and preserves individual guest removal", async () => {
  queue = await prisma.queueItem.create({ data: { songId: song.id, requesterKey: "Guest", requestedBy: "Guest" } });
  const other = await prisma.queueItem.create({ data: { songId: song.id, requesterKey: "Other", requestedBy: "Other" } });
  for (const [method, url] of [["DELETE", "/api/queue"], ["POST", `/api/queue/${queue.id}/clear`]]) {
    for (const headers of [guest, { ...guest, "x-admin-pin": "0000" }]) {
      const response = await app.inject({ method, url, headers });
      assert.equal(response.statusCode, 401);
    }
  }
  await assert.rejects(clearQueue({ key: "Guest", isAdmin: false }), { statusCode: 403 });
  assert.equal(await prisma.queueItem.count({ where: { status: "queued" } }), 2);

  const remove = await app.inject({ method: "DELETE", url: `/api/queue/${queue.id}`, headers: guest });
  assert.equal(remove.statusCode, 200);
  assert.equal((await prisma.queueItem.findUnique({ where: { id: other.id } })).status, "queued");

  const response = await app.inject({ method: "DELETE", url: "/api/queue", headers: admin });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().clearedCount, 1);
  assert.equal((await prisma.queueItem.findUnique({ where: { id: other.id } })).status, "cleared");

  queue = await prisma.queueItem.create({ data: { songId: song.id, requesterKey: "Guest" } });
  const legacy = await app.inject({ method: "POST", url: `/api/queue/${queue.id}/clear`, headers: admin });
  assert.equal(legacy.statusCode, 200);
  assert.equal(legacy.json().clearedCount, 1);
});

test("loading a mood requires admin and guests can still browse", async () => {
  queue = await prisma.queueItem.create({ data: { songId: song.id, requesterKey: "Guest" } });
  assert.equal((await app.inject({ method: "GET", url: "/api/moods", headers: guest })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: `/api/moods/${mood.id}`, headers: guest })).statusCode, 200);
  for (const headers of [guest, { ...guest, "x-admin-pin": "0000" }]) {
    const response = await app.inject({ method: "POST", url: `/api/moods/${mood.id}/select`, headers });
    assert.equal(response.statusCode, 401);
  }
  await assert.rejects(selectMood(mood.id, { key: "Guest", isAdmin: false }), { statusCode: 403 });
  assert.equal((await prisma.queueItem.findUnique({ where: { id: queue.id } })).status, "queued");

  const response = await app.inject({ method: "POST", url: `/api/moods/${mood.id}/select`, headers: admin });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().replacedCount, 1);
  assert.equal(response.json().queuedCount, 1);
  assert.equal((await prisma.queueItem.findUnique({ where: { id: queue.id } })).status, "replaced");
  const queued = await prisma.queueItem.findMany({ where: { status: "queued" } });
  assert.equal(queued.length, 1);
  assert.equal(queued[0].requestedBy, "Admin");
  assert.equal(queued[0].loopEligible, true);
});
