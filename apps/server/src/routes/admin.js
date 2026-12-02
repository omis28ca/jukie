import { copyFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { httpError, requireObjectBody } from "../lib/http.js";
import { requireAnnouncementSpeed } from "../lib/announcement-speed.js";
import { requireAdmin } from "../lib/identity.js";
import { runtime } from "../runtime.js";
import { listAudioOutputDevices } from "../services/audio-devices.js";
import { getSavedClips, getShoutoutHistory, getStationSchedule, markStationQueued, recordShoutout, saveClip, setStationClip, setStationSchedule, synthesizeShoutout } from "../services/dj-voice.js";
import { ANNOUNCEMENT_DIRECTORY, VOICE_CLIPS_DIRECTORY, SCHEDULED_VOICE_DIRECTORY } from "../services/player.js";
import { createAnnouncement, deleteAnnouncement, listAnnouncements, requireAnnouncementInterval, updateAnnouncement } from "../services/scheduled-announcements.js";
import { getAudioOutputSetting, setAudioOutputSetting, getRequesterQueueLimit, setRequesterQueueLimit, getSongRepeatMinutes, setSongRepeatMinutes } from "../services/settings.js";
import { describeStorage, setStorageRoot } from "../services/storage.js";
import { connectWifi, forgetWifi, getWifiStatus, listSavedWifi, scanWifi } from "../services/wifi.js";

async function directoryReport(directory) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const files = entries.filter((entry) => entry.isFile());
  const sizes = await Promise.all(
    files.map((entry) =>
      stat(join(directory, entry.name))
        .then((details) => details.size)
        .catch(() => 0)
    )
  );

  return {
    directory,
    fileCount: files.length,
    totalBytes: sizes.reduce((total, size) => total + size, 0),
    names: files.map((entry) => entry.name)
  };
}

export async function adminRoutes(fastify) {
  let shoutoutBusy = false;
  let schedulerBusy = false;
  let schedulerPromise = Promise.resolve();
  let retryAfter = 0;
  let lastStationId = null;
  let stationTimer;
  let scheduledTimer;
  let scheduledBusy = false;
  let scheduledChecking = false;
  let scheduledEditing = false;
  let closing = false;
  let stationWaiting = false;
  let scheduledPromise = Promise.resolve();
  async function editScheduled(callback) {
    if (scheduledBusy || scheduledChecking || scheduledEditing)
      throw httpError(409, "An announcement is being processed; try again");
    scheduledEditing = true;
    try { return await callback(); }
    finally { scheduledEditing = false; }
  }
  async function queueSavedClip(clip) {
    let directory;
    try {
      await mkdir(ANNOUNCEMENT_DIRECTORY);
      directory = ANNOUNCEMENT_DIRECTORY;
      const path = join(directory, "shoutout.mp3");
      await copyFile(join(VOICE_CLIPS_DIRECTORY, `${clip.id}.mp3`), path);
      await runtime.player.queueAnnouncement(path, directory);
      directory = null;
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
  fastify.addHook("onReady", async () => {
    scheduledTimer = setInterval(() => {
      if (closing || scheduledChecking || scheduledBusy || scheduledEditing || shoutoutBusy || schedulerBusy) return;
      scheduledChecking = true;
      scheduledPromise = (async () => {
        try {
          const state = runtime.player.getState();
          if (state.state !== "playing" || !state.nowPlaying || state.transition || state.announcement || state.scheduledAnnouncement) return;
          const item = (await listAnnouncements(prisma)).find((entry) => entry.enabled && Date.parse(entry.nextAt) <= Date.now());
          if (!item) return;
          if (closing || shoutoutBusy || schedulerBusy || scheduledBusy) return;
          scheduledBusy = true;
          try {
            await runtime.player.playScheduledAnnouncement(join(SCHEDULED_VOICE_DIRECTORY, `${item.id}.mp3`), item.durationSeconds, item.speed);
            await updateAnnouncement(prisma, item.id, (current) => {
              current.playedCount += 1;
              current.enabled = current.repeatCount === null || current.playedCount < current.repeatCount;
              current.nextAt = new Date(Date.now() + current.intervalSeconds * 1000).toISOString();
              current.lastError = null;
            });
          } catch (error) {
            if (error.statusCode !== 409) fastify.log.error(error, "Scheduled announcement failed");
            await updateAnnouncement(prisma, item.id, (current) => {
              current.lastError = error.statusCode === 409 ? null : error.message;
              current.nextAt = new Date(Date.now() + (error.statusCode === 409 ? 5000 : 60000)).toISOString();
            });
          }
        } catch (error) {
          fastify.log.error(error, "Announcement scheduler failed");
        } finally {
          scheduledBusy = false;
          scheduledChecking = false;
        }
      })();
    }, 1000);
    scheduledTimer.unref?.();
    stationTimer = setInterval(() => {
      if (stationWaiting || shoutoutBusy || schedulerBusy || scheduledBusy || Date.now() < retryAfter) return;
      stationWaiting = true;
      schedulerPromise = (async () => {
       try {
        if (scheduledChecking) await scheduledPromise;
        if (closing || shoutoutBusy || schedulerBusy || scheduledBusy || Date.now() < retryAfter) return;
        schedulerBusy = true;
        const state = runtime.player.getState();
        if (state.state !== "playing" || !state.nowPlaying || state.transition || state.announcement) return;
        const settings = await getStationSchedule(prisma);
        if (!settings.enabled || Date.now() - Date.parse(settings.lastQueuedAt) < settings.intervalMinutes * 60000) return;
        const clips = (await getSavedClips(prisma)).filter((clip) => clip.stationId);
        if (!clips.length) return;
        const index = clips.findIndex((clip) => clip.id === lastStationId);
        const clip = clips[(index + 1) % clips.length];
        await queueSavedClip(clip);
        lastStationId = clip.id;
        await markStationQueued(prisma);
      } catch (error) {
        retryAfter = Date.now() + 60000;
        fastify.log.error(error, "Unable to queue scheduled station ID");
      } finally {
        schedulerBusy = false;
        stationWaiting = false;
      }
      })();
    }, 5000);
    stationTimer.unref?.();
  });
  fastify.addHook("onClose", async () => {
    closing = true;
    clearInterval(stationTimer);
    clearInterval(scheduledTimer);
    runtime.player?.cancelScheduledAnnouncement?.();
    await schedulerPromise;
    await scheduledPromise;
  });
  fastify.get("/api/admin/announcements", { preHandler: requireAdmin }, async () => ({
    configured: Boolean(config.djVoiceApiKey && config.announcementVoiceId),
    announcements: await listAnnouncements(prisma)
  }));
  fastify.post("/api/admin/announcements", { preHandler: requireAdmin }, async (request, reply) => {
    const body = requireObjectBody(request.body);
    const item = await editScheduled(() => createAnnouncement({
      prisma, directory: SCHEDULED_VOICE_DIRECTORY, text: body.text, intervalMinutes: body.intervalMinutes, intervalSeconds: body.intervalSeconds,
      repeatCount: body.repeatCount, speed: body.speed, apiKey: config.djVoiceApiKey, voiceId: config.announcementVoiceId
    }));
    return reply.code(201).send({ announcement: item });
  });
  fastify.post("/api/admin/announcements/:id/enabled", { preHandler: requireAdmin }, async (request) => {
    const body = requireObjectBody(request.body);
    if (typeof body.enabled !== "boolean") throw httpError(400, "enabled must be a boolean");
    return { announcement: await editScheduled(() => updateAnnouncement(prisma, request.params.id, (item) => {
      if (body.enabled && item.repeatCount !== null && item.playedCount >= item.repeatCount)
        throw httpError(409, "This announcement has completed its repeat count");
      item.enabled = body.enabled;
      if (body.enabled) item.nextAt = new Date(Date.now() + item.intervalSeconds * 1000).toISOString();
    })) };
  });
  fastify.post("/api/admin/announcements/:id/interval", { preHandler: requireAdmin }, async (request) => {
    const intervalSeconds = requireAnnouncementInterval(requireObjectBody(request.body).intervalSeconds);
    return { announcement: await editScheduled(() => updateAnnouncement(prisma, request.params.id, (item) => {
      item.intervalSeconds = intervalSeconds;
      delete item.intervalMinutes;
      if (item.enabled) item.nextAt = new Date(Date.now() + intervalSeconds * 1000).toISOString();
    })) };
  });
  fastify.post("/api/admin/announcements/:id/speed", { preHandler: requireAdmin }, async (request) => {
    const body = requireObjectBody(request.body);
    const speed = requireAnnouncementSpeed(body.speed);
    return { announcement: await editScheduled(() => updateAnnouncement(prisma, request.params.id, (item) => {
      item.speed = speed;
    })) };
  });
  fastify.delete("/api/admin/announcements/:id", { preHandler: requireAdmin }, async (request) => {
    await editScheduled(() => deleteAnnouncement(prisma, SCHEDULED_VOICE_DIRECTORY, request.params.id));
    return { ok: true };
  });
  fastify.get("/api/admin/dj-voice", { preHandler: requireAdmin }, async () => ({
    configured: Boolean(config.djVoiceApiKey && config.djVoiceId),
    history: await getShoutoutHistory(prisma),
    clips: await getSavedClips(prisma),
    schedule: await getStationSchedule(prisma)
  }));
  fastify.post("/api/admin/dj-voice/schedule", { preHandler: requireAdmin }, async (request) => {
    if (schedulerBusy || shoutoutBusy) throw httpError(409, "A shout-out is being prepared; try again");
    shoutoutBusy = true;
    try { return await setStationSchedule(prisma, requireObjectBody(request.body)); }
    finally { shoutoutBusy = false; }
  });
  fastify.post("/api/admin/dj-voice/clips/:id/station", { preHandler: requireAdmin }, async (request) => {
    if (schedulerBusy || shoutoutBusy) throw httpError(409, "A shout-out is being prepared; try again");
    shoutoutBusy = true;
    try { return { clips: await setStationClip(prisma, request.params.id, requireObjectBody(request.body).enabled) }; }
    finally { shoutoutBusy = false; }
  });
  fastify.post("/api/admin/dj-voice/clips/:id/queue", { preHandler: requireAdmin }, async (request, reply) => {
    if (shoutoutBusy || schedulerBusy || scheduledBusy) throw httpError(409, "A shout-out or announcement is being prepared");
    shoutoutBusy = true;
    try {
      const clip = (await getSavedClips(prisma)).find((item) => item.id === request.params.id);
      if (!clip) throw httpError(404, "Saved shout-out not found");
      await queueSavedClip(clip);
      try {
        return reply.code(202).send({ queued: true, history: await recordShoutout(prisma, clip.text, clip.id) });
      } catch (error) {
        request.log.error(error, "Shout-out queued but history could not be saved");
        return reply.code(202).send({ queued: true, history: null });
      }
    } finally {
      shoutoutBusy = false;
    }
  });
  fastify.post("/api/admin/dj-voice", { preHandler: requireAdmin }, async (request, reply) => {
    const body = requireObjectBody(request.body);
    if (shoutoutBusy || schedulerBusy || scheduledBusy) throw httpError(409, "A shout-out or announcement is being prepared");
    const playerState = runtime.player.getState();
    if (!playerState.nowPlaying || playerState.transition) throw httpError(409, "Play a song outside a crossfade before queueing a shout-out");
    if (playerState.announcement) throw httpError(409, "A shout-out is already queued");
    if (!config.djVoiceApiKey || !config.djVoiceId) throw httpError(503, "DJ voice is not configured on the server");
    if (typeof body.text !== "string" || !body.text.trim() || body.text.trim().length > 250) {
      throw httpError(400, "Shout-out must be between 1 and 250 characters");
    }
    shoutoutBusy = true;
    let directory;
    try {
      await mkdir(ANNOUNCEMENT_DIRECTORY);
      directory = ANNOUNCEMENT_DIRECTORY;
      const path = join(directory, "shoutout.mp3");
      await synthesizeShoutout({ text: body.text, apiKey: config.djVoiceApiKey, voiceId: config.djVoiceId, outputPath: path });
      const clip = await saveClip(prisma, VOICE_CLIPS_DIRECTORY, path, body.text);
      try {
        await runtime.player.queueAnnouncement(path, directory);
      } catch (error) {
        throw httpError(409, error.message);
      }
      directory = null;
      try {
        const history = await recordShoutout(prisma, body.text, clip.id);
        return reply.code(202).send({ queued: true, history });
      } catch (error) {
        request.log.error(error, "Shout-out queued but history could not be saved");
        return reply.code(202).send({ queued: true, history: null });
      }
    } finally {
      shoutoutBusy = false;
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  });

  fastify.get("/api/admin/party-dj", { preHandler: requireAdmin }, async () => runtime.partyDj.status());

  fastify.post("/api/admin/party-dj", { preHandler: requireAdmin }, async (request) => {
    requireObjectBody(request.body);
    if (typeof request.body.enabled !== "boolean") throw httpError(400, "enabled must be a boolean");
    return runtime.partyDj.setEnabled(request.body.enabled);
  });

  fastify.post("/api/admin/party-dj/retry", { preHandler: requireAdmin }, async () => runtime.partyDj.retryFailed());

  fastify.post("/api/admin/party-dj/scan", { preHandler: requireAdmin }, async () => runtime.partyDj.scanLibrary());

  fastify.get("/api/admin/party-dj/analysis/:id", { preHandler: requireAdmin }, async (request) =>
    runtime.partyDj.getCorrection(request.params.id)
  );

  fastify.post("/api/admin/party-dj/analysis/:id", { preHandler: requireAdmin }, async (request) => {
    requireObjectBody(request.body);
    return runtime.partyDj.setCorrection(request.params.id, request.body);
  });

  fastify.post("/api/admin/auth", async (request) => {
    requireObjectBody(request.body);

    const pin = String(request.body.pin ?? "").trim();
    if (!/^\d{4}$/.test(config.adminPin)) {
      throw httpError(503, "Admin PIN is not configured as four digits");
    }
    if (pin !== config.adminPin) throw httpError(401, "Incorrect PIN");

    return { ok: true };
  });

  fastify.get("/api/admin/settings/queue-limit", { preHandler: requireAdmin }, async () => ({
    limit: await getRequesterQueueLimit()
  }));
  fastify.post("/api/admin/settings/queue-limit", { preHandler: requireAdmin }, async (request) => ({
    limit: await setRequesterQueueLimit(requireObjectBody(request.body).limit)
  }));

  fastify.get("/api/admin/settings/song-repeat", { preHandler: requireAdmin }, async () => ({
    minutes: await getSongRepeatMinutes()
  }));
  fastify.post("/api/admin/settings/song-repeat", { preHandler: requireAdmin }, async (request) => {
    const minutes = await setSongRepeatMinutes(requireObjectBody(request.body).minutes);
    await runtime.player.ensurePlaying();
    return { minutes };
  });

  fastify.get("/api/admin/settings/audio-output", { preHandler: requireAdmin }, async () => {
    const [deviceId, devices] = await Promise.all([getAudioOutputSetting(), listAudioOutputDevices()]);
    const preference = runtime.player.getAudioOutputPreference();

    return {
      deviceId,
      devices,
      applied: preference.applied,
      message: preference.message,
      lastAttemptAt: preference.lastAttemptAt
    };
  });

  fastify.post("/api/admin/settings/audio-output", { preHandler: requireAdmin }, async (request) => {
    requireObjectBody(request.body);

    const { deviceId } = request.body;
    if (deviceId !== undefined && typeof deviceId !== "string") {
      throw httpError(400, "deviceId must be a string when provided");
    }

    const normalizedDeviceId = await setAudioOutputSetting(deviceId);
    const applyResult = await runtime.player.setPreferredAudioOutputDevice(normalizedDeviceId);

    return {
      ok: true,
      deviceId: normalizedDeviceId,
      devices: await listAudioOutputDevices(),
      applied: applyResult.applied,
      message: applyResult.message,
      lastAttemptAt: applyResult.lastAttemptAt
    };
  });

  fastify.get("/api/admin/storage", { preHandler: requireAdmin }, async () => {
    const [uploads, artwork, songCount] = await Promise.all([
      directoryReport(config.uploadDir),
      directoryReport(config.artworkDir),
      prisma.song.count()
    ]);

    const referenced = await prisma.song.findMany({ select: { filename: true, artworkFilename: true } });
    const referencedUploads = new Set(referenced.map((song) => song.filename).filter(Boolean));
    const referencedArtwork = new Set(referenced.map((song) => song.artworkFilename).filter(Boolean));

    return {
      songCount,
      uploads: {
        directory: uploads.directory,
        fileCount: uploads.fileCount,
        totalBytes: uploads.totalBytes,
        orphanCount: uploads.names.filter((name) => !referencedUploads.has(name)).length
      },
      artwork: {
        directory: artwork.directory,
        fileCount: artwork.fileCount,
        totalBytes: artwork.totalBytes,
        orphanCount: artwork.names.filter((name) => !referencedArtwork.has(name)).length
      },
      importDirectory: config.importDir
    };
  });

  fastify.get("/api/admin/storage/location", { preHandler: requireAdmin }, async () => {
    return describeStorage();
  });

  /** Points the music library at another drive or folder, optionally moving what is already there. */
  fastify.post("/api/admin/storage/location", { preHandler: requireAdmin }, async (request) => {
    requireObjectBody(request.body);

    const { root, move, useDefault } = request.body;
    if (useDefault !== undefined && typeof useDefault !== "boolean") {
      throw httpError(400, "useDefault must be a boolean when provided");
    }
    if (!useDefault && typeof root !== "string") throw httpError(400, "root must be a string");

    return setStorageRoot({ root, move: move ?? false, useDefault: useDefault ?? false }, request.log);
  });

  /** Deletes upload/artwork files that no song row references any more. */
  fastify.post("/api/admin/storage/prune", { preHandler: requireAdmin }, async (request) => {
    const referenced = await prisma.song.findMany({ select: { path: true, artworkPath: true } });
    const keep = new Set([...referenced.map((song) => song.path), ...referenced.map((song) => song.artworkPath)].filter(Boolean));

    const { rm } = await import("node:fs/promises");
    let removedCount = 0;

    for (const directory of [config.uploadDir, config.artworkDir]) {
      const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const fullPath = join(directory, entry.name);
        if (keep.has(fullPath)) continue;
        try {
          await rm(fullPath, { force: true });
          removedCount += 1;
        } catch (error) {
          request.log.warn({ error, fullPath }, "Failed to prune storage file");
        }
      }
    }

    return { ok: true, removedCount };
  });

  fastify.get("/api/admin/wifi", { preHandler: requireAdmin }, async () => {
    const [status, saved] = await Promise.all([getWifiStatus(), listSavedWifi()]);
    return { ...status, saved };
  });

  fastify.get("/api/admin/wifi/networks", { preHandler: requireAdmin }, async (request) => {
    return scanWifi({ rescan: request.query?.rescan === "1" || request.query?.rescan === "true" });
  });

  /** Joins a network; `202` when answered from the setup hotspot, which drops as the radio switches. */
  fastify.post("/api/admin/wifi/connect", { preHandler: requireAdmin }, async (request, reply) => {
    requireObjectBody(request.body);
    const result = await connectWifi({
      ssid: request.body.ssid,
      password: request.body.password,
      hidden: request.body.hidden ?? false
    });
    return reply.code(result.pending ? 202 : 200).send(result);
  });

  fastify.delete("/api/admin/wifi/saved/:uuid", { preHandler: requireAdmin }, async (request) => {
    return forgetWifi(String(request.params?.uuid || ""));
  });
}
