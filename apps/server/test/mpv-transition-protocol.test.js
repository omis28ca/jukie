import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createConnection } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { config } from "../src/config.js";

test("mpv plays an overlap and an offset incoming track through one audio output", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "irdj-mpv-transition-"));
  const ipc = config.isWindows ? `irdj-transition-${process.pid}-${Date.now()}` : join(directory, "mpv.sock");
  const connectPath = config.isWindows ? `\\\\.\\pipe\\${ipc}` : ipc;
  const files = ["outgoing", "overlap", "incoming"].map((name) => join(directory, `${name}.wav`));
  let mpvProcess;
  let socket;
  try {
    for (const [index, path] of files.entries()) {
      execFileSync(config.audioTranscodeExec, [
        "-nostdin", "-v", "error", "-f", "lavfi", "-i", `sine=frequency=${440 + index * 100}:duration=12`,
        "-c:a", "pcm_s16le", path
      ], { stdio: "pipe" });
    }
    mpvProcess = spawn(config.playerExec, [
      "--no-config", "--no-video", "--really-quiet", "--ao=null",
      `--input-ipc-server=${ipc}`, files[0]
    ], { stdio: "ignore" });
    const exited = new Promise((resolve) => mpvProcess.once("close", resolve));
    for (let attempt = 0; attempt < 100 && !socket; attempt += 1) {
      try {
        socket = await new Promise((resolve, reject) => {
          const connection = createConnection(connectPath);
          connection.once("connect", () => resolve(connection));
          connection.once("error", reject);
        });
      } catch {
        await sleep(50);
      }
    }
    assert.ok(socket, "mpv IPC must be available");
    const pending = new Map();
    let requestId = 0;
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const message = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        const waiting = pending.get(message.request_id);
        if (waiting) {
          pending.delete(message.request_id);
          if (message.error !== "success") waiting.reject(new Error(message.error));
          else waiting.resolve(message.data);
        }
      }
    });
    function command(args) {
      return new Promise((resolve, reject) => {
        const id = ++requestId;
        pending.set(id, { resolve, reject });
        socket.write(`${JSON.stringify({ command: args, request_id: id })}\n`);
      });
    }
    async function waitForPath(path) {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
          if (await command(["get_property", "path"]) === path) return;
        } catch (error) {
          if (error.message !== "property unavailable") throw error;
        }
        await sleep(50);
      }
      throw new Error(`mpv did not load ${path}`);
    }
    async function waitForPosition() {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
          const position = await command(["get_property", "time-pos"]);
          if (Number.isFinite(position)) return position;
        } catch (error) {
          if (error.message !== "property unavailable") throw error;
        }
        await sleep(50);
      }
      throw new Error("mpv did not report a playback position");
    }
    await waitForPath(files[0]);
    await command(["loadfile", files[1], "append"]);
    try {
      await command(["loadfile", files[2], "append", { start: "6", speed: "1.02" }]);
    } catch (error) {
      if (error.message !== "invalid parameter") throw error;
      await command(["loadfile", files[2], "append", -1, { start: "6", speed: "1.02" }]);
    }
    await command(["playlist-next", "force"]);
    await waitForPath(files[1]);
    await waitForPosition();
    await command(["set_property", "pause", true]);
    const pausedAt = await command(["get_property", "time-pos"]);
    await sleep(300);
    const stillPausedAt = await command(["get_property", "time-pos"]);
    assert.ok(Math.abs(stillPausedAt - pausedAt) < 0.1);
    await command(["set_property", "pause", false]);
    await command(["playlist-next", "force"]);
    await waitForPath(files[2]);
    const incomingPosition = await waitForPosition();
    assert.ok(incomingPosition >= 5.9 && incomingPosition < 7, `incoming offset was ${incomingPosition}`);
    assert.ok(Math.abs((await command(["get_property", "speed"])) - 1.02) < 0.001);
    await command(["set_property", "speed", 1]);
    await command(["quit"]);
    assert.equal(await exited, 0);
  } finally {
    socket?.destroy();
    if (mpvProcess && mpvProcess.exitCode === null) {
      mpvProcess.kill();
      await new Promise((resolve) => mpvProcess.once("close", resolve));
    }
    await rm(directory, { recursive: true, force: true });
  }
});
