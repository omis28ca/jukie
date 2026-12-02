import { httpError, requireObjectBody } from "../lib/http.js";
import { createRateLimiter } from "../lib/http.js";
import { getRequester, requireAdmin } from "../lib/identity.js";
import { mapSong } from "../lib/serializers.js";
import { checkRequesterQueueCapacity, enqueueSong } from "../services/queue.js";
import {
  addYoutubeSong,
  assertVideoId,
  cancelYoutubeDownload,
  findYoutubeSong,
  getYoutubeDownloaderStatus,
  listYoutubeJobs,
  searchYoutube,
  startYoutubeDownload,
  validateYoutubeRequest
} from "../services/ytdlp.js";

const downloadLimiter = createRateLimiter({ limit: 5, windowMs: 60 * 60 * 1000 });
const searchLimiter = createRateLimiter({ limit: 20, windowMs: 60 * 1000 });
const songLimiter = createRateLimiter({ limit: 30, windowMs: 60 * 60 * 1000 });

export async function externalRoutes(fastify) {
  /** Is yt-dlp usable on this server, and what are the current download limits? */
  fastify.get("/api/external/youtube", async () => {
    return getYoutubeDownloaderStatus({ refresh: true });
  });

  fastify.get("/api/external/youtube/jobs", async () => {
    return { jobs: listYoutubeJobs() };
  });

  fastify.get("/api/external/youtube/search", async (request) => {
    if (!searchLimiter(request.ip)) throw httpError(429, "Too many YouTube searches; try again shortly");
    return { results: await searchYoutube(request.query?.q) };
  });

  /**
   * Adds a YouTube video to the library and the queue. A video already in the library is queued
   * straight away (201); otherwise it is downloaded first and queued when ready (202 with the job).
   */
  fastify.post("/api/external/youtube/songs", async (request, reply) => {
    requireObjectBody(request.body);

    const requester = getRequester(request);
    const videoId = assertVideoId(request.body.videoId);
    const playNext = request.body.playNext ?? false;

    const existing = await findYoutubeSong(videoId);
    if (existing) {
      const item = await enqueueSong({ songId: existing.id, viewer: requester, playNext });
      return reply.code(201).send({ song: mapSong(existing), item });
    }

    await checkRequesterQueueCapacity(requester);
    if (!requester.isAdmin && !songLimiter(request.ip)) {
      throw httpError(429, "YouTube song limit reached; try again later");
    }

    const job = await addYoutubeSong({
      videoId,
      title: request.body.title,
      channel: request.body.channel,
      viewer: requester,
      playNext
    });

    return reply.code(202).send({ job });
  });

  fastify.post("/api/external/youtube/import", { preHandler: requireAdmin }, async (request, reply) => {
    requireObjectBody(request.body);
    if (request.body.authorized !== true) throw httpError(400, "Confirm permission to download and store this track");
    const videoId = assertVideoId(request.body.videoId);
    const existing = await findYoutubeSong(videoId);
    if (existing) return reply.code(200).send({ song: mapSong(existing) });
    const job = await addYoutubeSong({
      videoId,
      title: request.body.title,
      channel: request.body.channel,
      viewer: getRequester(request),
      importOnly: true
    });
    return reply.code(202).send({ job });
  });

  /**
   * Hands a YouTube link to yt-dlp. The finished folder is dropped into the import inbox, where the
   * folder importer turns it into a mood.
   */
  fastify.post("/api/external/youtube/download", async (request, reply) => {
    requireObjectBody(request.body);

    const requester = getRequester(request);
    const mode = typeof request.body.mode === "string" ? request.body.mode.trim().toLowerCase() : "audio";
    const playlist = request.body.playlist ?? false;

    // Validate before spending a rate-limit slot so typos do not lock a guest out for an hour.
    validateYoutubeRequest({ url: request.body.url, mode, playlist });

    if (!requester.isAdmin && !downloadLimiter(request.ip)) {
      throw httpError(429, "YouTube download limit reached; try again later");
    }

    const job = await startYoutubeDownload({
      url: request.body.url,
      folderName: request.body.folderName,
      mode,
      playlist,
      requestedBy: requester.name
    });

    return reply.code(202).send({ job });
  });

  fastify.delete("/api/external/youtube/jobs/:id", async (request) => {
    return { job: cancelYoutubeDownload(String(request.params?.id || "")) };
  });
}
