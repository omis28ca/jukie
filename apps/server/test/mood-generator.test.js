import { test } from "node:test";
import assert from "node:assert/strict";
import { createChartClient, previewGeneratedMood } from "../src/services/mood-generator.js";

const songs = [
  { id: "seed", title: "Slow song", artist: "A", duration: 180 },
  { id: "half", title: "Half time", artist: "B", duration: 200 },
  { id: "chart", title: "Popular", artist: "C", duration: 180 },
  { id: "fast", title: "Fast", artist: "D", duration: 180 },
  { id: "different", title: "Different", artist: "E", duration: 180 },
  { id: "unknown", title: "Unknown", artist: "F", duration: 180 }
];
const analyses = {
  seed: { bpm: 80, danceability: 1 },
  half: { bpm: 160, danceability: 1 },
  chart: { bpm: 80, danceability: 1 },
  fast: { bpm: 120, danceability: 1 },
  different: { bpm: 80, danceability: 2 }
};
const chart = { updatedAt: 123, recordings: [
  { track_name: "Popular", artist_name: "C" },
  { track_name: "Missing", artist_name: "Z", recording_mbid: "mbid" }
] };
const context = {
  prisma: { song: { findMany: async () => songs } },
  partyDj: { getAnalysis: async (id) => analyses[id] },
  seedId: "seed",
  durationMinutes: 10,
  chart
};

test("preview respects seed-relative tempo, danceability, duration and weekly chart", async () => {
  const result = await previewGeneratedMood(context);
  assert.deepEqual(result.songs.map((song) => song.id), ["seed", "chart", "half"]);
  assert.equal(result.durationSeconds, 560);
  assert.equal(result.targetSeconds, 600);
  assert.equal(result.unanalyzed, 1);
  assert.deepEqual(result.missing, [{ title: "Missing", artist: "Z", recordingId: "mbid" }]);
  const short = await previewGeneratedMood({ ...context, durationMinutes: 6 });
  assert.equal(short.durationSeconds, 360);
  assert.deepEqual(short.songs.map((song) => song.id), ["seed", "chart"]);
});

test("preview rejects invalid limits and unanalyzed seeds", async () => {
  for (const durationMinutes of [0, 241, 2.5, "60"]) {
    await assert.rejects(previewGeneratedMood({ ...context, durationMinutes }), { statusCode: 400 });
  }
  await assert.rejects(previewGeneratedMood({ ...context, durationMinutes: 1 }), { statusCode: 409 });
  await assert.rejects(previewGeneratedMood({ ...context, seedId: "unknown" }), { statusCode: 409 });
  await assert.rejects(previewGeneratedMood({ ...context, seedId: "missing" }), { statusCode: 404 });
});

test("duration includes fractional analysis duration rather than rounded metadata", async () => {
  const partyDj = { getAnalysis: async (id) => ({ ...analyses[id], durationSeconds: id === "seed" ? 180.5 : 180 }) };
  const result = await previewGeneratedMood({ ...context, durationMinutes: 6, partyDj });
  assert.deepEqual(result.songs.map((song) => song.id), ["seed"]);
  assert.equal(result.durationSeconds, 180.5);
});

test("confirmed seed associations influence selection and missing suggestions", async () => {
  const similar = [{ title: "Half time", artist: "B", recordingId: "one" },
    { title: "Related", artist: "Z", recordingId: "two" }];
  const result = await previewGeneratedMood({ ...context, similar });
  assert.deepEqual(result.songs.map((song) => song.id), ["seed", "half", "chart"]);
  assert.deepEqual(result.missingSimilar, [similar[1]]);
});

test("chart client coalesces requests, caches and obeys 429 retry", async () => {
  let time = 100000;
  let calls = 0;
  let limited = false;
  const client = createChartClient({ now: () => time, fetchImpl: async () => {
    calls += 1;
    return limited ? new Response("", { status: 429, headers: { "retry-after": "120" } }) :
      Response.json({ payload: { recordings: chart.recordings, last_updated: 123 } });
  } });
  const [a, b] = await Promise.all([client(), client()]);
  assert.deepEqual(a, b);
  await client();
  assert.equal(calls, 1);
  time += 300001;
  limited = true;
  await assert.rejects(client(), { statusCode: 503 });
  time += 1000;
  await assert.rejects(client(), { statusCode: 503 });
  assert.equal(calls, 2);
  time += 120000;
  limited = false;
  await client();
  assert.equal(calls, 3);
});

test("chart client reports provider errors and malformed data", async () => {
  for (const response of [new Response("", { status: 500 }), new Response("bad"), Response.json({ payload: {} })]) {
    const client = createChartClient({ fetchImpl: async () => response });
    await assert.rejects(client(), { statusCode: 502 });
  }
  const client = createChartClient({ fetchImpl: async () => { throw new Error("offline"); } });
  await assert.rejects(client(), { statusCode: 502 });
});

test("chart client observes rate limit reset headers", async () => {
  let time = 0;
  let calls = 0;
  const client = createChartClient({ now: () => time, fetchImpl: async () => {
    calls += 1;
    return Response.json({ payload: { recordings: [] } }, {
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset-in": "400" }
    });
  } });
  await client();
  time = 301000;
  await assert.rejects(client(), { statusCode: 503 });
  assert.equal(calls, 1);
  time = 401000;
  await client();
  assert.equal(calls, 2);
});
