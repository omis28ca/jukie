import { httpError } from "../lib/http.js";
import { listenbrainzRequest } from "./listenbrainz-request.js";

const AGENT = "IrDJ/1.0 (https://github.com/omis28ca/jukie)";
const ALGORITHM = "session_based_days_180_session_300_contribution_5_threshold_15_limit_50_skip_30";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createLabsClient({ fetchImpl = listenbrainzRequest, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now } = {}) {
  let tail = Promise.resolve();
  let next = 0;
  const cache = new Map();
  async function get(url) {
    const key = String(url);
    const entry = cache.get(key);
    if (entry && now() < entry.expires) return entry.data;
    const task = tail.then(async () => {
      const cached = cache.get(key);
      if (cached && now() < cached.expires) return cached.data;
      const delay = next - now();
      if (delay > 15000) throw httpError(503, "ListenBrainz Labs rate limit reached; try again later");
      if (delay > 0) await wait(delay);
      next = now() + 1100;
      let response;
      try {
        response = await fetchImpl(url, { headers: { "User-Agent": AGENT }, signal: AbortSignal.timeout(15000) });
      } catch (error) {
        if (error.statusCode === 503) throw error;
        throw httpError(502, "ListenBrainz Labs is unavailable");
      }
      if (response.status === 429) {
        const retry = Number(response.headers.get("retry-after"));
        next = now() + (Number.isFinite(retry) && retry > 0 ? retry * 1000 : 60000);
        throw httpError(503, "ListenBrainz Labs rate limit reached; try again later");
      }
      if (!response.ok) throw httpError(502, `ListenBrainz Labs returned HTTP ${response.status}`);
      let data;
      try { data = await response.json(); } catch { throw httpError(502, "ListenBrainz Labs returned invalid JSON"); }
      if (!Array.isArray(data)) throw httpError(502, "ListenBrainz Labs returned invalid results");
      if (cache.size >= 100) cache.delete(cache.keys().next().value);
      cache.set(key, { data, expires: now() + 300000 });
      return data;
    });
    tail = task.catch(() => {});
    return task;
  }
  return {
    async search(title, artist) {
      if (typeof title !== "string" || typeof artist !== "string" || !title.trim() || !artist.trim()) {
        throw httpError(400, "The seed needs a title and artist to search MusicBrainz");
      }
      const url = new URL("https://labs.api.listenbrainz.org/recording-search/json");
      url.searchParams.set("query", `${artist} ${title}`.slice(0, 200));
      const records = await get(url);
      return records.filter((r) => r && UUID.test(r.recording_mbid) && r.recording_name && r.artist_credit_name)
        .slice(0, 25).map((r) => ({
          id: r.recording_mbid, title: r.recording_name, artist: r.artist_credit_name, release: r.release_name || null
        }));
    },
    async similar(recordingId) {
      if (typeof recordingId !== "string" || !UUID.test(recordingId)) throw httpError(400, "A valid MusicBrainz recording id is required");
      const url = new URL("https://labs.api.listenbrainz.org/similar-recordings/json");
      url.searchParams.set("recording_mbids", recordingId);
      url.searchParams.set("algorithm", ALGORITHM);
      const records = await get(url);
      const unique = new Map();
      for (const r of records) {
        if (!r || !UUID.test(r.recording_mbid) || !r.recording_name || !r.artist_credit_name || r.recording_mbid === recordingId) continue;
        if (!unique.has(r.recording_mbid)) unique.set(r.recording_mbid, {
          recordingId: r.recording_mbid, title: r.recording_name, artist: r.artist_credit_name,
          release: r.release_name || null, score: Number.isFinite(r.score) ? r.score : null
        });
      }
      return [...unique.values()].slice(0, 100);
    }
  };
}

export const labs = createLabsClient();
