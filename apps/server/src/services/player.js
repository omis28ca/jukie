import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { config } from "../config.js";
import { mapSong } from "../lib/serializers.js";
import { httpError } from "../lib/http.js";
import { requireSupportedAnnouncementPath } from "../lib/announcement-path.js";
import { requireAnnouncementSpeed } from "../lib/announcement-speed.js";
import { orderQueuedItems } from "./queue-order.js";
import { getRepeatBlockedSongIds, recordSongStart } from "./song-repeat.js";
import { runtime } from "../runtime.js";
import { planTransition } from "../dj/transition-plan.js";
import { renderTransition } from "../dj/render-transition.js";

const IS_WIN = process.platform === "win32";
const DEFAULT_AUDIO_OUTPUT_DEVICE_ID = "auto";

function normalizeAudioOutputDeviceId(value) {
  if (typeof value !== "string") {
    return DEFAULT_AUDIO_OUTPUT_DEVICE_ID;
  }

  const normalized = value.trim();
  return normalized || DEFAULT_AUDIO_OUTPUT_DEVICE_ID;
}

const MPV_EXEC = config.playerExec;
// ~15s of retries (each attempt waits 150ms); mpv can take several seconds to open its socket.
const IPC_CONNECT_ATTEMPTS = 100;

/**
 * mpv's environment without display variables. A server started from an SSH session with X11
 * forwarding inherits DISPLAY, and mpv then stalls for seconds trying to reach that display before
 * it opens its IPC socket — long enough that volume and pause stopped reaching it.
 */
function playerEnv() {
  const { DISPLAY, WAYLAND_DISPLAY, ...env } = process.env;
  return env;
}
const playerStateSetting = process.env.PLAYER_STATE_FILE || "../../storage/player-state.json";
const PLAYER_STATE_PATH = isAbsolute(playerStateSetting)
  ? playerStateSetting
  : join(process.cwd(), playerStateSetting);
const TRANSITION_DIRECTORY = `${PLAYER_STATE_PATH}.transition`;
export const ANNOUNCEMENT_DIRECTORY = `${PLAYER_STATE_PATH}.announcement`;
export const VOICE_CLIPS_DIRECTORY = `${PLAYER_STATE_PATH}.voice-clips`;
export const SCHEDULED_VOICE_DIRECTORY = `${PLAYER_STATE_PATH}.scheduled-voices`;

export const SCHEDULED_ANNOUNCEMENT_FILTER_LABEL = "irdj-announcement";
// Music level under a scheduled announcement (-16.5 dB).
const SCHEDULED_ANNOUNCEMENT_MUSIC_GAIN = 0.15;
const SCHEDULED_ANNOUNCEMENT_VOICE_GAIN = 1.4;

/**
 * mpv `af` entry that ducks the music and mixes the announcement over it. Synthesized voices are often
 * much quieter than the music (about -26 dB mean), so speechnorm lifts each clip to a consistent speech
 * level and alimiter keeps the summed signal from clipping.
 */
export function buildScheduledAnnouncementFilter(path, speed = 1) {
  requireSupportedAnnouncementPath(path);
  requireAnnouncementSpeed(speed);
  return `@${SCHEDULED_ANNOUNCEMENT_FILTER_LABEL}:lavfi=[volume=${SCHEDULED_ANNOUNCEMENT_MUSIC_GAIN}[music];` +
    `amovie='${path}',asetpts=PTS-STARTPTS,atempo=${speed},speechnorm=e=12.5:r=0.0001:l=1,volume=${SCHEDULED_ANNOUNCEMENT_VOICE_GAIN}[voice];` +
    "[music][voice]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95:level=0]";
}

async function readPersistedPlayerState() {
  try {
    return JSON.parse(await readFile(PLAYER_STATE_PATH, "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    return null;
  }
}

async function persistPlayerState(state) {
  await mkdir(dirname(PLAYER_STATE_PATH), { recursive: true });
  const temporaryPath = `${PLAYER_STATE_PATH}.${process.pid}.tmp`;
  await writeFile(temporaryPath, JSON.stringify(state), "utf8");
  await rename(temporaryPath, PLAYER_STATE_PATH);
}

async function clearPersistedPlayerState(expectedConnectPath = null) {
  if (expectedConnectPath) {
    const persisted = await readPersistedPlayerState();
    if (persisted?.connectPath && persisted.connectPath !== expectedConnectPath) return;
  }
  await rm(PLAYER_STATE_PATH, { force: true });
}

async function connectToPersistedIpc(path, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = createConnection(path);
    const timeout = setTimeout(() => {
      socket.destroy();
      resolve(null);
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timeout);
      resolve(socket);
    });
    socket.once("error", () => {
      clearTimeout(timeout);
      resolve(null);
    });
  });
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForProcessExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(100);
  }
  return !isProcessAlive(pid);
}

/**
 * Returns the IPC arg to pass to mpv and the path Node uses to connect.
 *
 * Windows: mpv creates \\.\pipe\<name> when given a bare name.
 * Linux/macOS: mpv creates a Unix domain socket at the given path.
 */
function makeSocketSpec(pid, ts) {
  if (IS_WIN) {
    const name = `mpv-jukebox-${pid}-${ts}`;
    return { ipcArg: name, connectPath: `\\\\.\\pipe\\${name}`, isNamedPipe: true };
  }
  const sockPath = join(process.env.TMPDIR || "/tmp", `mpv-jukebox-${pid}-${ts}.sock`);
  return { ipcArg: sockPath, connectPath: sockPath, isNamedPipe: false };
}

export function createPlayerService({
  prisma,
  io,
  emitQueueUpdated = async () => {},
  deferStartup = false,
  initialVolume = 80,
  persistVolume = async () => {},
  extraPlayerArgs = []
}) {
  console.info(`[jukebox-player] mpv executable: ${MPV_EXEC}`);

  let mpvProcess = null;
  let mpvSocket = null;
  let socketSpec = null;
  let currentQueueItem = null;
  let state = "idle";
  let volume = Number.isFinite(initialVolume) ? Math.max(0, Math.min(100, Math.round(initialVolume))) : 80;
  let persistVolumeTimer = null;
  let isStopping = false;
  let isAdvancing = false;
  let advancementRequested = false;
  let advancementPromise = Promise.resolve();
  let isStartupReady = !deferStartup;
  let isQueueStopped = false;
  let isLoopQueueEnabled = false;
  let playbackStartedAtMs = null;
  let elapsedBeforePauseSec = 0;
  let nextRequestId = 1;
  let closeHandlingPromise = Promise.resolve();
  let processClosePromise = Promise.resolve();
  let persistStatePromise = Promise.resolve();
  let orphanCleanupPromise = Promise.resolve();
  const pendingRequests = new Map();
  let preferredAudioOutputDeviceId = DEFAULT_AUDIO_OUTPUT_DEVICE_ID;
  let lastPlayedArtist = "";
  let lastPlayedSong = null;
  let lastRequesterKey = null;
  let activeItemId = null;
  let transitionTimer = null;
  let repeatRetryTimer = null;
  let transitionPreparation = null;
  let preparedTransition = null;
  let activeTransition = null;
  let announcement = null;
  let overlay = null;
  let transitionGeneration = 0;
  let transitionCommitPromise = Promise.resolve();
  let positionRate = 1;
  let speedRampTimer = null;
  let speedRampPromise = Promise.resolve();
  let audioOutputApplyStatus = {
    applied: null,
    message: "Using system default output device.",
    lastAttemptAt: null
  };
  // Overrides the "played" status written on natural track exit
  let exitStatusOverride = null;

  // ─── State helpers ───────────────────────────────────────────────

  function emitState() {
    io.emit("player:state", getState());
  }

  function getUnroundedPositionSeconds() {
    if (!currentQueueItem) {
      return 0;
    }

    const duration = Number(currentQueueItem.song?.duration);
    const hasDuration = Number.isFinite(duration) && duration > 0;
    let position = elapsedBeforePauseSec;

    if (state === "playing" && Number.isFinite(playbackStartedAtMs)) {
      position += ((Date.now() - playbackStartedAtMs) / 1000) * positionRate;
    }

    if (!Number.isFinite(position) || position < 0) {
      position = 0;
    }

    if (hasDuration) {
      position = Math.min(position, duration);
    }

    return position;
  }

  function getPositionSeconds() {
    return Math.round(getUnroundedPositionSeconds() * 10) / 10;
  }

  function getState() {
    return {
      state,
      volume,
      nowPlaying: mapSong(currentQueueItem?.song ?? null),
      positionSeconds: getPositionSeconds(),
      playbackSpeed: positionRate,
      loopQueue: isLoopQueueEnabled,
      queueStopped: isQueueStopped,
      transition: activeTransition ? { mode: activeTransition.plan.mode } : null,
      announcement: announcement?.playing ? "playing" : announcement ? "queued" : null,
      scheduledAnnouncement: Boolean(overlay),
      audioOutput: {
        deviceId: preferredAudioOutputDeviceId,
        applied: audioOutputApplyStatus.applied,
        message: audioOutputApplyStatus.message,
        lastAttemptAt: audioOutputApplyStatus.lastAttemptAt
      }
    };
  }

  // ─── mpv IPC ─────────────────────────────────────────────────────

  /**
   * Send a JSON command to the mpv IPC socket.
   * Resolves with the response data, or rejects on timeout/disconnection.
   */
  function sendCommand(command) {
    return new Promise((resolve, reject) => {
      if (!mpvSocket || mpvSocket.destroyed) {
        return reject(new Error("mpv IPC socket not available"));
      }

      const id = nextRequestId++;
      const timeout = setTimeout(() => {
        pendingRequests.delete(id);
        reject(new Error(`IPC timeout: ${JSON.stringify(command)}`));
      }, 2000);
      pendingRequests.set(id, { resolve, reject, timeout });
      mpvSocket.write(JSON.stringify({ command, request_id: id }) + "\n");
    });
  }

  async function loadFileWithOptions(path, flags, options) {
    try {
      await sendCommand(["loadfile", path, flags, options]);
    } catch (error) {
      if (error.message !== "mpv command failed: invalid parameter") throw error;
      await sendCommand(["loadfile", path, flags, -1, options]);
    }
  }

  function handleIpcLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.request_id !== undefined && pendingRequests.has(msg.request_id)) {
      const { resolve, reject, timeout } = pendingRequests.get(msg.request_id);
      clearTimeout(timeout);
      pendingRequests.delete(msg.request_id);
      if (msg.error && msg.error !== "success") reject(new Error(`mpv command failed: ${msg.error}`));
      else resolve(msg.data ?? null);
    }
    if (msg.event === "file-loaded" && activeTransition) {
      handleTransitionFileLoaded().catch((error) => {
        io.emit("player:error", { message: `Party DJ transition failed: ${error.message}` });
      });
    }
    if (msg.event === "file-loaded" && announcement) {
      const current = announcement;
      sendCommand(["get_property", "path"]).then((path) => {
        if (announcement === current && path === current.path) {
          current.playing = true;
          emitState();
        }
      }).catch((error) => {
        io.emit("player:error", { message: `Could not identify DJ voice playback: ${error.message}` });
      });
    }
  }

  /**
   * Connect to mpv's Unix IPC socket, retrying until mpv creates it.
   * Returns the net.Socket on success or null after all retries.
   */
  async function connectIpc(path, maxAttempts = 20, shouldContinue = () => true) {
    for (let i = 0; i < maxAttempts && shouldContinue(); i++) {
      try {
        const sock = await new Promise((resolve, reject) => {
          const s = createConnection(path);
          s.once("connect", () => resolve(s));
          s.once("error", reject);
        });
        sock.setEncoding("utf8");
        let buf = "";
        sock.on("data", (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (line) handleIpcLine(line);
          }
        });
        sock.once("error", () => { if (mpvSocket === sock) mpvSocket = null; });
        sock.once("close", () => { if (mpvSocket === sock) mpvSocket = null; });
        return sock;
      } catch {
        await sleep(150);
      }
    }
    return null;
  }

  async function waitForIpcReady(timeoutMs = 1000) {
    const startedAt = Date.now();
    while (!mpvSocket && Date.now() - startedAt < timeoutMs) {
      await sleep(50);
    }
    return Boolean(mpvSocket);
  }

  async function setPreferredAudioOutputDevice(deviceId) {
    preferredAudioOutputDeviceId = normalizeAudioOutputDeviceId(deviceId);

    if (!mpvProcess) {
      audioOutputApplyStatus = {
        applied: null,
        message: "Saved. Will apply on next playback start.",
        lastAttemptAt: new Date().toISOString()
      };
      emitState();
      return { ...audioOutputApplyStatus, deviceId: preferredAudioOutputDeviceId };
    }

    if (!mpvSocket) {
      await waitForIpcReady(1200);
    }

    if (!mpvSocket) {
      audioOutputApplyStatus = {
        applied: false,
        message: "Saved, but could not apply immediately. If audio output does not change, set your OS default output device.",
        lastAttemptAt: new Date().toISOString()
      };
      emitState();
      return { ...audioOutputApplyStatus, deviceId: preferredAudioOutputDeviceId };
    }

    try {
      await sendCommand(["set_property", "audio-device", preferredAudioOutputDeviceId]);
      audioOutputApplyStatus = {
        applied: true,
        message: "Saved and applied to active playback.",
        lastAttemptAt: new Date().toISOString()
      };
    } catch {
      audioOutputApplyStatus = {
        applied: false,
        message: "Saved, but runtime apply is not supported in this environment. Set your OS default output device.",
        lastAttemptAt: new Date().toISOString()
      };
    }

    emitState();
    return { ...audioOutputApplyStatus, deviceId: preferredAudioOutputDeviceId };
  }

  function getAudioOutputPreference() {
    return {
      deviceId: preferredAudioOutputDeviceId,
      applied: audioOutputApplyStatus.applied,
      message: audioOutputApplyStatus.message,
      lastAttemptAt: audioOutputApplyStatus.lastAttemptAt
    };
  }

  async function removeTransitionFiles(transition) {
    if (!transition?.directory) return;
    await rm(transition.directory, { recursive: true, force: true });
  }

  function startSpeedRamp(initialSpeed) {
    clearInterval(speedRampTimer);
    if (Math.abs(initialSpeed - 1) < 0.001) {
      positionRate = 1;
      return;
    }
    let step = 0;
    let busy = false;
    const itemId = currentQueueItem?.id;
    speedRampTimer = setInterval(() => {
      if (busy || state !== "playing" || !mpvSocket || currentQueueItem?.id !== itemId) return;
      busy = true;
      step += 1;
      const speed = 1 + (initialSpeed - 1) * Math.max(0, 1 - step / 8);
      speedRampPromise = (async () => {
        await sendCommand(["set_property", "speed", speed]);
        elapsedBeforePauseSec = getUnroundedPositionSeconds();
        playbackStartedAtMs = Date.now();
        positionRate = speed;
        if (step === 8) clearInterval(speedRampTimer);
      })().catch((error) => {
        clearInterval(speedRampTimer);
        io.emit("player:error", { message: `Party DJ could not restore playback speed: ${error.message}` });
      }).finally(() => { busy = false; });
    }, 500);
    speedRampTimer.unref?.();
  }

  function invalidateTransitionPreparation() {
    transitionGeneration += 1;
    transitionPreparation?.abort.abort();
    const prepared = preparedTransition;
    preparedTransition = null;
    if (prepared) {
      removeTransitionFiles(prepared).catch((error) => {
        console.warn(`[jukebox-player] failed to remove transition files: ${error.message}`);
      });
    }
  }

  async function handleTransitionFileLoaded() {
    const transition = activeTransition;
    if (!transition || !mpvSocket) return;
    const path = await sendCommand(["get_property", "path"]);
    if (activeTransition !== transition || path !== transition.next.song.path) return;
    await recordSongStart(prisma, transition.outgoing.songId);
    activeTransition = null;
    elapsedBeforePauseSec = transition.incomingOffset;
    playbackStartedAtMs = state === "playing" ? Date.now() : null;
    positionRate = transition.plan.speed;
    startSpeedRamp(transition.plan.speed);
    await removeTransitionFiles(transition);
    emitState();
  }

  async function prepareTransition(outgoing, generation, abort) {
    let directory = null;
    try {
      const queued = await prisma.queueItem.findMany({
        where: { status: "queued" },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        include: { song: true }
      });
      const blocked = await getRepeatBlockedSongIds(prisma, queued.map((item) => item.songId), outgoing.songId);
      const next = orderQueuedItems(queued.filter((item) => !blocked.has(item.songId)), {
        previousArtist: outgoing.song?.artist, previousRequesterKey: outgoing.requesterKey
      })[0]
        ?? await runtime.partyDj.chooseNext(outgoing.song, { currentSongId: outgoing.songId, previousRequesterKey: outgoing.requesterKey });
      if (!next || generation !== transitionGeneration || abort.signal.aborted) return;
      const [outgoingAnalysis, incomingAnalysis] = await Promise.all([
        runtime.partyDj.getAnalysis(outgoing.song.id),
        runtime.partyDj.getAnalysis(next.song.id)
      ]);
      const outgoingFeatures = {
        ...outgoingAnalysis,
        durationSeconds: outgoingAnalysis?.durationSeconds || Number(outgoing.song.duration)
      };
      const plan = planTransition(outgoingFeatures, incomingAnalysis);
      const incomingDuration = incomingAnalysis?.durationSeconds || Number(next.song.duration);
      if (!plan || !Number.isFinite(incomingDuration) || incomingDuration <= plan.duration * plan.speed + 3) return;
      await mkdir(TRANSITION_DIRECTORY);
      directory = TRANSITION_DIRECTORY;
      const outputPath = join(directory, "mix.wav");
      await renderTransition({
        outgoingPath: outgoing.song.path,
        incomingPath: next.song.path,
        outputPath,
        plan,
        signal: abort.signal
      });
      if (generation !== transitionGeneration || abort.signal.aborted) return;
      preparedTransition = { outgoing, next, plan, outputPath, directory };
      directory = null;
      await emitQueueUpdated();
    } catch (error) {
      if (!abort.signal.aborted) {
        console.warn(`[jukebox-player] could not prepare Party DJ transition: ${error.message}`);
        io.emit("player:error", { message: `Party DJ transition unavailable: ${error.message}` });
      }
    } finally {
      if (directory) await removeTransitionFiles({ directory });
    }
  }

  async function commitTransition(transition, position) {
    const { outgoing, next, plan, outputPath } = transition;
    if (currentQueueItem?.id !== outgoing.id || state !== "playing" || !mpvSocket ||
        announcement || overlay || !runtime.partyDj?.isEnabled() || position > plan.outgoingStart + 0.1) return false;

    await sendCommand(["loadfile", outputPath, "append"]);
    try {
      await loadFileWithOptions(next.song.path, "append", {
        start: String(plan.incomingStart + plan.duration * plan.speed),
        speed: String(plan.speed)
      });
      const committed = await prisma.$transaction(async (tx) => {
        if (isStopping || isQueueStopped || announcement || overlay || !runtime.partyDj?.isEnabled()) return false;
        const queued = await tx.queueItem.findMany({
          where: { status: "queued" },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          include: { song: true }
        });
        const blocked = await getRepeatBlockedSongIds(tx, queued.map((item) => item.songId), outgoing.songId);
        if (orderQueuedItems(queued.filter((item) => !blocked.has(item.songId)), {
          previousArtist: outgoing.song?.artist, previousRequesterKey: outgoing.requesterKey
        })[0]?.id !== next.id) return false;
        const claimed = await tx.queueItem.updateMany({
          where: { id: next.id, status: "queued" },
          data: { status: "playing", playNext: false }
        });
        if (!claimed.count) return false;
        const completed = await tx.queueItem.updateMany({
          where: { id: outgoing.id, status: "playing" },
          data: isLoopQueueEnabled && outgoing.loopEligible
            ? { status: "queued", playNext: false, createdAt: new Date() }
            : { status: "played" }
        });
        if (!completed.count) throw new Error("Outgoing queue item is no longer playing");
        return true;
      });
      if (!committed) {
        await sendCommand(["playlist-clear"]);
        return false;
      }

      async function rollbackQueue() {
        await prisma.$transaction([
          prisma.queueItem.updateMany({
            where: { id: next.id, status: "playing" },
            data: { status: "queued", playNext: next.playNext }
          }),
          prisma.queueItem.updateMany({
            where: { id: outgoing.id, status: { in: ["played", "queued"] } },
            data: { status: "playing", createdAt: outgoing.createdAt }
          })
        ]);
      }
      let currentPosition;
      try {
        currentPosition = await sendCommand(["get_property", "time-pos"]);
      } catch (error) {
        await rollbackQueue();
        throw error;
      }
      if (isStopping || isQueueStopped || announcement || overlay || !runtime.partyDj?.isEnabled() ||
          !Number.isFinite(currentPosition) || currentPosition > plan.outgoingStart + 0.15) {
        await rollbackQueue();
        await sendCommand(["playlist-clear"]);
        return false;
      }
      activeTransition = { ...transition, incomingOffset: plan.incomingStart + plan.duration * plan.speed };
      currentQueueItem = next;
      activeItemId = next.id;
      lastPlayedArtist = outgoing.song?.artist || "";
      lastPlayedSong = outgoing.song;
      lastRequesterKey = outgoing.requesterKey;
      elapsedBeforePauseSec = 0;
      playbackStartedAtMs = Date.now();
      positionRate = plan.speed;
      try {
        await sendCommand(["playlist-next", "force"]);
      } catch (error) {
        await rollbackQueue();
        currentQueueItem = outgoing;
        activeItemId = outgoing.id;
        elapsedBeforePauseSec = currentPosition;
        playbackStartedAtMs = Date.now();
        positionRate = 1;
        activeTransition = null;
        throw error;
      }
      try {
        await prisma.$transaction(async (tx) => {
          await recordSongStart(tx, outgoing.songId);
          await recordSongStart(tx, next.songId);
        });
      } catch (error) {
        io.emit("player:error", { message: `Failed to record transition playback: ${error.message}` });
      }
      io.emit("player:now-playing", mapSong(next.song));
      emitState();
      try { await emitQueueUpdated(); }
      catch (error) {
        io.emit("player:error", { message: `Failed to broadcast transition queue: ${error.message}` });
      }
      return true;
    } catch (error) {
      try { await sendCommand(["playlist-clear"]); }
      catch (cleanupError) {
        console.warn(`[jukebox-player] failed to clear transition playlist: ${cleanupError.message}`);
      }
      throw error;
    }
  }

  function startTransitionMonitor() {
    clearInterval(transitionTimer);
    let ticking = false;
    let lastAttempt = 0;
    transitionTimer = setInterval(async () => {
      if (ticking || announcement || overlay || !runtime.partyDj?.isEnabled() || !currentQueueItem || !mpvSocket ||
          state !== "playing" || activeTransition || exitStatusOverride || isStopping || isQueueStopped) return;
      const duration = Number(currentQueueItem.song?.duration);
      if (!Number.isFinite(duration) || duration <= 15 || getPositionSeconds() < duration - 25) return;
      ticking = true;
      try {
        if (!preparedTransition && !transitionPreparation && Date.now() - lastAttempt >= 5000) {
          lastAttempt = Date.now();
          const abort = new AbortController();
          const preparation = { abort };
          transitionPreparation = preparation;
          preparation.promise = prepareTransition(currentQueueItem, transitionGeneration, abort).catch((error) => {
            console.warn(`[jukebox-player] transition preparation failed: ${error.message}`);
          }).finally(() => {
            if (transitionPreparation === preparation) transitionPreparation = null;
          });
        }
        const transition = preparedTransition;
        if (!transition) return;
        const position = await sendCommand(["get_property", "time-pos"]);
        if (!Number.isFinite(position) || position < transition.plan.outgoingStart - 0.02) return;
        preparedTransition = null;
        try {
          transitionCommitPromise = commitTransition(transition, position);
          const committed = await transitionCommitPromise;
          if (!committed) await removeTransitionFiles(transition);
        } catch (error) {
          await removeTransitionFiles(transition);
          throw error;
        } finally {
          transitionCommitPromise = Promise.resolve();
        }
      } catch (error) {
        io.emit("player:error", { message: `Party DJ transition failed: ${error.message}` });
      } finally {
        ticking = false;
      }
    }, 50);
    transitionTimer.unref?.();
  }

  // ─── Playback control ────────────────────────────────────────────

  async function queueAnnouncement(path, directory) {
    if (overlay) throw new Error("A scheduled announcement is playing");
    if (announcement) throw new Error("A shout-out is already queued");
    const pending = { path, directory, playing: false };
    announcement = pending;
    try {
      invalidateTransitionPreparation();
      await transitionCommitPromise;
      if (!mpvProcess || !mpvSocket || !currentQueueItem || activeTransition || isStopping || isQueueStopped) {
        throw new Error("A song must be playing outside a crossfade to queue a shout-out");
      }

      await sendCommand(["loadfile", path, "append"]);
      if (announcement !== pending) throw new Error("Playback ended before the shout-out was queued");
      emitState();
    } catch (error) {
      if (announcement === pending) announcement = null;
      throw error;
    }
  }

  async function playScheduledAnnouncement(path, durationSeconds, speed = 1) {
    if (overlay || announcement || state !== "playing" || !mpvSocket || !currentQueueItem || activeTransition)
      throw httpError(409, "Music must be playing outside another announcement or crossfade");
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 120)
      throw httpError(400, "Announcement audio duration must be between 0 and 120 seconds");
    requireAnnouncementSpeed(speed);
    durationSeconds /= speed;
    const remaining = Number(currentQueueItem.song?.duration) - getUnroundedPositionSeconds();
    if (!Number.isFinite(remaining) || remaining < durationSeconds + 2)
      throw httpError(409, "Not enough time remains in this song for the announcement");
    requireSupportedAnnouncementPath(path);
    const targetItem = currentQueueItem;
    invalidateTransitionPreparation();
    await transitionCommitPromise;
    if (overlay || announcement || state !== "playing" || !mpvSocket || activeTransition ||
        isStopping || isQueueStopped || currentQueueItem !== targetItem ||
        Number(targetItem.song?.duration) - getUnroundedPositionSeconds() < durationSeconds + 2)
      throw httpError(409, "Playback changed before announcement started");
    const current = { startedAt: getUnroundedPositionSeconds(), durationSeconds };
    const targetProcess = mpvProcess;
    overlay = current;
    try {
      // Insert the mixer as a labelled audio filter rather than via lavfi-complex: clearing lavfi-complex
      // deselects the song's audio track (mpv then sits at audio EOF in silence), and setting it seeks.
      await sendCommand(["af", "pre", buildScheduledAnnouncementFilter(path, speed)]);
      emitState();
      while (overlay === current && !current.cancelled && mpvProcess === targetProcess && mpvSocket &&
             currentQueueItem === targetItem && state !== "idle" && !isStopping) {
        await sleep(250);
        if (state === "playing" && getUnroundedPositionSeconds() - current.startedAt >= durationSeconds + 0.3) break;
      }
      if (overlay !== current || current.cancelled || mpvProcess !== targetProcess || !mpvSocket ||
          currentQueueItem !== targetItem || state === "idle" || isStopping)
        throw new Error("Announcement was interrupted before completion");
      await sendCommand(["af", "remove", `@${SCHEDULED_ANNOUNCEMENT_FILTER_LABEL}`]);
      overlay = null;
      emitState();
    } catch (error) {
      if (overlay === current) {
        if (mpvSocket && mpvProcess === targetProcess) {
          try { await removeScheduledAnnouncementFilter(); }
          catch (restoreError) {
            io.emit("player:error", { message: `Could not restore music volume: ${restoreError.message}` });
            targetProcess.kill("SIGTERM");
          }
        }
        overlay = null;
        emitState();
      }
      throw error;
    }
  }

  async function removeScheduledAnnouncementFilter() {
    const filters = await sendCommand(["get_property", "af"]);
    if (Array.isArray(filters) && filters.some((filter) => filter?.label === SCHEDULED_ANNOUNCEMENT_FILTER_LABEL))
      await sendCommand(["af", "remove", `@${SCHEDULED_ANNOUNCEMENT_FILTER_LABEL}`]);
  }

  function cancelScheduledAnnouncement() {
    if (overlay) overlay.cancelled = true;
  }

  async function ensurePlaying() {
    if (isAdvancing) {
      advancementRequested = true;
      return advancementPromise;
    }
    if (!isStartupReady || isStopping || isQueueStopped || mpvProcess) return;
    clearTimeout(repeatRetryTimer);
    repeatRetryTimer = null;
    isAdvancing = true;
    advancementPromise = (async () => {
      try {
        do {
          advancementRequested = false;
          await playNext();
        } while (advancementRequested && isStartupReady && !isStopping && !isQueueStopped && !mpvProcess);
      } finally {
        isAdvancing = false;
      }
    })();
    return advancementPromise;
  }

  async function cancelPendingPlaybackStart(itemId) {
    await prisma.queueItem.update({
      where: { id: itemId },
      data: { status: "queued" }
    });
    currentQueueItem = null;
    state = "idle";
    playbackStartedAtMs = null;
    elapsedBeforePauseSec = 0;
    await emitQueueUpdated();
  }

  async function playNext() {
    if (isStopping || isQueueStopped) return;

    const queuedItems = await prisma.queueItem.findMany({
      where: { status: "queued" },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      include: { song: true }
    });
    const blocked = await getRepeatBlockedSongIds(prisma, queuedItems.map((item) => item.songId));
    const nextItem =
      orderQueuedItems(queuedItems.filter((item) => !blocked.has(item.songId)), {
        previousArtist: currentQueueItem?.song?.artist || lastPlayedArtist,
        previousRequesterKey: currentQueueItem?.requesterKey ?? lastRequesterKey
      })[0]
      ?? await runtime.partyDj?.chooseNext(lastPlayedSong, { previousRequesterKey: lastRequesterKey })
      ?? null;

    if (!nextItem) {
      currentQueueItem = null;
      mpvProcess = null;
      mpvSocket = null;
      socketSpec = null;
      state = "idle";
      playbackStartedAtMs = null;
      elapsedBeforePauseSec = 0;
      emitState();
      io.emit("player:now-playing", null);
      if (queuedItems.length || runtime.partyDj?.isEnabled?.()) {
        repeatRetryTimer = setTimeout(() => {
          repeatRetryTimer = null;
          ensurePlaying().catch((error) => io.emit("player:error", { message: `Could not resume queue: ${error.message}` }));
        }, 10000);
        repeatRetryTimer.unref?.();
      }
      return;
    }
    if (isStopping || isQueueStopped) return;

    const claimed = await prisma.$transaction(async (tx) => {
      const blockedNow = await getRepeatBlockedSongIds(tx, [nextItem.songId]);
      if (blockedNow.has(nextItem.songId)) return { count: 0 };
      const result = await tx.queueItem.updateMany({
        where: { id: nextItem.id, status: "queued" },
        data: { status: "playing", playNext: false }
      });
      if (result.count) await recordSongStart(tx, nextItem.songId);
      return result;
    });
    if (!claimed.count) {
      advancementRequested = true;
      return;
    }

    currentQueueItem = nextItem;
    activeItemId = nextItem.id;
    exitStatusOverride = null;
    positionRate = 1;
    elapsedBeforePauseSec = 0;
    playbackStartedAtMs = Date.now();

    await emitQueueUpdated();
    if (isStopping || isQueueStopped) {
      await cancelPendingPlaybackStart(nextItem.id);
      return;
    }

    state = "playing";
    io.emit("player:now-playing", mapSong(nextItem.song));
    emitState();

    // Unique socket/pipe per track to avoid stale connection conflicts
    socketSpec = makeSocketSpec(process.pid, Date.now());
    if (!socketSpec.isNamedPipe) {
      try { await rm(socketSpec.connectPath, { force: true }); } catch {}
    }
    if (isStopping || isQueueStopped) {
      await cancelPendingPlaybackStart(nextItem.id);
      return;
    }

    persistStatePromise = persistPlayerState({
      connectPath: socketSpec.connectPath,
      isNamedPipe: socketSpec.isNamedPipe,
      pid: null,
      createdAt: new Date().toISOString()
    });
    await persistStatePromise;
    if (isStopping || isQueueStopped) {
      await clearPersistedPlayerState(socketSpec.connectPath);
      await cancelPendingPlaybackStart(nextItem.id);
      return;
    }

    mpvProcess = spawn(
      MPV_EXEC,
      [
        "--really-quiet",
        // Audio only: never open a window, even for cover art or video files.
        "--no-video",
        `--volume=${volume}`,
        `--audio-device=${preferredAudioOutputDeviceId}`,
        `--input-ipc-server=${socketSpec.ipcArg}`,
        ...extraPlayerArgs,
        nextItem.song.path
      ],
      { env: playerEnv() }
    );
    const launchedProcess = mpvProcess;
    processClosePromise = new Promise((resolve) => launchedProcess.once("close", resolve));
    const capturedSocketSpec = socketSpec;
    mpvProcess.once("error", (err) => {
      if (!exitStatusOverride) exitStatusOverride = "error";
      io.emit("player:error", { message: `mpv failed to start: ${err.message}` });
    });
    persistStatePromise = persistPlayerState({
      connectPath: capturedSocketSpec.connectPath,
      isNamedPipe: capturedSocketSpec.isNamedPipe,
      pid: launchedProcess.pid,
      createdAt: new Date().toISOString()
    }).catch((error) => {
      console.warn(`[jukebox-player] failed to persist player state: ${error.message}`);
    });

    // Connect IPC asynchronously — mpv needs a moment to create the socket/pipe. Keep trying for
    // as long as this mpv is alive: without IPC, volume and pause cannot reach it.
    connectIpc(socketSpec.connectPath, IPC_CONNECT_ATTEMPTS, () => mpvProcess === launchedProcess).then((sock) => {
      if (!sock) return;
      if (mpvProcess !== launchedProcess) {
        sock.destroy();
        return;
      }
      mpvSocket = sock;
      // Sync volume if it changed while IPC was still connecting
      sendCommand(["set_property", "volume", volume]).catch(() => {});
      // Best effort re-assertion in case runtime audio-device switching is supported.
      sendCommand(["set_property", "audio-device", preferredAudioOutputDeviceId]).catch(() => {});
      startTransitionMonitor();
    });

    mpvProcess.once("close", (code) => {
      closeHandlingPromise = (async () => {
        await transitionCommitPromise.catch(() => {});
        clearInterval(transitionTimer);
        clearInterval(speedRampTimer);
        await speedRampPromise;
        invalidateTransitionPreparation();
        const transition = activeTransition;
        activeTransition = null;
        if (transition) {
          await recordSongStart(prisma, transition.outgoing.songId);
          await removeTransitionFiles(transition);
        }
        const finishedAnnouncement = announcement;
        announcement = null;
        overlay = null;
        if (finishedAnnouncement) await rm(finishedAnnouncement.directory, { recursive: true, force: true });
        if (mpvSocket) { mpvSocket.destroy(); mpvSocket = null; }
        if (!capturedSocketSpec.isNamedPipe) {
          try { await rm(capturedSocketSpec.connectPath, { force: true }); } catch {}
        }
        await persistStatePromise.catch(() => {});
        await clearPersistedPlayerState(capturedSocketSpec.connectPath).catch((error) => {
          console.warn(`[jukebox-player] failed to clear player state: ${error.message}`);
        });

        if (currentQueueItem?.id === activeItemId) {
          if (!exitStatusOverride && code !== 0) {
            exitStatusOverride = "error";
            io.emit("player:error", { message: `mpv exited with code ${code ?? "unknown"}` });
          }
          const finalStatus = exitStatusOverride || "played";
          const shouldLoopCurrentItem = finalStatus === "played" && isLoopQueueEnabled && currentQueueItem.loopEligible;
          try {
            await prisma.$transaction(async (tx) => {
              await tx.queueItem.update({
                where: { id: activeItemId },
                data: shouldLoopCurrentItem
                  ? {
                      status: "queued",
                      playNext: false,
                      createdAt: new Date()
                    }
                  : { status: finalStatus }
              });
              await recordSongStart(tx, currentQueueItem.songId);
            });
          } catch (error) {
            if (error?.code !== "P2025") {
              io.emit("player:error", { message: `Failed to update completed queue item: ${error.message}` });
            }
          }
          lastPlayedArtist = currentQueueItem.song?.artist || "";
          lastPlayedSong = currentQueueItem.song;
          lastRequesterKey = currentQueueItem.requesterKey;
          currentQueueItem = null;
          activeItemId = null;
        }

        if (mpvProcess === launchedProcess) mpvProcess = null;
        playbackStartedAtMs = null;
        elapsedBeforePauseSec = 0;
        await emitQueueUpdated();
        if (isStopping) return;
        if (isQueueStopped) {
          state = "idle";
          emitState();
          io.emit("player:now-playing", null);
          return;
        }
        await ensurePlaying();
      })().catch((error) => {
        io.emit("player:error", { message: `Player cleanup failed: ${error.message}` });
      });
    });
  }

  // ─── Admin controls ──────────────────────────────────────────────

  async function skip() {
    cancelScheduledAnnouncement();
    await transitionCommitPromise.catch(() => {});
    invalidateTransitionPreparation();
    if (!mpvProcess) return;
    exitStatusOverride = announcement?.playing ? "played" : "skipped";
    if (mpvSocket) {
      try { await sendCommand(["quit"]); return; } catch {}
    }
    mpvProcess.kill("SIGTERM");
  }

  async function pause() {
    await transitionCommitPromise.catch(() => {});
    if (!mpvProcess) return;
    if (!mpvSocket) {
      await waitForIpcReady(1200);
    }

    if (mpvSocket) {
      try {
        await sendCommand(["set_property", "pause", true]);
      } catch {
        if (!IS_WIN) {
          mpvProcess.kill("SIGSTOP"); // Unix fallback
        } else {
          return;
        }
      }
    } else if (!IS_WIN) {
      mpvProcess.kill("SIGSTOP");
    } else {
      return;
    }

    elapsedBeforePauseSec = getPositionSeconds();
    playbackStartedAtMs = null;
    state = "paused";
    emitState();
  }

  async function resume() {
    await transitionCommitPromise.catch(() => {});
    if (!mpvProcess) return;
    if (!mpvSocket) {
      await waitForIpcReady(1200);
    }

    if (mpvSocket) {
      try {
        await sendCommand(["set_property", "pause", false]);
      } catch {
        if (!IS_WIN) {
          mpvProcess.kill("SIGCONT"); // Unix fallback
        } else {
          return;
        }
      }
    } else if (!IS_WIN) {
      mpvProcess.kill("SIGCONT");
    } else {
      return;
    }

    playbackStartedAtMs = Date.now();
    state = "playing";
    emitState();
  }

  async function setVolume(nextVolume) {
    await transitionCommitPromise.catch(() => {});
    if (!Number.isFinite(nextVolume)) return;
    volume = Math.max(0, Math.min(100, Math.round(nextVolume)));
    if (mpvSocket) {
      try { await sendCommand(["set_property", "volume", volume]); } catch {}
    }
    emitState();

    // Dragging the slider sends a burst of updates; only the value it settles on is saved.
    clearTimeout(persistVolumeTimer);
    persistVolumeTimer = setTimeout(() => {
      persistVolume(volume).catch((error) => {
        console.warn(`[jukebox-player] failed to save volume: ${error.message}`);
      });
    }, 500);
  }

  async function seek(positionSeconds) {
    await transitionCommitPromise.catch(() => {});
    if (overlay) throw httpError(409, "Cannot seek during a scheduled announcement");
    if (announcement?.playing) throw httpError(409, "Cannot seek during a DJ shout-out");
    invalidateTransitionPreparation();
    clearInterval(speedRampTimer);
    await speedRampPromise;
    if (!mpvProcess || !currentQueueItem) return;

    const normalizedPosition = Number(positionSeconds);
    if (!Number.isFinite(normalizedPosition)) return;

    const duration = Number(currentQueueItem.song?.duration);
    const hasDuration = Number.isFinite(duration) && duration > 0;
    const targetPosition = hasDuration
      ? Math.min(Math.max(0, normalizedPosition), duration)
      : Math.max(0, normalizedPosition);

    if (!mpvSocket) {
      await waitForIpcReady(1200);
    }

    if (!mpvSocket) return;

    try {
      if (activeTransition) {
        activeTransition.incomingOffset = targetPosition;
        activeTransition.plan = { ...activeTransition.plan, speed: 1 };
        await loadFileWithOptions(currentQueueItem.song.path, "replace", { start: String(targetPosition) });
        positionRate = 1;
      } else {
        if (positionRate !== 1) {
          await sendCommand(["set_property", "speed", 1]);
          positionRate = 1;
        }
        await sendCommand(["set_property", "time-pos", targetPosition]);
      }
    } catch {
      return;
    }

    elapsedBeforePauseSec = targetPosition;
    playbackStartedAtMs = state === "playing" ? Date.now() : null;
    emitState();
  }

  async function terminateActivePlayback(finalStatus) {
    const targetProcess = mpvProcess;
    if (!targetProcess) {
      await processClosePromise;
      await closeHandlingPromise;
      return;
    }

    exitStatusOverride = finalStatus;
    let quitRequested = false;
    if (mpvSocket) {
      try {
        await sendCommand(["quit"]);
        quitRequested = true;
      } catch {}
    }
    if (!quitRequested && targetProcess.exitCode === null) {
      targetProcess.kill("SIGTERM");
    }

    let closed = await Promise.race([
      processClosePromise.then(() => true),
      sleep(3000).then(() => false)
    ]);
    if (!closed && targetProcess.exitCode === null) {
      targetProcess.kill("SIGTERM");
      closed = await Promise.race([
        processClosePromise.then(() => true),
        sleep(2000).then(() => false)
      ]);
    }
    if (!closed && targetProcess.exitCode === null) {
      targetProcess.kill("SIGKILL");
      closed = await Promise.race([
        processClosePromise.then(() => true),
        sleep(2000).then(() => false)
      ]);
    }
    if (!closed) {
      throw new Error("mpv did not exit after forced termination");
    }
    await closeHandlingPromise;
  }

  async function stop() {
    if (isStopping) return;
    isQueueStopped = true;
    clearTimeout(repeatRetryTimer);
    cancelScheduledAnnouncement();
    await transitionCommitPromise.catch(() => {});
    invalidateTransitionPreparation();
    await advancementPromise;

    if (!mpvProcess) {
      currentQueueItem = null;
      state = "idle";
      playbackStartedAtMs = null;
      elapsedBeforePauseSec = 0;
      emitState();
      io.emit("player:now-playing", null);
      return;
    }

    await terminateActivePlayback(announcement?.playing ? "played" : "stopped");
  }

  async function start() {
    if (isStopping) return;
    isQueueStopped = false;
    await ensurePlaying();
  }

  async function activate() {
    isStartupReady = true;
    await ensurePlaying();
  }

  async function setLoopQueue(enabled) {
    isLoopQueueEnabled = Boolean(enabled);
    emitState();
  }

  async function shutdown() {
    isStopping = true;
    isQueueStopped = true;
    clearTimeout(repeatRetryTimer);
    await transitionCommitPromise.catch(() => {});
    clearInterval(transitionTimer);
    invalidateTransitionPreparation();
    await transitionPreparation?.promise;
    await orphanCleanupPromise.catch(() => {});
    await advancementPromise;
    if (!mpvProcess) {
      await processClosePromise;
      await closeHandlingPromise;
      return;
    }
    await terminateActivePlayback(announcement?.playing ? "played" : "stopped");
  }

  async function performOrphanedPlaybackCleanup() {
    const persisted = await readPersistedPlayerState();
    if (!persisted?.connectPath || typeof persisted.connectPath !== "string") {
      if (persisted) await clearPersistedPlayerState();
      return false;
    }

    const persistedPid = typeof persisted.pid === "number"
      && Number.isInteger(persisted.pid)
      && persisted.pid > 0
      ? persisted.pid
      : null;
    if (persistedPid && !isProcessAlive(persistedPid)) {
      if (!persisted.isNamedPipe) await rm(persisted.connectPath, { force: true }).catch(() => {});
      await clearPersistedPlayerState(persisted.connectPath);
      return false;
    }

    let orphanedSocket = null;
    for (let attempt = 0; attempt < 10 && !orphanedSocket; attempt += 1) {
      orphanedSocket = await connectToPersistedIpc(persisted.connectPath, 300);
      if (!orphanedSocket) await sleep(200);
    }
    if (!orphanedSocket) {
      if (!persistedPid) {
        throw new Error("Unresolved pre-launch mpv state; refusing to risk duplicate playback");
      }
      if (isProcessAlive(persistedPid)) {
        throw new Error(`Cannot contact orphaned mpv process ${persistedPid}; refusing to start duplicate playback`);
      }
      await clearPersistedPlayerState(persisted.connectPath);
      return false;
    }

    const socketClosedPromise = new Promise((resolve) => {
      orphanedSocket.once("close", resolve);
      orphanedSocket.once("error", resolve);
    });
    orphanedSocket.write(`${JSON.stringify({ command: ["quit"] })}\n`);
    await Promise.race([socketClosedPromise, sleep(3000)]);

    let exited = Number.isInteger(persistedPid)
      ? await waitForProcessExit(persistedPid, 3000)
      : orphanedSocket.destroyed;
    if (!exited && isProcessAlive(persistedPid)) {
      process.kill(persistedPid, "SIGTERM");
      exited = await waitForProcessExit(persistedPid, 2000);
    }
    if (!exited && isProcessAlive(persistedPid)) {
      process.kill(persistedPid, "SIGKILL");
      exited = await waitForProcessExit(persistedPid, 2000);
    }
    orphanedSocket.destroy();
    if (!exited) {
      throw new Error(`Orphaned mpv process ${persistedPid || "unknown"} did not exit`);
    }
    if (!persisted.isNamedPipe) {
      await rm(persisted.connectPath, { force: true }).catch(() => {});
    }
    await clearPersistedPlayerState(persisted.connectPath);
    if (orphanedSocket) {
      console.info(`[jukebox-player] stopped orphaned mpv process ${persisted.pid || "unknown"}`);
    }
    return Boolean(orphanedSocket);
  }

  function cleanupOrphanedPlayback() {
    orphanCleanupPromise = (async () => {
      const result = await performOrphanedPlaybackCleanup();
      await rm(TRANSITION_DIRECTORY, { recursive: true, force: true });
      await rm(ANNOUNCEMENT_DIRECTORY, { recursive: true, force: true });
      return result;
    })();
    return orphanCleanupPromise;
  }

  return {
    ensurePlaying,
    getLastRequesterKey: () => lastRequesterKey,
    skip,
    pause,
    resume,
    setVolume,
    seek,
    stop,
    start,
    setLoopQueue,
    activate,
    setPreferredAudioOutputDevice,
    cleanupOrphanedPlayback,
    shutdown,
    getState,
    getAudioOutputPreference,
    cancelPartyDjPreparation: invalidateTransitionPreparation,
    queueAnnouncement,
    playScheduledAnnouncement,
    cancelScheduledAnnouncement
  };
}
