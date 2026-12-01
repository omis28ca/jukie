import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config.js";
import { renderTransition } from "../src/dj/render-transition.js";
import { planTransition } from "../src/dj/transition-plan.js";

async function writeClickTrack(path, bpm, channel) {
  const rate = 44100;
  const frames = 20 * rate;
  const pcm = Buffer.alloc(44 + frames * 4);
  pcm.write("RIFF", 0);
  pcm.writeUInt32LE(pcm.length - 8, 4);
  pcm.write("WAVEfmt ", 8);
  pcm.writeUInt32LE(16, 16);
  pcm.writeUInt16LE(1, 20);
  pcm.writeUInt16LE(2, 22);
  pcm.writeUInt32LE(rate, 24);
  pcm.writeUInt32LE(rate * 4, 28);
  pcm.writeUInt16LE(4, 32);
  pcm.writeUInt16LE(16, 34);
  pcm.write("data", 36);
  pcm.writeUInt32LE(frames * 4, 40);
  for (let beat = 0; beat < 20; beat += 60 / bpm) {
    const position = Math.round(beat * rate);
    for (let i = 0; i < 400 && position + i < frames; i += 1) {
      const sample = Math.round(25000 * Math.exp(-i / 100) * Math.sin(2 * Math.PI * 1000 * i / rate));
      pcm.writeInt16LE(sample, 44 + (position + i) * 4 + channel * 2);
    }
  }
  await writeFile(path, pcm);
}

function beats(bpm) {
  const result = [];
  for (let beat = 0; beat < 20; beat += 60 / bpm) result.push(beat);
  return { bpm, beatSeconds: result, beatConfidence: 3, durationSeconds: 20 };
}

test("renders a bounded overlap with both sources, without overwriting existing files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "irdj-transition-"));
  const a = join(directory, "a.wav");
  const b = join(directory, "b.wav");
  const output = join(directory, "mix.wav");
  try {
    for (const [file, frequency] of [[a, 440], [b, 880]]) {
      execFileSync(config.audioTranscodeExec, [
        "-nostdin", "-v", "error", "-f", "lavfi", "-i", `sine=frequency=${frequency}:duration=8`,
        "-c:a", "pcm_s16le", file
      ], { stdio: "pipe" });
    }
    const plan = { outgoingStart: 1, incomingStart: 0, duration: 6, speed: 1.02 };
    await renderTransition({ outgoingPath: a, incomingPath: b, outputPath: output, plan });
    const info = JSON.parse(execFileSync(config.audioProbeExec, [
      "-v", "error", "-show_entries", "format=duration", "-of", "json", output
    ]).toString());
    assert.ok(Math.abs(Number(info.format.duration) - 6) < 0.1);
    const original = await readFile(output);
    assert.ok(original.length > 6 * 44100 * 2 * 2 - 10000);
    const pcm = execFileSync(config.audioTranscodeExec, [
      "-nostdin", "-v", "error", "-ss", "2.5", "-t", "1", "-i", output,
      "-ac", "1", "-ar", "44100", "-f", "f32le", "pipe:1"
    ], { maxBuffer: 1024 * 1024 });
    const powerAt = (frequency) => {
      let sin = 0;
      let cos = 0;
      for (let index = 0; index < pcm.length / 4; index += 1) {
        const value = pcm.readFloatLE(index * 4);
        const phase = 2 * Math.PI * frequency * index / 44100;
        sin += value * Math.sin(phase);
        cos += value * Math.cos(phase);
      }
      return Math.hypot(sin, cos) / (pcm.length / 4);
    };
    assert.ok(powerAt(440) > 0.005, "outgoing source is audible in the overlap");
    assert.ok(powerAt(880) > 0.005, "incoming source is audible in the overlap");
    await assert.rejects(renderTransition({ outgoingPath: a, incomingPath: b, outputPath: output, plan }));
    assert.deepEqual(await readFile(output), original);
    await assert.rejects(renderTransition({ outgoingPath: a, incomingPath: b, outputPath: output, plan: { ...plan, speed: 2 } }));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rendered beat-matched audio aligns incoming and outgoing click tracks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "irdj-beats-"));
  const a = join(directory, "outgoing.wav");
  const b = join(directory, "incoming.wav");
  const output = join(directory, "mix.wav");
  try {
    await writeClickTrack(a, 128, 0);
    await writeClickTrack(b, 125, 1);
    const plan = planTransition(beats(128), beats(125));
    assert.equal(plan.mode, "beatmatched");
    await renderTransition({ outgoingPath: a, incomingPath: b, outputPath: output, plan });
    const pcm = execFileSync(config.audioTranscodeExec, [
      "-nostdin", "-v", "error", "-i", output, "-ac", "2", "-ar", "44100", "-f", "s16le", "pipe:1"
    ], { maxBuffer: 2 * 1024 * 1024 });
    const expected = plan.outgoingBeat - plan.outgoingStart;
    const peakTime = (channel) => {
      const start = Math.max(0, Math.floor((expected - 0.15) * 44100));
      const end = Math.min(pcm.length / 4, Math.ceil((expected + 0.15) * 44100));
      let peak = 0;
      let position = start;
      for (let frame = start; frame < end; frame += 1) {
        const magnitude = Math.abs(pcm.readInt16LE(frame * 4 + channel * 2));
        if (magnitude > peak) { peak = magnitude; position = frame; }
      }
      assert.ok(peak > 100, `channel ${channel} should contain a click`);
      return position / 44100;
    };
    const outgoingPeak = peakTime(0);
    const incomingPeak = peakTime(1);
    assert.ok(Math.abs(outgoingPeak - incomingPeak) < 0.04, `beat offset was ${incomingPeak - outgoingPeak}s`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
