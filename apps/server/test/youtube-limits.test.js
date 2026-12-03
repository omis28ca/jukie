import { after, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";

const canMockModules = typeof mock.module === "function";
let tempDir;
let service;
let app;
const downloads = [];
const existingSongs = new Map();
const queuedSongs = [];
let unblockLookup;

function fakeSpawn(_exec, args) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 42;
  child.kill = () => {
    child.killed = true;
    setImmediate(() => child.emit("close", 0));
  };
  if (args.includes("--version")) {
    setImmediate(() => {
      child.stdout.emit("data", Buffer.from("test"));
      child.emit("close", 0);
    });
  } else {
    downloads.push({ args, child });
  }
  return child;
}

async function waitFor(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for download test");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

before(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "irdj-youtube-limits-"));
  process.env.STORAGE_ROOT = tempDir;
  process.env.IMPORT_DIR = join(tempDir, "imports");
  process.env.ADMIN_PIN = "7531";
  process.env.YTDLP_TIMEOUT_MS = "300";
  process.env.YTDLP_MAX_FILE_MB = "500";
  process.env.YTDLP_MAX_SONG_MINUTES = "20";
  process.env.YTDLP_MAX_PLAYLIST_ITEMS = "50";
  process.env.YTDLP_FALLBACK_CLIENTS = "";
  process.env.YTDLP_ARGS = "";
  if (canMockModules) {
    mock.module("node:child_process", { namedExports: { spawn: fakeSpawn } });
    mock.module(new URL("../src/db.js", import.meta.url), {
      namedExports: { prisma: { song: { findUnique: async (query) => {
        const id = query.where.sourceProvider_sourceId.sourceId;
        if (id === "prestart123") await new Promise((resolve) => { unblockLookup = resolve; });
        return existingSongs.get(id) ?? null;
      } } } }
    });
    mock.module(new URL("../src/services/queue.js", import.meta.url), {
      namedExports: {
        checkRequesterQueueCapacity: async () => {},
        enqueueSong: async ({ songId }) => { queuedSongs.push(songId); return {}; }
      }
    });
  }
  service = await import("../src/services/ytdlp.js");
  if (canMockModules) {
    const { setRuntime } = await import("../src/runtime.js");
    setRuntime({ logger: { error() {}, warn() {}, info() {} } });
    const { externalRoutes } = await import("../src/routes/external.js");
    app = Fastify();
    await app.register(externalRoutes);
    await app.ready();
  }
});

after(async () => {
  await app?.close();
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

test("download arguments preserve guest limits, playlist cap, and live filtering", () => {
  const base = { url: "https://youtube.com/watch?v=abcdefghijk", stagingDir: tempDir, mode: "audio" };
  for (const kind of ["song", "folder"]) {
    const guest = service.buildYoutubeDownloadArgs({ ...base, kind, playlist: kind === "folder" });
    const admin = service.buildYoutubeDownloadArgs({ ...base, kind, playlist: kind === "folder", unrestricted: true });
    assert.equal(guest[guest.indexOf("--max-filesize") + 1], "500M");
    assert.equal(admin.includes("--max-filesize"), false);
    if (kind === "song") {
      assert.equal(guest[guest.indexOf("--match-filter") + 1], "!is_live & duration <= 1200");
      assert.equal(admin[admin.indexOf("--match-filter") + 1], "!is_live");
    } else {
      assert.equal(guest[guest.indexOf("--playlist-items") + 1], "1-50");
      assert.equal(admin[admin.indexOf("--playlist-items") + 1], "1-50");
    }
  }
});

test("authenticated policies remain separate through running and queued jobs", {
  skip: !canMockModules && "Run with --experimental-test-module-mocks to exercise fake downloads"
}, async () => {
  const admin = { "x-admin-pin": "7531", "x-jukebox-user": "Admin" };
  const guest = { "x-jukebox-user": "Guest" };
  const post = async (url, headers, payload) => {
    const response = await app.inject({ method: "POST", url, headers, payload });
    assert.equal(response.statusCode, 202, response.body);
    return response.json().job;
  };
  const song = (headers, videoId) => post("/api/external/youtube/songs", headers, {
    videoId, title: "Test", isAdmin: true, unrestricted: true
  });
  const state = (id) => service.listYoutubeJobs().find((job) => job.id === id);

  const guestJob = await song(guest, "abcdefghijk");
  await waitFor(() => downloads.length === 1);
  assert.ok(downloads[0].args.includes("--max-filesize"), "body flags must not grant an exemption");
  assert.equal((await song(guest, "abcdefghijk")).id, guestJob.id);
  const adminJob = await song(admin, "abcdefghijk");
  assert.notEqual(adminJob.id, guestJob.id);
  assert.equal(adminJob.status, "queued");
  assert.equal((await song(admin, "abcdefghijk")).id, adminJob.id);
  assert.equal("unrestricted" in adminJob, false);

  await waitFor(() => downloads.length === 2);
  assert.equal(state(guestJob.id).error, "Download timed out");
  assert.equal(downloads[1].args.includes("--max-filesize"), false);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(downloads[1].child.killed, undefined, "admin download must not use the guest timeout");
  downloads[1].child.stdout.emit("data", Buffer.from("video does not pass filter\n"));
  downloads[1].child.emit("close", 0);
  await waitFor(() => state(adminJob.id).status === "failed");
  assert.equal(state(adminJob.id).error, "That video is live or upcoming");

  const adminFirst = await song(admin, "lmnopqrstuv");
  await waitFor(() => downloads.length === 3);
  const guestSecond = await song(guest, "lmnopqrstuv");
  assert.notEqual(adminFirst.id, guestSecond.id);
  assert.equal(guestSecond.status, "queued");
  assert.equal((await song(guest, "lmnopqrstuv")).id, guestSecond.id);
  service.cancelYoutubeDownload(adminFirst.id);
  await waitFor(() => downloads.length === 4);
  assert.ok(downloads[3].args.includes("--max-filesize"));
  service.cancelYoutubeDownload(guestSecond.id);
  await waitFor(() => state(guestSecond.id).status === "cancelled");

  const folder = await post("/api/external/youtube/download", admin, {
    url: "https://youtube.com/watch?v=abcdefghijk"
  });
  await waitFor(() => downloads.length === 5);
  assert.equal(downloads[4].args.includes("--max-filesize"), false);
  service.cancelYoutubeDownload(folder.id);
  await waitFor(() => state(folder.id).status === "cancelled");

  const guestFolder = await post("/api/external/youtube/download", guest, {
    url: "https://youtube.com/watch?v=abcdefghijk", isAdmin: true, unrestricted: true
  });
  await waitFor(() => downloads.length === 6);
  assert.ok(downloads[5].args.includes("--max-filesize"));
  service.cancelYoutubeDownload(guestFolder.id);
  await waitFor(() => state(guestFolder.id).status === "cancelled");

  const active = await song(admin, "12345678901");
  await waitFor(() => downloads.length === 7);
  const waiting = await song(guest, "12345678901");
  existingSongs.set("12345678901", { id: "stored-song", title: "Stored song" });
  service.cancelYoutubeDownload(active.id);
  await waitFor(() => state(waiting.id).status === "completed");
  assert.equal(downloads.length, 7, "a queued job should reuse a song already in the library");
  assert.deepEqual(queuedSongs.slice(-1), ["stored-song"]);

  const starting = await service.addYoutubeSong({
    videoId: "prestart123", title: "Test", viewer: { name: "Admin", isAdmin: true }
  });
  await waitFor(() => Boolean(unblockLookup));
  service.cancelYoutubeDownload(starting.id);
  unblockLookup();
  await waitFor(() => state(starting.id).status === "cancelled");
  assert.equal(downloads.length, 7, "cancelling during startup must prevent the download");
});
