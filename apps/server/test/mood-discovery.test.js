import { test } from "node:test";
import assert from "node:assert/strict";
import { createLabsClient } from "../src/services/mood-discovery.js";

const seed = "8f3471b5-7e6a-48da-86a9-c1c07a0f47ae";
const related = "12f65dca-de8f-43fe-a65d-f12a02aaadf3";

test("search exposes recording choices and related recordings are deduplicated", async () => {
  let time = 0;
  const requests = [];
  const client = createLabsClient({
    now: () => time, wait: async (delay) => { time += delay; },
    fetchImpl: async (url) => {
      requests.push(String(url));
      if (url.pathname.includes("recording-search")) return Response.json([
        { recording_mbid: seed, recording_name: "Song", artist_credit_name: "Artist", release_name: "Album" },
        { recording_mbid: "bad", recording_name: "Bad", artist_credit_name: "Artist" }
      ]);
      return Response.json([
        { recording_mbid: related, recording_name: "Related", artist_credit_name: "Another", score: 12 },
        { recording_mbid: related, recording_name: "Related", artist_credit_name: "Another", score: 12 },
        { recording_mbid: seed, recording_name: "Song", artist_credit_name: "Artist" }
      ]);
    }
  });
  assert.deepEqual(await client.search("Song", "Artist"), [{ id: seed, title: "Song", artist: "Artist", release: "Album" }]);
  assert.deepEqual(await client.similar(seed), [{ recordingId: related, title: "Related", artist: "Another", release: null, score: 12 }]);
  assert.equal(time, 1100);
  await client.similar(seed);
  assert.equal(requests.length, 2);
  await assert.rejects(client.search("Song", ""), { statusCode: 400 });
  await assert.rejects(client.similar("bad"), { statusCode: 400 });
});

test("labs reports provider failures", async () => {
  for (const response of [new Response("", { status: 500 }), new Response("bad"), Response.json({})]) {
    const client = createLabsClient({ fetchImpl: async () => response });
    await assert.rejects(client.similar(seed), { statusCode: 502 });
  }
});

test("labs honors retry-after without hanging the next request", async () => {
  let time = 0;
  let calls = 0;
  const client = createLabsClient({ now: () => time, wait: async (ms) => { time += ms; },
    fetchImpl: async () => {
      calls += 1;
      return new Response("", { status: 429, headers: { "retry-after": "120" } });
    } });
  await assert.rejects(client.similar(seed), { statusCode: 503 });
  await assert.rejects(client.similar(seed), { statusCode: 503 });
  assert.equal(calls, 1);
});
