import { requireObjectBody } from "../lib/http.js";
import { getRequester, requireAdmin } from "../lib/identity.js";
import { prisma } from "../db.js";
import { runtime } from "../runtime.js";
import { fetchWeeklyChart, previewGeneratedMood } from "../services/mood-generator.js";
import { labs } from "../services/mood-discovery.js";
import { listSpotifyMoodImports, startSpotifyMoodImport } from "../services/spotify-moods.js";
import {
  createMood,
  createMoodFromHistory,
  deleteMood,
  getMood,
  listMoods,
  selectMood,
  updateMood
} from "../services/moods.js";

export async function moodRoutes(fastify) {
  fastify.get("/api/moods/spotify-imports", { preHandler: requireAdmin }, async () => {
    return { jobs: await listSpotifyMoodImports() };
  });
  fastify.post("/api/moods/spotify-imports", { preHandler: requireAdmin }, async (request, reply) => {
    const body = requireObjectBody(request.body);
    const job = await startSpotifyMoodImport({ url: body.url, viewer: getRequester(request) });
    return reply.code(202).send({ job });
  });
  fastify.post("/api/moods/seed-recordings", { preHandler: requireAdmin }, async (request) => {
    const body = requireObjectBody(request.body);
    if (typeof body.seedId !== "string") throw Object.assign(new Error("A seed song is required"), { statusCode: 400 });
    const song = await prisma.song.findUnique({ where: { id: body.seedId } });
    if (!song) throw Object.assign(new Error("Seed song not found"), { statusCode: 404 });
    return { recordings: await labs.search(song.title, song.artist) };
  });
  fastify.post("/api/moods/similar-recordings", { preHandler: requireAdmin }, async (request) => {
    const body = requireObjectBody(request.body);
    return { recordings: await labs.similar(body.recordingId) };
  });
  fastify.post("/api/moods/generate-preview", { preHandler: requireAdmin }, async (request) => {
    const body = requireObjectBody(request.body);
    if (!runtime.partyDj) throw Object.assign(new Error("Party DJ analysis is unavailable"), { statusCode: 503 });
    return previewGeneratedMood({
      prisma, partyDj: runtime.partyDj, seedId: body.seedId,
      durationMinutes: body.durationMinutes, chart: await fetchWeeklyChart(),
      similar: body.recordingId ? await labs.similar(body.recordingId) : []
    });
  });
  fastify.get("/api/moods", async () => {
    return { moods: await listMoods() };
  });

  fastify.get("/api/moods/:id", async (request) => {
    return getMood(request.params?.id);
  });

  fastify.post("/api/moods", { preHandler: requireAdmin }, async (request, reply) => {
    requireObjectBody(request.body);
    return reply.code(201).send(await createMood(request.body));
  });

  fastify.post("/api/moods/from-history", { preHandler: requireAdmin }, async (request, reply) => {
    requireObjectBody(request.body);
    return reply.code(201).send(await createMoodFromHistory(request.body));
  });

  fastify.put("/api/moods/:id", { preHandler: requireAdmin }, async (request) => {
    requireObjectBody(request.body);
    return updateMood(request.params?.id, request.body);
  });

  fastify.delete("/api/moods/:id", { preHandler: requireAdmin }, async (request) => {
    return deleteMood(request.params?.id);
  });

  fastify.post("/api/moods/:id/select", { preHandler: requireAdmin }, async (request) => {
    return selectMood(request.params?.id, getRequester(request));
  });
}
