import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

let directory, prisma, player, songs, createPlayerService, setRuntime, announcementDirectory;

async function waitUntil(predicate, message) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(50);
  }
  throw new Error(message);
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "irdj-voice-player-"));
  process.env.DATABASE_URL = `file:${join(directory, "test.db").replaceAll("\\", "/")}`;
  process.env.PLAYER_STATE_FILE = join(directory, "player-state.json");
  execFileSync(process.execPath, [join(process.cwd(), "node_modules", "prisma", "build", "index.js"), "db", "push", "--skip-generate"], {
    cwd: process.cwd(), env: process.env, stdio: "pipe"
  });
  ({ prisma } = await import("../src/db.js"));
  ({ createPlayerService, ANNOUNCEMENT_DIRECTORY: announcementDirectory } = await import("../src/services/player.js"));
  ({ setRuntime } = await import("../src/runtime.js"));
  setRuntime({ partyDj: null });
  songs = [];
  for (const [index, duration] of [5, 5].entries()) {
    const path = join(directory, `song${index}.wav`);
    execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", `sine=frequency=440:duration=${duration}`, path]);
    songs.push(await prisma.song.create({ data: {
      title: `Song ${index}`, artist: `Artist ${index}`, filename: `song${index}.wav`, path, duration
    } }));
  }
});

after(async () => {
  await player?.shutdown();
  await prisma?.$disconnect();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("plays a shout-out between songs on the same player and advances the queue", { timeout: 30000 }, async () => {
  const first = await prisma.queueItem.create({ data: { songId: songs[0].id } });
  await prisma.queueItem.create({ data: { songId: songs[1].id, createdAt: new Date(Date.now() + 100) } });
  const errors = [];
  player = createPlayerService({ prisma, io: { emit(name, payload) { if (name === "player:error") errors.push(payload); } },
    extraPlayerArgs: ["--ao=null"] });
  await player.ensurePlaying();
  await sleep(1000);
  await mkdir(announcementDirectory);
  const voice = join(announcementDirectory, "voice.wav");
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=800:duration=2", voice]);
  await player.queueAnnouncement(voice, announcementDirectory);
  await assert.rejects(player.queueAnnouncement(voice, announcementDirectory), /already queued/);
  await waitUntil(() => player.getState().announcement === "playing", "shout-out did not start");
  await player.pause();
  assert.equal(player.getState().state, "paused");
  await player.resume();
  await waitUntil(() => player.getState().nowPlaying?.id === songs[1].id, "next song did not start");
  assert.equal((await prisma.queueItem.findUnique({ where: { id: first.id } })).status, "played");
  assert.equal(player.getState().announcement, null);
  assert.deepEqual(errors, []);
});

test("skip discards queued voice, and skip or stop during voice keeps the song played", { timeout: 45000 }, async () => {
  for (const action of ["skip-queued", "skip-playing", "stop-playing"]) {
    await player?.shutdown();
    await prisma.queueItem.deleteMany();
    const first = await prisma.queueItem.create({ data: { songId: songs[0].id } });
    player = createPlayerService({ prisma, io: { emit() {} }, extraPlayerArgs: ["--ao=null"] });
    await player.ensurePlaying();
    await sleep(1000);
    await mkdir(announcementDirectory);
    const voice = join(announcementDirectory, "voice.wav");
    execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=800:duration=2", voice]);
    await player.queueAnnouncement(voice, announcementDirectory);
    if (action !== "skip-queued") {
      await waitUntil(() => player.getState().announcement === "playing", "shout-out did not start");
    }
    if (action === "stop-playing") await player.stop();
    else await player.skip();
    await waitUntil(async () => (await prisma.queueItem.findUnique({ where: { id: first.id } })).status !== "playing",
      "player did not finish");
    assert.equal((await prisma.queueItem.findUnique({ where: { id: first.id } })).status,
      action === "skip-queued" ? "skipped" : "played");
    await waitUntil(() => player.getState().announcement === null, "shout-out was not cleared");
  }
});

test("a queued shout-out takes precedence over a Party DJ crossfade", { timeout: 30000 }, async () => {
  await player?.shutdown();
  await prisma.queueItem.deleteMany();
  const path = join(directory, "long.wav");
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=30", path]);
  const song = await prisma.song.create({ data: { title: "Long song", artist: "Long artist", filename: "long.wav", path, duration: 30 } });
  await prisma.queueItem.create({ data: { songId: song.id } });
  await prisma.queueItem.create({ data: { songId: songs[1].id, createdAt: new Date(Date.now() + 100) } });
  setRuntime({ partyDj: { isEnabled: () => true, chooseNext: async () => null, getAnalysis: async () => null } });
  player = createPlayerService({ prisma, io: { emit() {} }, extraPlayerArgs: ["--ao=null"] });
  await player.ensurePlaying();
  await sleep(1000);
  await mkdir(announcementDirectory);
  const voice = join(announcementDirectory, "voice.wav");
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=800:duration=2", voice]);
  await player.queueAnnouncement(voice, announcementDirectory);
  await player.seek(25);
  await waitUntil(() => player.getState().announcement === "playing", "shout-out did not start");
  assert.equal(player.getState().nowPlaying.id, song.id);
  assert.equal(player.getState().transition, null);
  await waitUntil(() => player.getState().nowPlaying?.id === songs[1].id, "next song did not start");
});

test("scheduled voice ducks and restores music without changing requested volume", { timeout: 30000, skip: process.platform === "win32" }, async () => {
  await player?.shutdown();
  await prisma.queueItem.deleteMany();
  setRuntime({ partyDj: null });
  const path = join(directory, "overlay-song.wav");
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=20", path]);
  const song = await prisma.song.create({ data: { title: "Overlay", filename: "overlay-song.wav", path, duration: 20 } });
  await prisma.queueItem.create({ data: { songId: song.id } });
  const errors = [];
  player = createPlayerService({ prisma, io: { emit(name, payload) { if (name === "player:error") errors.push(payload); } },
    extraPlayerArgs: ["--ao=null"], initialVolume: 55 });
  await player.ensurePlaying();
  await sleep(1000);
  const voice = join(directory, "overlay-voice.wav");
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=800:duration=2", voice]);
  const playing = player.playScheduledAnnouncement(voice, 2);
  await waitUntil(() => player.getState().scheduledAnnouncement, "overlay did not start");
  await player.setVolume(35);
  assert.equal(player.getState().volume, 35);
  await assert.rejects(player.seek(2), { statusCode: 409 });
  await player.pause();
  await sleep(700);
  assert.equal(player.getState().scheduledAnnouncement, true);
  await player.resume();
  await playing;
  assert.equal(player.getState().scheduledAnnouncement, false);
  assert.equal(player.getState().volume, 35);
  assert.equal(player.getState().nowPlaying.id, song.id);
  assert.deepEqual(errors, []);
});

test("interrupted scheduled voices are not counted as completed", { timeout: 30000, skip: process.platform === "win32" }, async () => {
  const voice = join(directory, "overlay-voice.wav");
  for (const action of ["cancel-paused", "skip", "stop"]) {
    await player?.shutdown();
    await prisma.queueItem.deleteMany();
    const song = await prisma.song.findFirstOrThrow({ where: { filename: "overlay-song.wav" } });
    await prisma.queueItem.create({ data: { songId: song.id } });
    player = createPlayerService({ prisma, io: { emit() {} }, extraPlayerArgs: ["--ao=null"] });
    await player.ensurePlaying();
    await sleep(500);
    const playing = player.playScheduledAnnouncement(voice, 2);
    const interrupted = assert.rejects(playing, /interrupted/);
    await waitUntil(() => player.getState().scheduledAnnouncement, "overlay did not start");
    if (action === "cancel-paused") {
      await player.pause();
      player.cancelScheduledAnnouncement();
    } else if (action === "skip") await player.skip();
    else await player.stop();
    await interrupted;
    assert.equal(player.getState().scheduledAnnouncement, false);
  }
});
