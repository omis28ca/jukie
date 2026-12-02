import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdir, rm } from "node:fs/promises";
import { httpError } from "../lib/http.js";
import { requireSupportedAnnouncementPath } from "../lib/announcement-path.js";
import { synthesizeShoutout } from "./dj-voice.js";
import { probeAudioMetadata } from "../media/metadata.js";

const KEY = "announcements.schedules";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function listAnnouncements(prisma) {
  const row = await prisma.appSetting.findUnique({ where: { key: KEY } });
  const items = row ? JSON.parse(row.value) : [];
  if (!Array.isArray(items) || items.some((item) =>
    !item || typeof item !== "object" || typeof item.id !== "string" || !UUID.test(item.id) ||
    typeof item.text !== "string" || !item.text.trim() || item.text.trim().length > 250 ||
    !Number.isInteger(item.intervalMinutes) || item.intervalMinutes < 1 || item.intervalMinutes > 1440 ||
    (item.repeatCount !== null && (!Number.isInteger(item.repeatCount) || item.repeatCount < 1 || item.repeatCount > 10000)) ||
    !Number.isInteger(item.playedCount) || item.playedCount < 0 ||
    (item.repeatCount !== null && item.playedCount > item.repeatCount) ||
    !Number.isFinite(item.durationSeconds) || item.durationSeconds <= 0 || item.durationSeconds > 120 ||
    typeof item.enabled !== "boolean" ||
    (item.enabled && item.repeatCount !== null && item.playedCount >= item.repeatCount) ||
    typeof item.nextAt !== "string" || !Number.isFinite(Date.parse(item.nextAt)) ||
    (item.lastError !== null && typeof item.lastError !== "string")
  ) || new Set(items.map((item) => item.id.toLowerCase())).size !== items.length)
    throw new Error("Invalid announcement schedule");
  return items;
}

async function save(prisma, items) {
  const value = JSON.stringify(items);
  await prisma.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
}

export async function createAnnouncement({ prisma, directory, text, intervalMinutes, repeatCount, apiKey, voiceId }) {
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1440)
    throw httpError(400, "Interval must be 1 to 1440 minutes");
  if (repeatCount !== null && (!Number.isInteger(repeatCount) || repeatCount < 1 || repeatCount > 10000))
    throw httpError(400, "Repeat count must be between 1 and 10000, or unlimited");
  requireSupportedAnnouncementPath(directory);
  const id = randomUUID();
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${id}.mp3`);
  try {
    await synthesizeShoutout({ text, apiKey, voiceId, outputPath: path, voiceLabel: "Announcement voice" });
    const metadata = await probeAudioMetadata(path);
    if (!metadata?.duration || metadata.duration > 119) throw httpError(502, "Could not determine announcement audio duration or audio exceeds 119 seconds");
    const item = { id, text: text.trim(), intervalMinutes, repeatCount, playedCount: 0,
      durationSeconds: metadata.duration + 1, enabled: true,
      nextAt: new Date(Date.now() + intervalMinutes * 60000).toISOString(), lastError: null };
    await prisma.$transaction(async (tx) => save(tx, [...await listAnnouncements(tx), item]));
    return item;
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
}

export async function updateAnnouncement(prisma, id, update) {
  return prisma.$transaction(async (tx) => {
    const items = await listAnnouncements(tx);
    const item = items.find((entry) => entry.id === id);
    if (!item) throw httpError(404, "Announcement not found");
    await update(item);
    await save(tx, items);
    return item;
  });
}

export async function deleteAnnouncement(prisma, directory, id) {
  if (!UUID.test(id))
    throw httpError(400, "Invalid announcement ID");
  await prisma.$transaction(async (tx) => {
    const items = await listAnnouncements(tx);
    if (!items.some((item) => item.id === id)) throw httpError(404, "Announcement not found");
    await save(tx, items.filter((item) => item.id !== id));
  });
  await rm(join(directory, `${id}.mp3`), { force: true });
}
