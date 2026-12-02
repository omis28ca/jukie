import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { synthesizeShoutout } from "../src/services/dj-voice.js";

test("synthesizes an admin message without exposing credentials", async () => {
  const directory = await mkdtemp(join(tmpdir(), "irdj-voice-test-"));
  const outputPath = join(directory, "voice.mp3");
  try {
    let request;
    await synthesizeShoutout({
      text: " Hello party! ", apiKey: "test-key", voiceId: "test-voice", outputPath,
      fetchImpl: async (url, options) => {
        request = { url, options };
        return new Response(Buffer.from("audio"), { headers: { "content-type": "audio/mpeg" } });
      }
    });
    assert.equal(JSON.parse(request.options.body).text, "Hello party!");
    assert.equal(request.options.headers["xi-api-key"], "test-key");
    assert.equal(await readFile(outputPath, "utf8"), "audio");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects invalid text, missing configuration, and provider errors", async () => {
  const opts = { text: "hello", apiKey: "key", voiceId: "voice", outputPath: "unused" };
  await assert.rejects(synthesizeShoutout({ ...opts, text: " " }), { statusCode: 400 });
  await assert.rejects(synthesizeShoutout({ ...opts, text: "x".repeat(251) }), { statusCode: 400 });
  await assert.rejects(synthesizeShoutout({ ...opts, apiKey: "" }), { statusCode: 503 });
  await assert.rejects(synthesizeShoutout({
    ...opts, fetchImpl: async () => new Response("private provider details", { status: 401 })
  }), { statusCode: 502, message: "DJ voice service returned HTTP 401" });
  await assert.rejects(synthesizeShoutout({
    ...opts, fetchImpl: async () => new Response("not audio", { headers: { "content-type": "text/plain" } })
  }), { statusCode: 502 });
});

test("synthesis supports an independent announcement voice", async () => {
  const directory = await mkdtemp(join(tmpdir(), "irdj-announcement-"));
  try {
    let url;
    await synthesizeShoutout({
      text: "Announcement", apiKey: "test-key", voiceId: "other-voice", voiceLabel: "Announcement voice",
      outputPath: join(directory, "voice.mp3"),
      fetchImpl: async (target) => {
        url = target;
        return new Response(Buffer.from("audio"), { headers: { "content-type": "audio/mpeg" } });
      }
    });
    assert.match(url, /\/other-voice$/);
    await assert.rejects(synthesizeShoutout({ text: "Hello", apiKey: "key", voiceId: "", voiceLabel: "Announcement voice" }),
      { statusCode: 503, message: "Announcement voice is not configured on the server" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
