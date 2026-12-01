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
