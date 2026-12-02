function normalizeArtist(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function artistAwareOrder(items, previousArtist = "") {
  const remaining = [...items];
  const ordered = [];
  let lastArtist = normalizeArtist(previousArtist);

  while (remaining.length) {
    let pickIndex = remaining.findIndex((item) => normalizeArtist(item.song?.artist) !== lastArtist);
    if (pickIndex < 0) pickIndex = 0;
    const [picked] = remaining.splice(pickIndex, 1);
    ordered.push(picked);
    lastArtist = normalizeArtist(picked.song?.artist);
  }

  return ordered;
}

function staggerPlayNext(items, previousRequesterKey) {
  const groups = new Map();
  for (const item of items) {
    const key = item.requesterKey || "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const keys = [...groups.keys()];
  const previous = keys.indexOf(previousRequesterKey);
  if (previous >= 0) keys.push(...keys.splice(0, previous + 1));
  const ordered = [];
  while (keys.length) {
    for (let index = 0; index < keys.length;) {
      const group = groups.get(keys[index]);
      ordered.push(group.shift());
      if (!group.length) keys.splice(index, 1);
      else index += 1;
    }
  }
  return ordered;
}

/**
 * Queue policy:
 * 1) `playNext` tracks win and rotate between requesters, preserving each requester's order.
 * 2) Guest requests precede automatic DJ picks. Within each group, avoid consecutive artists.
 */
export function orderQueuedItems(items, { previousArtist = "", previousRequesterKey = null } = {}) {
  const queue = Array.isArray(items) ? items : [];
  const sortedPlayNext = queue
    .filter((item) => item.playNext)
    .sort((a, b) => Number(new Date(a.createdAt)) - Number(new Date(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
  const immediate = sortedPlayNext.filter((item) => Number(new Date(item.createdAt)) === 0);
  const playNext = [...immediate, ...staggerPlayNext(
    sortedPlayNext.filter((item) => Number(new Date(item.createdAt)) !== 0),
    immediate.length ? immediate[immediate.length - 1].requesterKey : previousRequesterKey
  )];
  const regular = queue.filter((item) => !item.playNext);

  const orderedRegular = [...regular].sort(
    (a, b) => Number(new Date(a.createdAt)) - Number(new Date(b.createdAt)) || String(a.id).localeCompare(String(b.id))
  );

  const initialArtist = playNext.length
    ? normalizeArtist(playNext[playNext.length - 1].song?.artist)
    : normalizeArtist(previousArtist);

  const guests = artistAwareOrder(orderedRegular.filter((item) => item.requesterKey !== "party-dj"), initialArtist);
  const lastGuestArtist = guests.length ? guests[guests.length - 1].song?.artist : initialArtist;
  return [...playNext, ...guests, ...artistAwareOrder(
    orderedRegular.filter((item) => item.requesterKey === "party-dj"), lastGuestArtist
  )];
}
