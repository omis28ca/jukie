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
  setRuntime({
    realtime: { broadcastQueue: async () => {}, broadcastMoods: async () => {} },
    player: { start: async () => {}, ensurePlaying: async () => {} }
  });
  app = Fastify();
  await app.register(queueRoutes);
  await app.register(moodRoutes);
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
});
