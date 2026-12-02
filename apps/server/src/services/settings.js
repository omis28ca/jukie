import { prisma } from "../db.js";
import { SETTING_KEYS } from "../config.js";
import { httpError } from "../lib/http.js";

const DEFAULT_AUDIO_OUTPUT_DEVICE_ID = "auto";

export function normalizeAudioOutputDeviceId(value) {
  if (typeof value !== "string") return DEFAULT_AUDIO_OUTPUT_DEVICE_ID;
  return value.trim() || DEFAULT_AUDIO_OUTPUT_DEVICE_ID;
}

export async function getSetting(key) {
  const setting = await prisma.appSetting.findUnique({ where: { key } });
  return setting?.value ?? null;
}

export async function setSetting(key, value) {
  if (value === null) {
    await prisma.appSetting.deleteMany({ where: { key } });
    return null;
  }

  await prisma.appSetting.upsert({
    where: { key },
    update: { value },
    create: { key, value }
  });
  return value;
}

export async function getAudioOutputSetting() {
  return normalizeAudioOutputDeviceId(await getSetting(SETTING_KEYS.audioOutputDeviceId));
}

export async function setAudioOutputSetting(deviceId) {
  const normalized = normalizeAudioOutputDeviceId(deviceId);
  await setSetting(SETTING_KEYS.audioOutputDeviceId, normalized);
  return normalized;
}

export async function getVolumeSetting() {
  const raw = await getSetting(SETTING_KEYS.volume);
  const volume = raw === null || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(volume) ? Math.max(0, Math.min(100, Math.round(volume))) : null;
}

export async function setVolumeSetting(volume) {
  return setSetting(SETTING_KEYS.volume, String(volume));
}

export async function getRequesterQueueLimit(db = prisma) {
  const setting = await db.appSetting.findUnique({ where: { key: SETTING_KEYS.requesterQueueLimit } });
  if (!setting) return 5;
  const limit = Number(setting.value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new Error("Invalid requester queue limit setting");
  return limit;
}

export async function setRequesterQueueLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw httpError(400, "Queue limit must be an integer between 1 and 1000");
  await setSetting(SETTING_KEYS.requesterQueueLimit, String(limit));
  return limit;
}

export async function getSongRepeatMinutes(db = prisma) {
  const setting = await db.appSetting.findUnique({ where: { key: SETTING_KEYS.songRepeatMinutes } });
  if (!setting) return 60;
  const minutes = Number(setting.value);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 10080)
    throw new Error("Invalid song repeat interval setting");
  return minutes;
}

export async function setSongRepeatMinutes(minutes) {
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 10080)
    throw httpError(400, "Repeat interval must be an integer between 0 and 10080 minutes");
  await setSetting(SETTING_KEYS.songRepeatMinutes, String(minutes));
  return minutes;
}

export async function getActiveMoodId() {
  return getSetting(SETTING_KEYS.activeMoodId);
}

export async function setActiveMoodId(moodId) {
  return setSetting(SETTING_KEYS.activeMoodId, moodId || null);
}
