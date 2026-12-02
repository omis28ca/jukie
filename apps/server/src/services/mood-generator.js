import { httpError } from "../lib/http.js";
import { mapSong } from "../lib/serializers.js";
import { listenbrainzRequest } from "./listenbrainz-request.js";

const CHART_URL = "https://api.listenbrainz.org/1/stats/sitewide/recordings?range=week&count=100";
const CHART_AGENT = "IrDJ/1.0 (https://github.com/omis28ca/jukie)";

function normalized(value) {
  return String(value || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function identity(title, artist) {
  return `${normalized(title)}\u0000${normalized(artist)}`;
}

function distance(first, second) {
  const ratio = second.bpm / first.bpm;
  const tempo = Math.min(Math.abs(Math.log2(ratio)), Math.abs(Math.log2(ratio * 2)), Math.abs(Math.log2(ratio / 2)));
  const dance = Math.abs(first.danceability - second.danceability);
  return { tempo, dance, score: tempo * 4 + dance };
}

function validAnalysis(value) {
  return value && Number.isFinite(value.bpm) && value.bpm > 0 && Number.isFinite(value.danceability);
}

function durationOf(song, analysis) {
  const duration = Number(song.duration);
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const analyzed = analysis?.durationSeconds;
  return Number.isFinite(analyzed) && analyzed > 0 ? Math.max(duration, analyzed) : duration;
}

export function createChartClient({ fetchImpl = listenbrainzRequest, now = Date.now } = {}) {
  let cached = null;
  let expires = 0;
  let nextRequest = 0;
  let pending = null;
  return async function fetchWeeklyChart() {
    if (cached && now() < expires) return cached;
    if (pending) return pending;
    if (now() < nextRequest) throw httpError(503, "ListenBrainz rate limit reached; try again later");
    nextRequest = now() + 1000;
    pending = (async () => {
      let response;
      try {
        response = await fetchImpl(CHART_URL, { headers: { "User-Agent": CHART_AGENT }, signal: AbortSignal.timeout(15000) });
      } catch (error) {
        if (error.statusCode === 503) throw error;
        throw httpError(502, "ListenBrainz weekly chart is unavailable");
      }
      const remainingHeader = response.headers.get("x-ratelimit-remaining");
      const resetHeader = response.headers.get("x-ratelimit-reset-in");
      const remaining = Number(remainingHeader);
      const resetSeconds = Number(resetHeader);
      if (remainingHeader !== null && remaining <= 0 && resetHeader !== null &&
          Number.isFinite(resetSeconds) && resetSeconds > 0) {
        nextRequest = Math.max(nextRequest, now() + resetSeconds * 1000);
      }
      if (response.status === 429) {
        const retry = response.headers.get("retry-after");
        const seconds = Number(retry);
        const delay = retry && Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retry) - now();
        nextRequest = Math.max(nextRequest, now() + (Number.isFinite(delay) && delay > 0 ? Math.max(1000, delay) : 60000));
        throw httpError(503, "ListenBrainz rate limit reached; try again later");
      }
      if (!response.ok) throw httpError(502, `ListenBrainz weekly chart returned HTTP ${response.status}`);
      let data;
      try { data = await response.json(); } catch { throw httpError(502, "ListenBrainz returned invalid JSON"); }
      if (!Array.isArray(data?.payload?.recordings)) throw httpError(502, "ListenBrainz returned an invalid chart");
      cached = { recordings: data.payload.recordings.filter((track) => track && typeof track === "object"), updatedAt: data.payload.last_updated ?? null };
      expires = now() + 5 * 60 * 1000;
      return cached;
    })();
    try { return await pending; } finally { pending = null; }
  };
}

export const fetchWeeklyChart = createChartClient();

export async function previewGeneratedMood({ prisma, partyDj, seedId, durationMinutes, chart, similar = [] }) {
  if (typeof seedId !== "string" || !seedId.trim()) throw httpError(400, "A seed song is required");
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 240) {
    throw httpError(400, "Duration must be between 1 and 240 minutes");
  }
  const songs = await prisma.song.findMany();
  const seed = songs.find((song) => song.id === seedId);
  if (!seed) throw httpError(404, "Seed song not found");
  const seedAnalysis = await partyDj.getAnalysis(seed.id);
  if (!validAnalysis(seedAnalysis)) throw httpError(409, "Analyze the seed song with Party DJ before generating a mood");
  const limit = durationMinutes * 60;
  const seedDuration = durationOf(seed, seedAnalysis);
  if (!seedDuration || seedDuration > limit) {
    throw httpError(409, "Seed duration is missing or exceeds the requested duration");
  }
  const chartRanks = new Map();
  for (const [index, track] of chart.recordings.entries()) {
    const key = identity(track.track_name, track.artist_name);
    if (normalized(track.track_name) && normalized(track.artist_name) && !chartRanks.has(key)) chartRanks.set(key, index);
  }
  const libraryIdentities = new Set(songs.filter((song) => song.title && song.artist).map((song) => identity(song.title, song.artist)));
  const similarIdentities = new Set(similar.map((track) => identity(track.title, track.artist)));
  const missingSimilar = similar.filter((track) => !libraryIdentities.has(identity(track.title, track.artist)));
  const missing = chart.recordings.filter((track) => track.track_name && track.artist_name &&
    !libraryIdentities.has(identity(track.track_name, track.artist_name)))
    .map((track) => ({ title: track.track_name, artist: track.artist_name, recordingId: track.recording_mbid || null }));
  const candidates = [];
  let unanalyzed = 0;
  let missingDuration = 0;
  for (const song of songs) {
    if (song.id === seed.id) continue;
    const analysis = await partyDj.getAnalysis(song.id);
    if (!validAnalysis(analysis)) { unanalyzed += 1; continue; }
    const duration = durationOf(song, analysis);
    if (!duration) { missingDuration += 1; continue; }
    const delta = distance(seedAnalysis, analysis);
    if (delta.tempo > Math.log2(1.15) || delta.dance > 0.6) continue;
    candidates.push({ song, analysis, duration, seedDistance: delta.score, rank: chartRanks.get(identity(song.title, song.artist)),
      similar: similarIdentities.has(identity(song.title, song.artist)) });
  }
  const selected = [seed];
  let seconds = seedDuration;
  let previous = seedAnalysis;
  let previousArtist = normalized(seed.artist);
  while (candidates.length) {
    const eligible = candidates.filter((entry) => seconds + entry.duration <= limit);
    if (!eligible.length) break;
    eligible.sort((a, b) => {
      const score = (entry) => entry.seedDistance + distance(previous, entry.analysis).score +
        (normalized(entry.song.artist) && normalized(entry.song.artist) === previousArtist ? 0.6 : 0) -
        (entry.similar ? 0.5 : 0) -
        (entry.rank === undefined ? 0 : 0.4 * (1 - entry.rank / 100));
      return score(a) - score(b) || String(a.song.id).localeCompare(String(b.song.id));
    });
    const choice = eligible[0];
    candidates.splice(candidates.indexOf(choice), 1);
    selected.push(choice.song);
    seconds += choice.duration;
    previous = choice.analysis;
    previousArtist = normalized(choice.song.artist);
  }
  return {
    songs: selected.map(mapSong),
    durationSeconds: seconds,
    targetSeconds: limit,
    unanalyzed,
    missingDuration,
    chartUpdatedAt: chart.updatedAt,
    missingSimilar,
    missing
  };
}
