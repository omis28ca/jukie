import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { httpError } from "../lib/http.js";

const HISTORY_KEY = "djVoice.shoutoutHistory";
const HISTORY_LIMIT = 10;
const CLIPS_KEY = "djVoice.savedClips";
const SCHEDULE_KEY = "djVoice.stationSchedule";

async function readJsonSetting(prisma, key, fallback) {
  const row = await prisma.appSetting.findUnique({ where: { key } });
  return row ? JSON.parse(row.value) : fallback;
}

async function writeJsonSetting(prisma, key, value) {
  await prisma.appSetting.upsert({
    where: { key }, create: { key, value: JSON.stringify(value) }, update: { value: JSON.stringify(value) }
  });
}

export async function getSavedClips(prisma) {
  const clips = await readJsonSetting(prisma, CLIPS_KEY, []);
  if (!Array.isArray(clips) || clips.some((clip) =>
    !clip || typeof clip.id !== "string" || !/^[0-9a-f-]{36}$/.test(clip.id) ||
    typeof clip.text !== "string" || typeof clip.stationId !== "boolean"
  )) throw new Error("Invalid saved DJ voice clips");
  return clips;
}

export async function saveClip(prisma, directory, source, text) {
  const id = randomUUID();
  await mkdir(directory, { recursive: true });
  await copyFile(source, join(directory, `${id}.mp3`));
  const clip = { id, text: text.trim(), stationId: false, createdAt: new Date().toISOString() };
  try {
    await prisma.$transaction(async (tx) => {
      const clips = await getSavedClips(tx);
      await writeJsonSetting(tx, CLIPS_KEY, [clip, ...clips]);
    });
  } catch (error) {
    await rm(join(directory, `${id}.mp3`), { force: true });
    throw error;
  }
  return clip;
}

export async function setStationClip(prisma, id, enabled) {
  if (typeof enabled !== "boolean") throw httpError(400, "enabled must be a boolean");
  return prisma.$transaction(async (tx) => {
    const clips = await getSavedClips(tx);
    const clip = clips.find((item) => item.id === id);
    if (!clip) throw httpError(404, "Saved shout-out not found");
    clip.stationId = enabled;
    await writeJsonSetting(tx, CLIPS_KEY, clips);
    return clips;
  });
}

export async function getStationSchedule(prisma) {
  const settings = await readJsonSetting(prisma, SCHEDULE_KEY, { enabled: false, intervalMinutes: 15, lastQueuedAt: null });
  if (typeof settings.enabled !== "boolean" || !Number.isInteger(settings.intervalMinutes) ||
      settings.intervalMinutes < 1 || settings.intervalMinutes > 1440 ||
      (settings.lastQueuedAt !== null && !Number.isFinite(Date.parse(settings.lastQueuedAt)))) {
    throw new Error("Invalid DJ station schedule");
  }
  return settings;
}

export async function setStationSchedule(prisma, { enabled, intervalMinutes }) {
  if (typeof enabled !== "boolean" || !Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1440) {
    throw httpError(400, "Schedule needs an enabled flag and an interval from 1 to 1440 minutes");
  }
  const settings = { enabled, intervalMinutes, lastQueuedAt: enabled ? new Date().toISOString() : null };
  await writeJsonSetting(prisma, SCHEDULE_KEY, settings);
  return settings;
}

export async function markStationQueued(prisma) {
  const settings = await getStationSchedule(prisma);
  if (!settings.enabled) return;
  settings.lastQueuedAt = new Date().toISOString();
  await writeJsonSetting(prisma, SCHEDULE_KEY, settings);
}

function parseHistory(row) {
  if (!row) return [];
  const history = JSON.parse(row.value);
  if (!Array.isArray(history) || history.some((entry) =>
    !entry || typeof entry.text !== "string" || typeof entry.queuedAt !== "string"
  )) throw new Error("Invalid DJ shout-out history");
  return history.slice(0, HISTORY_LIMIT);
}

export async function getShoutoutHistory(prisma) {
  return parseHistory(await prisma.appSetting.findUnique({ where: { key: HISTORY_KEY } }));
}

export async function recordShoutout(prisma, text, clipId = null) {
  return prisma.$transaction(async (tx) => {
    const history = await getShoutoutHistory(tx);
    history.unshift({ text: text.trim(), queuedAt: new Date().toISOString(), ...(clipId ? { clipId } : {}) });
    const recent = history.slice(0, HISTORY_LIMIT);
    await tx.appSetting.upsert({
      where: { key: HISTORY_KEY },
      create: { key: HISTORY_KEY, value: JSON.stringify(recent) },
      update: { value: JSON.stringify(recent) }
    });
    return recent;
  });
}

export async function synthesizeShoutout({ text, apiKey, voiceId, outputPath, fetchImpl = fetch, voiceLabel = "DJ voice" }) {
  if (typeof text !== "string" || !text.trim() || text.trim().length > 250) {
    throw httpError(400, "Shout-out must be between 1 and 250 characters");
  }
  if (!apiKey || !voiceId) throw httpError(503, `${voiceLabel} is not configured on the server`);
  if (!/^[a-zA-Z0-9_-]+$/.test(voiceId)) throw httpError(503, `${voiceLabel} ID is invalid`);

  let response;
  try {
    response = await fetchImpl(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
      method: "POST",
      headers: { "xi-api-key": apiKey, "Content-Type": "application/json", Accept: "audio/mpeg" },
      body: JSON.stringify({ text: text.trim(), model_id: "eleven_multilingual_v2" }),
      signal: AbortSignal.timeout(30000)
    });
  } catch {
    throw httpError(502, `${voiceLabel} service could not be reached`);
  }
  if (!response.ok) throw httpError(502, `${voiceLabel} service returned HTTP ${response.status}`);
  if (!response.headers.get("content-type")?.startsWith("audio/")) {
    throw httpError(502, `${voiceLabel} service returned an invalid audio response`);
  }
  if (!response.body) throw httpError(502, `${voiceLabel} service returned no audio`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 10 * 1024 * 1024) throw httpError(502, `${voiceLabel} audio has an invalid size`);
    chunks.push(chunk);
  }
  if (!size) throw httpError(502, `${voiceLabel} audio has an invalid size`);
  const data = Buffer.concat(chunks);
  await writeFile(outputPath, data, { flag: "wx" });
}
