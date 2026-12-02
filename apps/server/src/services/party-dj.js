import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";
import { orderQueuedItems } from "./queue-order.js";
import { getRepeatBlockedSongIds } from "./song-repeat.js";

const execFileAsync = promisify(execFile);
const ANALYZER = fileURLToPath(new URL("../dj/analyze.py", import.meta.url));
const PREFIX = "partyDj.analysis.";
const OVERRIDE_PREFIX = "partyDj.override.";
const ENABLED = "partyDj.enabled";
const SCAN_INTERVAL_MS = 30000;
const PITCHES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function harmonicDistance(a, b) {
  const index = (analysis) => {
    const root = PITCHES.indexOf(analysis.key);
    if (root < 0 || !["major", "minor"].includes(analysis.scale)) return null;
    return ((root + (analysis.scale === "minor" ? 3 : 0)) * 7) % 12;
  };
  const first = index(a);
  const second = index(b);
  if (first === null || second === null) return null;
  const distance = Math.abs(first - second);
  return Math.min(distance, 12 - distance);
}

export function scoreSong(candidate, previous) {
  const analysis = candidate.analysis;
  if (!analysis || !Number.isFinite(analysis.bpm) || analysis.bpm <= 0) return -Infinity;
  const effectiveBpm = analysis.bpm < 80 ? analysis.bpm * 2 : analysis.bpm > 160 ? analysis.bpm / 2 : analysis.bpm;
  let score = -Math.abs(effectiveBpm - 125) / 80;
  if (Number.isFinite(analysis.danceability)) {
    score += Math.min(Math.max(analysis.danceability, 0), 3) * 0.6;
  }
  if (previous?.analysis?.bpm > 0) {
    const ratio = analysis.bpm / previous.analysis.bpm;
    score -= Math.min(Math.abs(Math.log2(ratio)), Math.abs(Math.log2(ratio * 2)), Math.abs(Math.log2(ratio / 2))) * 3;
    const distance = harmonicDistance(analysis, previous.analysis);
    if (distance !== null) score -= distance * 0.12;
    if (Number.isFinite(analysis.danceability) && Number.isFinite(previous.analysis.danceability)) {
      score -= Math.abs(analysis.danceability - previous.analysis.danceability) * 0.4;
    }
  }
  if (candidate.artist && candidate.artist.trim().toLowerCase() === previous?.artist?.trim().toLowerCase()) score -= 2;
  return score;
}

function applyOverride(analysis, override) {
  if (!analysis || analysis.error || !override) return analysis;
  return {
    ...analysis,
    ...override,
    ...(override.key !== undefined ? { keyStrength: 1 } : {}),
    ...(override.bpm !== undefined ? { beatConfidence: 0, beatSeconds: [] } : {})
  };
}

export function createPartyDj({ prisma, player, logger = console, python = config.partyDjPython, analyzeTrack = null, checkAnalyzer = null, onQueueUpdated = async () => {} }) {
  let enabled = false;
  let scanPromise = null;
  let timer = null;
  let activeChild = null;
  let stopping = false;
  let lastError = null;

  async function getAnalysis(songId) {
    const [row, correction] = await Promise.all([
      prisma.appSetting.findUnique({ where: { key: PREFIX + songId } }),
      prisma.appSetting.findUnique({ where: { key: OVERRIDE_PREFIX + songId } })
    ]);
    if (!row) return null;
    try {
      return applyOverride(JSON.parse(row.value), correction ? JSON.parse(correction.value) : null);
    } catch (error) {
      logger.warn?.({ error, songId }, "Invalid Party DJ analysis");
      return null;
    }
  }

  async function getCorrection(songId) {
    const song = await prisma.song.findUnique({ where: { id: songId }, select: { id: true, title: true } });
    if (!song) throw Object.assign(new Error("Song not found"), { statusCode: 404 });
    const [row, overrideRow] = await Promise.all([
      prisma.appSetting.findUnique({ where: { key: PREFIX + songId } }),
      prisma.appSetting.findUnique({ where: { key: OVERRIDE_PREFIX + songId } })
    ]);
    const analysis = row ? JSON.parse(row.value) : null;
    const override = overrideRow ? JSON.parse(overrideRow.value) : {};
    const summarize = (value) => value && !value.error ? {
      bpm: value.bpm, danceability: value.danceability, key: value.key, scale: value.scale
    } : null;
    return { song, analysis: summarize(analysis), effective: summarize(applyOverride(analysis, override)), override };
  }

  async function setCorrection(songId, input) {
    const existing = await getCorrection(songId);
    if (!existing.analysis) throw Object.assign(new Error("Analyze this track before correcting it"), { statusCode: 409 });
    const correction = {};
    for (const [field, min, max] of [["bpm", 40, 250], ["danceability", 0, 3]]) {
      const value = input[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
        throw Object.assign(new Error(`${field} must be a number between ${min} and ${max}`), { statusCode: 400 });
      }
      correction[field] = value;
    }
    if (input.key != null || input.scale != null) {
      if (!PITCHES.includes(input.key) ||
          !["major", "minor"].includes(input.scale)) {
        throw Object.assign(new Error("key and scale must be valid together"), { statusCode: 400 });
      }
      correction.key = input.key;
      correction.scale = input.scale;
    }
    if (Object.keys(correction).length) {
      await prisma.appSetting.upsert({
        where: { key: OVERRIDE_PREFIX + songId },
        create: { key: OVERRIDE_PREFIX + songId, value: JSON.stringify(correction) },
        update: { value: JSON.stringify(correction) }
      });
    } else {
      await prisma.appSetting.deleteMany({ where: { key: OVERRIDE_PREFIX + songId } });
    }
    player.cancelPartyDjPreparation?.();
    return getCorrection(songId);
  }

  async function analyze(song) {
    if (analyzeTrack) return analyzeTrack(song, activeChild.signal);
    const { stdout } = await execFileAsync(python, [ANALYZER, song.path, "--ffprobe", config.audioProbeExec], {
      timeout: 180000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      signal: activeChild.signal
    });
    const value = JSON.parse(stdout);
    if (value.version !== 2 || !Number.isFinite(value.bpm) || !Array.isArray(value.beatSeconds) ||
        !Number.isFinite(value.danceability)) {
      throw new Error("Analyzer returned invalid data");
    }
    return value;
  }

  async function runScan() {
    if (scanPromise) return scanPromise;
    stopping = false;
    scanPromise = (async () => {
      const songs = await prisma.song.findMany({ select: { id: true, path: true } });
      const entries = await prisma.appSetting.findMany({
        where: { key: { startsWith: PREFIX } },
        select: { key: true, value: true }
      });
      const done = new Set(entries.filter((entry) => {
        try {
          const value = JSON.parse(entry.value);
          return value.error || value.version === 2;
        } catch {
          return false;
        }
      }).map((entry) => entry.key.slice(PREFIX.length)));
      for (const song of songs) {
        if (stopping) break;
        if (done.has(song.id)) continue;
        activeChild = new AbortController();
        try {
          const result = await analyze(song);
          if (stopping) break;
          await prisma.appSetting.upsert({
            where: { key: PREFIX + song.id },
            create: { key: PREFIX + song.id, value: JSON.stringify(result) },
            update: { value: JSON.stringify(result) }
          });
          if (enabled) {
            try {
              await player.ensurePlaying();
            } catch (error) {
              logger.error?.({ error }, "Party DJ could not start playback");
              lastError = `Could not start playback: ${error.message}`;
            }
          }
        } catch (error) {
          if (stopping) break;
          lastError = `Analysis failed for ${song.id}: ${error.stderr?.trim() || error.message}`;
          logger.warn?.({ error, songId: song.id }, "Party DJ analysis failed");
          // A missing analyzer is a global configuration error, not a per-song failure.
          if (error.code === "ENOENT" || /No module named ['"]?essentia/.test(error.stderr || "")) break;
          await prisma.appSetting.upsert({
            where: { key: PREFIX + song.id },
            create: { key: PREFIX + song.id, value: JSON.stringify({ error: lastError }) },
            update: { value: JSON.stringify({ error: lastError }) }
          });
        } finally {
          activeChild = null;
        }
      }
    })().catch((error) => {
      lastError = `Party DJ scan failed: ${error.message}`;
      logger.error?.({ error }, "Party DJ scan failed");
    }).finally(() => { scanPromise = null; });
    return scanPromise;
  }

  async function status() {
    const [songs, rows] = await Promise.all([
      prisma.song.findMany({ select: { id: true } }),
      prisma.appSetting.findMany({ where: { key: { startsWith: PREFIX } }, select: { key: true, value: true } })
    ]);
    const songIds = new Set(songs.map((song) => song.id));
    let analyzed = 0;
    let failed = 0;
    for (const row of rows) {
      if (!songIds.has(row.key.slice(PREFIX.length))) continue;
      try {
        const analysis = JSON.parse(row.value);
        if (analysis.error) failed += 1;
        else if (analysis.version === 2) analyzed += 1;
      } catch {
        failed += 1;
      }
    }
    return { enabled, scanning: Boolean(scanPromise), total: songs.length, analyzed, failed, lastError };
  }

  async function verifyAnalyzer() {
    try {
      if (checkAnalyzer) await checkAnalyzer();
      else await execFileAsync(python, ["-c", "import essentia"], { timeout: 15000, windowsHide: true });
    } catch (error) {
      throw Object.assign(new Error(`Party DJ analyzer unavailable: ${error.stderr?.trim() || error.message}`), { statusCode: 503 });
    }
  }

  async function scanLibrary() {
    await verifyAnalyzer();
    lastError = null;
    void runScan();
    return status();
  }

  async function setEnabled(value) {
    if (value) await verifyAnalyzer();
    await prisma.appSetting.upsert({
      where: { key: ENABLED },
      create: { key: ENABLED, value: String(value) },
      update: { value: String(value) }
    });
    enabled = value;
    if (enabled) {
      lastError = null;
      void runScan();
      await player.ensurePlaying();
    } else {
      stopping = true;
      activeChild?.abort();
      await scanPromise;
      player.cancelPartyDjPreparation?.();
      const removed = await prisma.queueItem.updateMany({
        where: { status: "queued", requesterKey: "party-dj" },
        data: { status: "removed" }
      });
      if (removed.count) await onQueueUpdated();
    }
    return status();
  }

  async function retryFailed() {
    stopping = true;
    activeChild?.abort();
    await scanPromise;
    const rows = await prisma.appSetting.findMany({ where: { key: { startsWith: PREFIX } } });
    const failedKeys = rows.filter((row) => {
      try { return Boolean(JSON.parse(row.value).error); }
      catch { return true; }
    }).map((row) => row.key);
    if (failedKeys.length) await prisma.appSetting.deleteMany({ where: { key: { in: failedKeys } } });
    lastError = null;
    if (enabled) void runScan();
    return status();
  }

  async function chooseNext(previousSong, { currentSongId = null, previousRequesterKey = null } = {}) {
    if (!enabled) return null;
    const [songs, analyses, corrections, recent] = await Promise.all([
      prisma.song.findMany(),
      prisma.appSetting.findMany({ where: { key: { startsWith: PREFIX } } }),
      prisma.appSetting.findMany({ where: { key: { startsWith: OVERRIDE_PREFIX } } }),
      prisma.queueItem.findMany({
        where: { status: { in: ["playing", "played", "skipped"] } },
        orderBy: { updatedAt: "desc" },
        select: { songId: true },
        take: 30
      })
    ]);
    const recentIds = new Set(recent.map((item) => item.songId));
    const blocked = await getRepeatBlockedSongIds(prisma, songs.map((song) => song.id), currentSongId);
    const byId = new Map();
    for (const row of analyses) {
      try { byId.set(row.key.slice(PREFIX.length), JSON.parse(row.value)); }
      catch (error) { logger.warn?.({ error, key: row.key }, "Invalid Party DJ analysis"); }
    }
    for (const row of corrections) {
      const songId = row.key.slice(OVERRIDE_PREFIX.length);
      try { byId.set(songId, applyOverride(byId.get(songId), JSON.parse(row.value))); }
      catch (error) { logger.warn?.({ error, key: row.key }, "Invalid Party DJ correction"); }
    }
    const previous = previousSong ? { ...previousSong, analysis: byId.get(previousSong.id) } : null;
    let candidates = songs.filter((song) => !blocked.has(song.id) && !recentIds.has(song.id) && byId.get(song.id)?.bpm > 0);
    if (!candidates.length) candidates = songs.filter((song) => !blocked.has(song.id) && byId.get(song.id)?.bpm > 0);
    candidates = candidates.map((song) => ({ ...song, analysis: byId.get(song.id) }));
    candidates.sort((a, b) => scoreSong(b, previous) - scoreSong(a, previous));
    const shortlist = candidates.filter((song) => scoreSong(song, previous) >= scoreSong(candidates[0], previous) - 0.5).slice(0, 5);
    const selected = shortlist[Math.floor(Math.random() * shortlist.length)] ?? null;
    // Recheck the queue after the scan so a newly arrived guest request wins.
    return prisma.$transaction(async (tx) => {
      const queued = await tx.queueItem.findMany({
        where: { status: "queued" },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        include: { song: true }
      });
      const blockedNow = await getRepeatBlockedSongIds(tx, [...queued.map((item) => item.songId), ...(selected ? [selected.id] : [])], currentSongId);
      const eligible = orderQueuedItems(queued.filter((item) => !blockedNow.has(item.songId)), {
        previousArtist: previousSong?.artist, previousRequesterKey
      })[0];
      if (eligible || !enabled) return eligible ?? null;
      if (!selected || blockedNow.has(selected.id)) return null;
      return tx.queueItem.create({
        data: { songId: selected.id, requestedBy: "Party DJ", requesterKey: "party-dj", loopEligible: true },
        include: { song: true }
      });
    });
  }

  async function start() {
    enabled = (await prisma.appSetting.findUnique({ where: { key: ENABLED } }))?.value === "true";
    if (enabled) void runScan();
    timer = setInterval(() => { if (enabled) void runScan(); }, SCAN_INTERVAL_MS);
    timer.unref?.();
  }

  async function shutdown() {
    stopping = true;
    clearInterval(timer);
    activeChild?.abort();
    await scanPromise;
  }

  return { start, shutdown, status, setEnabled, runScan, scanLibrary, retryFailed, chooseNext, getAnalysis, getCorrection, setCorrection, isEnabled: () => enabled };
}
