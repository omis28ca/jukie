import { test } from "node:test";
import assert from "node:assert/strict";
import { orderQueuedItems } from "../src/services/queue-order.js";

test("guest requests take precedence over auto DJ picks even when artist avoidance applies", () => {
  const items = [
    { id: "dj", requesterKey: "party-dj", createdAt: new Date(0), song: { artist: "Different" } },
    { id: "guest", requesterKey: "guest", createdAt: new Date(1), song: { artist: "Previous" } },
    { id: "pin", requesterKey: "another", playNext: true, createdAt: new Date(2), song: { artist: "Previous" } }
  ];
  assert.deepEqual(orderQueuedItems(items, { previousArtist: "Previous" }).map((item) => item.id),
    ["pin", "guest", "dj"]);
});

test("play-next requests alternate in requester FIFO order", () => {
  const items = ["u1-s1", "u1-s2", "u1-s3", "u2-s1", "u2-s2", "u2-s3", "u2-s4"]
    .map((id, index) => ({ id, requesterKey: id.split("-")[0], playNext: true, createdAt: new Date(index + 1) }));
  const expected = ["u1-s1", "u2-s1", "u1-s2", "u2-s2", "u1-s3", "u2-s3", "u2-s4"];
  assert.deepEqual(orderQueuedItems(items).map((item) => item.id), expected);
  let pending = items;
  for (const [index, id] of expected.entries()) {
    const previousRequesterKey = index ? expected[index - 1].split("-")[0] : null;
    const ordered = orderQueuedItems(pending, { previousRequesterKey });
    assert.equal(ordered[0].id, id);
    pending = pending.filter((item) => item.id !== id);
  }
});

test("rotation handles three requesters, ties, regular tracks and play now", () => {
  const item = (id, requesterKey, time, playNext = true) => ({ id, requesterKey, createdAt: new Date(time), playNext });
  const items = [
    item("a1", "a", 1), item("a2", "a", 2), item("b1", "b", 3),
    item("b2", "b", 3), item("c1", "c", 4), item("regular", "d", 1, false)
  ];
  assert.deepEqual(orderQueuedItems(items).map((entry) => entry.id), ["a1", "b1", "c1", "a2", "b2", "regular"]);
  assert.deepEqual(orderQueuedItems(items, { previousRequesterKey: "a" }).map((entry) => entry.id),
    ["b1", "c1", "a1", "b2", "a2", "regular"]);
  assert.equal(orderQueuedItems([...items, item("now", "a", 0)], { previousRequesterKey: "a" })[0].id, "now");
});
