import { test } from "node:test";
import assert from "node:assert/strict";
import { createPlayerService } from "../src/services/player.js";
import { setRuntime } from "../src/runtime.js";

test("rechecks the queue when another playback request arrives during advancement", async () => {
  let release;
  let queried;
  const firstQueryStarted = new Promise((resolve) => { queried = resolve; });
  const firstQueryReleased = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const prisma = {
    queueItem: {
      async findMany() {
        calls += 1;
        if (calls === 1) {
          queried();
          await firstQueryReleased;
        }
        return [];
      }
    }
  };
  setRuntime({ partyDj: null });
  const player = createPlayerService({ prisma, io: { emit() {} } });
  const initial = player.ensurePlaying();
  await firstQueryStarted;
  const concurrent = player.ensurePlaying();
  release();
  await Promise.all([initial, concurrent]);
  assert.equal(calls, 2);
  await player.shutdown();
});

test("does not revive a track removed while the player was selecting it", async () => {
  let queries = 0;
  const removed = { id: "removed", createdAt: new Date(), song: { artist: "A" } };
  const prisma = {
    queueItem: {
      async findMany() { queries += 1; return queries === 1 ? [removed] : []; },
      async updateMany({ where }) {
        assert.deepEqual(where, { id: removed.id, status: "queued" });
        return { count: 0 };
      }
    }
  };
  setRuntime({ partyDj: null });
  const player = createPlayerService({ prisma, io: { emit() {} } });
  await player.ensurePlaying();
  assert.equal(queries, 2);
  assert.equal(player.getState().state, "idle");
  await player.shutdown();
});
