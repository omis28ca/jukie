import { getSongRepeatMinutes } from "./settings.js";

const PREFIX = "playback.lastStarted.";

export async function recordSongStart(db, songId) {
  const key = `${PREFIX}${songId}`;
  const value = new Date().toISOString();
  await db.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
}

export async function getRepeatBlockedSongIds(db, songIds, currentSongId = null) {
  const blocked = new Set(currentSongId ? [currentSongId] : []);
  if (!songIds.length) return blocked;
  const minutes = await getSongRepeatMinutes(db);
  if (!minutes) return new Set();
  const cutoff = new Date(Date.now() - minutes * 60000);
  const [settings, history] = await Promise.all([
    db.appSetting.findMany({ where: { key: { in: songIds.map((id) => `${PREFIX}${id}`) } } }),
    db.queueItem.findMany({
      where: { songId: { in: songIds }, status: { in: ["played", "skipped", "stopped"] }, updatedAt: { gt: cutoff } },
      select: { songId: true }
    })
  ]);
  for (const row of settings) {
    const time = Date.parse(row.value);
    if (!Number.isFinite(time)) throw new Error("Invalid song playback timestamp");
    if (time > cutoff.getTime()) blocked.add(row.key.slice(PREFIX.length));
  }
  for (const item of history) blocked.add(item.songId);
  return blocked;
}
