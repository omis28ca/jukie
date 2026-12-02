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
  const removed = { id: "removed", songId: "song", createdAt: new Date(), song: { artist: "A" } };
  const prisma = {
    appSetting: {
      async findUnique() { return null; },
      async findMany() { return []; }
    },
    async $transaction(callback) { return callback(this); },
    queueItem: {
      async findMany({ where }) {
        if (where.songId) return [];
        queries += 1;
        return queries === 1 ? [removed] : [];
      },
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

test("plays an eligible song before a recently played queued duplicate", async () => {
  const items = [
    { id: "blocked", songId: "a", createdAt: new Date(1), song: { artist: "A" } },
    { id: "eligible", songId: "b", createdAt: new Date(2), song: { artist: "B" } }
  ];
  let selected;
  let calls = 0;
  const prisma = {
    appSetting: {
      async findUnique() { return null; },
      async findMany() { return [{ key: "playback.lastStarted.a", value: new Date().toISOString() }]; }
    },
    queueItem: {
      async findMany({ where }) {
        if (where.songId) return [];
        return ++calls === 1 ? items : [];
      },
      async updateMany({ where }) { selected = where.id; return { count: 0 }; }
    },
    async $transaction(callback) { return callback(this); }
  };
  setRuntime({ partyDj: null });
  const player = createPlayerService({ prisma, io: { emit() {} } });
  await player.ensurePlaying();
  assert.equal(selected, "eligible");
  await player.shutdown();
});

test("retains a blocked request and rechecks it after the interval is disabled", async () => {
  const item = { id: "waiting", songId: "a", createdAt: new Date(), song: { artist: "A" } };
  let interval = "60";
  let selected = null;
  const prisma = {
    appSetting: {
      async findUnique() { return { value: interval }; },
      async findMany() { return [{ key: "playback.lastStarted.a", value: new Date().toISOString() }]; }
    },
    queueItem: {
      async findMany({ where }) { return where.songId ? [] : (selected ? [] : [item]); },
      async updateMany({ where }) { selected = where.id; return { count: 0 }; }
    },
    async $transaction(callback) { return callback(this); }
  };
  setRuntime({ partyDj: null });
  const player = createPlayerService({ prisma, io: { emit() {} } });
  await player.ensurePlaying();
  assert.equal(selected, null);
  interval = "0";
  await player.ensurePlaying();
  assert.equal(selected, item.id);
  await player.shutdown();
});
