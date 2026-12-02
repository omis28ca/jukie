import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";

let prisma;
let directory;
let dj;
let app;
let songs;
let shouldFail = true;
let starts = 0;
let scoreSong;
const headers = { "x-admin-pin": "7531" };

test("selection favors danceability independently of tempo", () => {
  const analysis = { bpm: 120, key: "C", scale: "major" };
  const previous = { artist: "Previous", analysis: { ...analysis, danceability: 2 } };
  const upbeat = { artist: "New", analysis: { ...analysis, danceability: 2 } };
  const lessDanceable = { artist: "New", analysis: { ...analysis, danceability: 0.5 } };
  assert.ok(scoreSong(upbeat, previous) > scoreSong(lessDanceable, previous));
  const incompatible = { ...upbeat, analysis: { ...upbeat.analysis, key: "F#" } };
  assert.ok(scoreSong(upbeat, previous) > scoreSong(incompatible, previous));
  const halfTime = { ...upbeat, analysis: { ...upbeat.analysis, bpm: 60 } };
  assert.equal(scoreSong(halfTime, previous), scoreSong(upbeat, previous));
});

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "irdj-party-dj-"));
  process.env.DATABASE_URL = `file:${join(directory, "test.db").replaceAll("\\", "/")}`;
  process.env.ADMIN_PIN = headers["x-admin-pin"];
  execFileSync(process.execPath, [join(process.cwd(), "node_modules", "prisma", "build", "index.js"), "db", "push", "--skip-generate"], {
    cwd: process.cwd(), env: process.env, stdio: "pipe"
  });
  ({ prisma } = await import("../src/db.js"));
  const module = await import("../src/services/party-dj.js");
  const { createPartyDj } = module;
  scoreSong = module.scoreSong;
  const { setRuntime } = await import("../src/runtime.js");
  const { adminRoutes } = await import("../src/routes/admin.js");
  songs = await Promise.all(["A", "B", "C"].map((title) =>
    prisma.song.create({ data: { title, artist: title, filename: title, path: title } })
  ));
  dj = createPartyDj({
    prisma,
    player: { ensurePlaying: async () => { starts += 1; } },
    logger: { warn() {}, error() {} },
    checkAnalyzer: async () => {},
    analyzeTrack: async (song) => {
      if (song.path === "C" && shouldFail) throw new Error("unreadable test file");
      return { version: 2, bpm: song.path === "A" ? 120 : 125, beatSeconds: [0, 0.5], key: "C", scale: "major", danceability: 1.5 };
    }
  });
  setRuntime({ partyDj: dj });
  app = Fastify();
  await app.register(adminRoutes);
  await app.ready();
  await dj.start();
});

after(async () => {
  await dj?.shutdown();
  await app?.close();
  await prisma?.$disconnect();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("manual analysis does not enable Party DJ or start playback", async () => {
  assert.equal((await app.inject({ method: "POST", url: "/api/admin/party-dj/scan" })).statusCode, 401);
  const response = await app.inject({ method: "POST", url: "/api/admin/party-dj/scan", headers });
  assert.equal(response.statusCode, 200);
  await dj.runScan();
  const status = await dj.status();
  assert.equal(status.enabled, false);
  assert.equal(status.analyzed, 2);
  assert.equal(status.failed, 1);
  assert.equal(starts, 0);
  await prisma.appSetting.deleteMany({ where: { key: { startsWith: "partyDj.analysis." } } });
});

test("admin-only mode analyzes tracks and reports failures", async () => {
  assert.equal((await app.inject({ method: "GET", url: "/api/admin/party-dj" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/admin/party-dj", payload: { enabled: true } })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/admin/party-dj", headers, payload: { enabled: "yes" } })).statusCode, 400);
  assert.equal((await app.inject({ method: "POST", url: "/api/admin/party-dj", headers, payload: { enabled: true } })).statusCode, 200);
  await dj.runScan();
  const status = (await app.inject({ method: "GET", url: "/api/admin/party-dj", headers })).json();
  assert.equal(status.analyzed, 2);
  assert.equal(status.failed, 1);
  assert.equal(status.total, 3);
  assert.ok(starts > 0);
  assert.match(status.lastError, /unreadable test file/);
});

test("DJ yields to guest requests and avoids recently played tracks", async () => {
  const guest = await prisma.queueItem.create({
    data: { songId: songs[2].id, requestedBy: "Guest", requesterKey: "Guest", playNext: true }
  });
  const chosen = await dj.chooseNext(songs[0]);
  assert.equal(chosen.id, guest.id);
  assert.equal(await prisma.queueItem.count(), 1);
  await prisma.queueItem.update({ where: { id: guest.id }, data: { status: "played" } });
  await prisma.queueItem.create({ data: { songId: songs[0].id, status: "played" } });
  const automatic = await dj.chooseNext(songs[0]);
  assert.equal(automatic.songId, songs[1].id);
  assert.equal(automatic.requestedBy, "Party DJ");
  assert.equal(automatic.loopEligible, true);
  await prisma.queueItem.update({ where: { id: automatic.id }, data: { status: "played" } });
});

test("failed tracks can be retried and disabling stops selection", async () => {
  shouldFail = false;
  assert.equal((await app.inject({ method: "POST", url: "/api/admin/party-dj/retry", headers })).statusCode, 200);
  await dj.runScan();
  assert.equal((await dj.status()).analyzed, 3);
  assert.equal((await dj.status()).failed, 0);
  assert.equal((await app.inject({ method: "POST", url: "/api/admin/party-dj", headers, payload: { enabled: false } })).statusCode, 200);
  assert.equal(await dj.chooseNext(null), null);
});

test("admin corrections are validated, applied safely, and resettable", async () => {
  const url = `/api/admin/party-dj/analysis/${songs[0].id}`;
  assert.equal((await app.inject({ method: "GET", url })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url, headers, payload: { bpm: 10 } })).statusCode, 400);
  assert.equal((await app.inject({ method: "POST", url, headers, payload: { key: "C" } })).statusCode, 400);
  const saved = await app.inject({
    method: "POST", url, headers,
    payload: { bpm: 130, danceability: 2.4, key: "F#", scale: "minor" }
  });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().analysis.bpm, 120);
  assert.equal(saved.json().effective.bpm, 130);
  assert.equal(saved.json().effective.danceability, 2.4);
  const effective = await dj.getAnalysis(songs[0].id);
  assert.equal(effective.beatConfidence, 0);
  assert.deepEqual(effective.beatSeconds, []);
  const reset = await app.inject({ method: "POST", url, headers, payload: {} });
  assert.equal(reset.statusCode, 200);
  assert.equal(reset.json().effective.bpm, 120);
  assert.deepEqual((await dj.getAnalysis(songs[0].id)).beatSeconds, [0, 0.5]);
  assert.equal((await app.inject({ method: "GET", url: "/api/admin/party-dj/analysis/missing", headers })).statusCode, 404);
});

test("Party DJ does not bypass the repeat interval when all analyzed songs are recent", async () => {
  await prisma.queueItem.deleteMany();
  for (const song of songs) {
    await prisma.queueItem.create({ data: { songId: song.id, status: "played" } });
  }
  await dj.setEnabled(true);
  assert.equal(await dj.chooseNext(songs[0]), null);
  const waiting = await prisma.queueItem.create({ data: { songId: songs[1].id, requesterKey: "guest" } });
  assert.equal(await dj.chooseNext(songs[0]), null);
  assert.equal((await prisma.queueItem.findUnique({ where: { id: waiting.id } })).status, "queued");
  await prisma.appSetting.upsert({
    where: { key: "queue.songRepeatMinutes" },
    create: { key: "queue.songRepeatMinutes", value: "0" },
    update: { value: "0" }
  });
  assert.equal((await dj.chooseNext(songs[0])).id, waiting.id);
  await dj.setEnabled(false);
});
