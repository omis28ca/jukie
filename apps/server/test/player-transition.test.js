import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

let prisma;
let directory;
let player;
let songs;
let events;
let createPlayerService;
let setRuntime;
let config;
let lowConfidence = false;

function analysis(bpm) {
  const beatSeconds = [];
  for (let time = 0; time < 30; time += 60 / bpm) beatSeconds.push(time);
  return { bpm, beatSeconds, beatConfidence: 3, durationSeconds: 30 };
}

async function waitUntil(predicate, message, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(100);
  }
  throw new Error(message);
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "irdj-player-transition-"));
  process.env.DATABASE_URL = `file:${join(directory, "test.db").replaceAll("\\", "/")}`;
  process.env.PLAYER_STATE_FILE = join(directory, "player-state.json");
  execFileSync(process.execPath, [join(process.cwd(), "node_modules", "prisma", "build", "index.js"), "db", "push", "--skip-generate"], {
    cwd: process.cwd(), env: process.env, stdio: "pipe"
  });
  ({ prisma } = await import("../src/db.js"));
  ({ config } = await import("../src/config.js"));
  ({ createPlayerService } = await import("../src/services/player.js"));
  ({ setRuntime } = await import("../src/runtime.js"));
  songs = [];
  for (const [index, bpm] of [128, 125].entries()) {
    const path = join(directory, `${bpm}.wav`);
    execFileSync(config.audioTranscodeExec, [
      "-nostdin", "-v", "error", "-f", "lavfi", "-i", `sine=frequency=${440 + index * 200}:duration=30`,
      "-c:a", "pcm_s16le", path
    ]);
    songs.push(await prisma.song.create({ data: {
      title: `Track ${bpm}`, artist: `Artist ${bpm}`, filename: `${bpm}.wav`, path, duration: 30
    } }));
  }
  setRuntime({ partyDj: {
    isEnabled: () => true,
    getAnalysis: async (id) => ({
      ...analysis(id === songs[0].id ? 128 : 125),
      ...(lowConfidence ? { beatConfidence: 0 } : {})
    }),
    chooseNext: async () => null
  } });
});

after(async () => {
  await player?.shutdown();
  await prisma?.$disconnect();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function startMix() {
  await prisma.queueItem.deleteMany();
  const first = await prisma.queueItem.create({ data: { songId: songs[0].id } });
  const second = await prisma.queueItem.create({ data: { songId: songs[1].id, createdAt: new Date(Date.now() + 100) } });
  events = [];
  player = createPlayerService({
    prisma,
    io: { emit: (name, payload) => events.push({ name, payload }) },
    extraPlayerArgs: ["--ao=null"]
  });
  await player.ensurePlaying();
  await waitUntil(() => player.getState().state === "playing", "player did not start");
  await sleep(500);
  await player.seek(21.5);
  await waitUntil(() => player.getState().nowPlaying?.id === songs[1].id, "transition did not begin");
  return { first, second };
}

test("live overlap hands off queue state and honors pause, volume and seek", { timeout: 30000 }, async () => {
  const { first, second } = await startMix();
  assert.equal((await prisma.queueItem.findUnique({ where: { id: first.id } })).status, "played");
  assert.equal((await prisma.queueItem.findUnique({ where: { id: second.id } })).status, "playing");
  await player.pause();
  const paused = player.getState().positionSeconds;
  await sleep(400);
  assert.equal(player.getState().positionSeconds, paused);
  await player.setVolume(35);
  assert.equal(player.getState().volume, 35);
  await player.resume();
  await player.seek(10);
  assert.equal(player.getState().nowPlaying.id, songs[1].id);
  assert.ok(player.getState().positionSeconds >= 10);
  await player.stop();
  assert.equal((await prisma.queueItem.findUnique({ where: { id: second.id } })).status, "stopped");
  assert.equal(events.filter((event) => event.name === "player:error").length, 0);
  await player.shutdown();
  player = null;
});

test("skipping during overlap skips the incoming track without leaving playback running", { timeout: 30000 }, async () => {
  const { second } = await startMix();
  await player.skip();
  await waitUntil(async () => (await prisma.queueItem.findUnique({ where: { id: second.id } })).status === "skipped",
    "incoming track did not become skipped");
  await waitUntil(() => player.getState().state === "idle", "player did not stop after skip");
  assert.equal(events.filter((event) => event.name === "player:error").length, 0);
  await player.shutdown();
  player = null;
});

test("the overlap completes and the incoming track continues at the correct offset", { timeout: 30000 }, async () => {
  const { second } = await startMix();
  assert.equal(player.getState().transition?.mode, "beatmatched");
  await waitUntil(() => player.getState().transition === null, "overlap did not finish", 10000);
  assert.equal(player.getState().nowPlaying.id, songs[1].id);
  assert.ok(player.getState().positionSeconds >= 6, "incoming playback should continue after the mixed intro");
  assert.ok(player.getState().playbackSpeed > 1, "incoming track should initially retain matched tempo");
  await player.pause();
  const pausedSpeed = player.getState().playbackSpeed;
  await sleep(700);
  assert.equal(player.getState().playbackSpeed, pausedSpeed, "tempo ramp should pause with playback");
  await player.resume();
  await waitUntil(() => Math.abs(player.getState().playbackSpeed - 1) < 0.0001,
    "matched tempo did not gradually return to normal", 7000);
  assert.equal((await prisma.queueItem.findUnique({ where: { id: second.id } })).status, "playing");
  assert.equal(events.filter((event) => event.name === "player:error").length, 0);
  await player.stop();
  await player.shutdown();
  player = null;
});

test("uncertain beat estimates fall back to a normal crossfade", { timeout: 30000 }, async () => {
  lowConfidence = true;
  try {
    await startMix();
    assert.equal(player.getState().transition?.mode, "crossfade");
    assert.equal(player.getState().playbackSpeed, 1);
    await player.stop();
    await player.shutdown();
    player = null;
  } finally {
    lowConfidence = false;
  }
});

test("a guest request arriving during preparation takes precedence over the DJ pick", { timeout: 30000 }, async () => {
  await prisma.queueItem.deleteMany();
  await prisma.queueItem.create({ data: { songId: songs[0].id } });
  const automatic = await prisma.queueItem.create({ data: {
    songId: songs[1].id, requesterKey: "party-dj", requestedBy: "Party DJ",
    createdAt: new Date(Date.now() + 100)
  } });
  const guestSong = await prisma.song.create({ data: {
    title: "Guest track", artist: "Guest artist", filename: songs[1].filename,
    path: songs[1].path, duration: 30
  } });
  events = [];
  player = createPlayerService({
    prisma, io: { emit: (name, payload) => events.push({ name, payload }) }, extraPlayerArgs: ["--ao=null"]
  });
  await player.ensurePlaying();
  await sleep(500);
  await player.seek(21.5);
  await waitUntil(async () => {
    try { await access(`${process.env.PLAYER_STATE_FILE}.transition`); return true; }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
  }, "transition preparation did not start");
  const guest = await prisma.queueItem.create({ data: {
    songId: guestSong.id, requesterKey: "guest", requestedBy: "Guest"
  } });
  await player.ensurePlaying();
  await waitUntil(() => player.getState().nowPlaying?.id === guestSong.id,
    "guest request was not played ahead of the DJ pick", 15000);
  assert.equal((await prisma.queueItem.findUnique({ where: { id: guest.id } })).status, "playing");
  assert.equal((await prisma.queueItem.findUnique({ where: { id: automatic.id } })).status, "queued");
  assert.equal(events.filter((event) => event.name === "player:error").length, 0);
  await player.stop();
  await player.shutdown();
  player = null;
});
