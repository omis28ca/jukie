// Measures the audio mpv actually outputs (not just player state) while a scheduled announcement plays.
// mpv runs with the null audio output, which is paced in real time, and an astats meter as the last audio
// filter; the test reads the meter over a second IPC connection to the player's mpv socket.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const skip = process.platform === "win32";
let directory, prisma, player, song, voice, createPlayerService, buildScheduledAnnouncementFilter, setRuntime;

const METER_ARGS = ["--ao=null", "--af=@meter:lavfi=[asetnsamples=n=4800,astats=metadata=1:reset=1]"];

async function waitUntil(predicate, message) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(50);
  }
  throw new Error(message);
}

async function openMeter() {
  const { connectPath } = JSON.parse(await readFile(process.env.PLAYER_STATE_FILE, "utf8"));
  const socket = createConnection(connectPath);
  await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  let buffer = "";
  let id = 0;
  const pending = new Map();
  socket.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      pending.get(message.request_id)?.(message);
      pending.delete(message.request_id);
    }
  });
  return {
    async level() {
      const requestId = ++id;
      const message = await new Promise((resolve) => {
        pending.set(requestId, resolve);
        socket.write(JSON.stringify({ command: ["get_property", "af-metadata/meter"], request_id: requestId }) + "\n");
      });
      const value = Number(message.data?.["lavfi.astats.Overall.RMS_level"]);
      return Number.isFinite(value) ? value : -120;
    },
    async sample(durationMs) {
      const levels = [];
      const end = Date.now() + durationMs;
      while (Date.now() < end) {
        levels.push(await this.level());
        await sleep(100);
      }
      return levels;
    },
    close() { socket.destroy(); }
  };
}

const average = (levels) => levels.reduce((sum, level) => sum + level, 0) / levels.length;

async function startPlayer(errors = []) {
  await player?.shutdown();
  await prisma.queueItem.deleteMany();
  await prisma.queueItem.create({ data: { songId: song.id } });
  player = createPlayerService({ prisma, io: { emit(name, payload) { if (name === "player:error") errors.push(payload); } },
    extraPlayerArgs: METER_ARGS, initialVolume: 60 });
  await player.ensurePlaying();
  await waitUntil(() => player.getState().state === "playing", "song did not start");
  await sleep(1000);
  const meter = await openMeter();
  const baseline = average(await meter.sample(600));
  return { meter, baseline, errors };
}

before(async () => {
  if (skip) return;
  directory = await mkdtemp(join(tmpdir(), "irdj-announcement-audio-"));
  process.env.DATABASE_URL = `file:${join(directory, "test.db")}`;
  process.env.PLAYER_STATE_FILE = join(directory, "player-state.json");
  execFileSync(process.execPath, [join(process.cwd(), "node_modules", "prisma", "build", "index.js"), "db", "push", "--skip-generate"], {
    cwd: process.cwd(), env: process.env, stdio: "pipe"
  });
  ({ prisma } = await import("../src/db.js"));
  ({ createPlayerService, buildScheduledAnnouncementFilter } = await import("../src/services/player.js"));
  ({ setRuntime } = await import("../src/runtime.js"));
  setRuntime({ partyDj: null });
  const songPath = join(directory, "music.wav");
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=30", "-af", "volume=4", "-ac", "2", "-ar", "48000", songPath]);
  song = await prisma.song.create({ data: { title: "Music", filename: "music.wav", path: songPath, duration: 30 } });
  // Mono 44.1 kHz voice stand-in at about -26 dBFS RMS, the level of the synthesized announcement clips.
  voice = join(directory, "voice.mp3");
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=900:duration=1.5",
    "-af", "volume=0.56", "-ac", "1", "-ar", "44100", voice]);
});

after(async () => {
  await player?.shutdown();
  await prisma?.$disconnect();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("scheduled voice is audible over ducked music, and music returns to its prior level", { timeout: 30000, skip }, async () => {
  const { meter, baseline, errors } = await startPlayer();
  try {
    const playing = player.playScheduledAnnouncement(voice, 3);
    const during = [];
    let done = false;
    playing.finally(() => { done = true; }).catch(() => {});
    while (!done) {
      during.push(await meter.level());
      await sleep(100);
    }
    await playing;
    const afterLevels = await meter.sample(1000);
    const voicePeak = Math.max(...during);
    const ducked = Math.min(...during.slice(Math.floor(during.length / 2)));
    assert.ok(ducked < baseline - 12, `music not ducked after the voice: ${ducked.toFixed(1)} dB vs ${baseline.toFixed(1)} dB`);
    assert.ok(voicePeak > ducked + 10, `voice not above ducked music: ${voicePeak.toFixed(1)} dB vs ${ducked.toFixed(1)} dB`);
    assert.ok(voicePeak > baseline - 6, `voice much quieter than the music was: ${voicePeak.toFixed(1)} dB vs ${baseline.toFixed(1)} dB`);
    assert.ok(Math.abs(average(afterLevels.slice(3)) - baseline) < 1.5,
      `music did not return to its level: ${average(afterLevels.slice(3)).toFixed(1)} dB vs ${baseline.toFixed(1)} dB`);
    assert.equal(player.getState().state, "playing");
    assert.equal(player.getState().scheduledAnnouncement, false);
    assert.deepEqual(errors, []);
  } finally { meter.close(); }
});

test("announcement voice boost raises output above the unboosted mix", { timeout: 30000, skip }, async () => {
  const { meter, baseline } = await startPlayer();
  try {
    const playAndMeasure = async () => {
      const playing = player.playScheduledAnnouncement(voice, 3);
      await waitUntil(() => player.getState().scheduledAnnouncement, "overlay did not start");
      await sleep(500);
      const levels = await meter.sample(500);
      await playing;
      return average(levels);
    };
    const boosted = await playAndMeasure();
    const filter = buildScheduledAnnouncementFilter(voice);
    const unboostedFilter = filter.replace(",volume=1.4[voice]", "[voice]");
    assert.notEqual(unboostedFilter, filter);
    const { connectPath } = JSON.parse(await readFile(process.env.PLAYER_STATE_FILE, "utf8"));
    const socket = createConnection(connectPath);
    await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    const command = (args) => new Promise((resolve, reject) => {
      let buffer = "";
      function receive(chunk) {
        buffer += chunk;
        if (!buffer.includes("\n")) return;
        socket.off("data", receive);
        const reply = JSON.parse(buffer.split("\n")[0]);
        if (reply.error !== "success") reject(new Error(reply.error));
        else resolve();
      }
      socket.on("data", receive);
      socket.write(JSON.stringify({ command: args }) + "\n");
    });
    try {
      await command(["af", "pre", unboostedFilter]);
      await sleep(500);
      const unboosted = average(await meter.sample(500));
      await command(["af", "remove", "@irdj-announcement"]);
      assert.ok(boosted > unboosted + 2 && boosted < unboosted + 4,
        `expected about 3 dB boost: boosted ${boosted.toFixed(1)} dB, unboosted ${unboosted.toFixed(1)} dB`);
      const restored = average((await meter.sample(800)).slice(3));
      assert.ok(Math.abs(restored - baseline) < 1.5, "music did not return to baseline");
    } finally { socket.destroy(); }
  } finally { meter.close(); }
});

test("slower voice remains audible longer and restores music afterward", { timeout: 30000, skip }, async () => {
  const { meter, baseline, errors } = await startPlayer();
  try {
    await assert.rejects(player.playScheduledAnnouncement(voice, 20, 0.5), { statusCode: 409 });
    const playing = player.playScheduledAnnouncement(voice, 2, 0.5);
    await waitUntil(() => player.getState().scheduledAnnouncement, "overlay did not start");
    await sleep(2200);
    const level = average(await meter.sample(400));
    assert.ok(level > baseline - 6, `slowed voice ended too early: ${level.toFixed(1)} dB`);
    assert.equal(player.getState().scheduledAnnouncement, true);
    await playing;
    const restored = average((await meter.sample(1000)).slice(3));
    assert.ok(Math.abs(restored - baseline) < 1.5, "music did not return to baseline");
    assert.deepEqual(errors, []);
  } finally { meter.close(); }
});

test("cancelling a scheduled voice mid-clip restores music immediately", { timeout: 30000, skip }, async () => {
  const { meter, baseline, errors } = await startPlayer();
  try {
    const playing = player.playScheduledAnnouncement(voice, 3);
    const interrupted = assert.rejects(playing, /interrupted/);
    await waitUntil(() => player.getState().scheduledAnnouncement, "overlay did not start");
    await sleep(700);
    const level = await meter.level();
    assert.ok(level > baseline - 6, `voice was not playing before the cancel: ${level.toFixed(1)} dB vs ${baseline.toFixed(1)} dB`);
    player.cancelScheduledAnnouncement();
    await interrupted;
    const afterLevels = await meter.sample(1000);
    assert.ok(Math.abs(average(afterLevels.slice(3)) - baseline) < 1.5,
      `music did not return to its level: ${average(afterLevels.slice(3)).toFixed(1)} dB vs ${baseline.toFixed(1)} dB`);
    assert.equal(player.getState().state, "playing");
    assert.deepEqual(errors, []);
  } finally { meter.close(); }
});

test("a scheduled voice that cannot be opened leaves the music untouched", { timeout: 30000, skip }, async () => {
  const { meter, baseline, errors } = await startPlayer();
  try {
    await assert.rejects(player.playScheduledAnnouncement(join(directory, "missing.mp3"), 3), /mpv command failed/);
    assert.equal(player.getState().scheduledAnnouncement, false);
    const afterLevels = await meter.sample(800);
    assert.ok(Math.abs(average(afterLevels) - baseline) < 1.5,
      `music level changed: ${average(afterLevels).toFixed(1)} dB vs ${baseline.toFixed(1)} dB`);
    // A later announcement still works on the same player.
    await player.playScheduledAnnouncement(voice, 2);
    assert.equal(player.getState().state, "playing");
    assert.deepEqual(errors, []);
  } finally { meter.close(); }
});
