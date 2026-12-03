import { randomUUID } from "node:crypto";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { httpError } from "../lib/http.js";
import { runtime } from "../runtime.js";
import { addYoutubeSong, searchYoutube, waitForYoutubeJob } from "./ytdlp.js";

const KEY_PREFIX = "spotifyMoodImport.";
const MAX_HTML_BYTES = 3 * 1024 * 1024;
const activeJobs = new Set();
let stopping = false;

export function spotifyPlaylistId(value) {
  let url;
  try { url = new URL(value); } catch { throw httpError(400, "Enter a valid Spotify playlist URL"); }
  const match = url.pathname.match(/^\/playlist\/([a-zA-Z0-9]{22})\/?$/);
  if (url.protocol !== "https:" || url.hostname !== "open.spotify.com" || url.port ||
      url.username || url.password || !match) {
    throw httpError(400, "Enter a valid open.spotify.com playlist URL");
  }
  return match[1];
}

export function parseSpotifyEmbed(html, playlistId) {
  const match = html.match(/<script\b[^>]*\bid="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (!match) throw httpError(502, "Spotify did not return readable playlist data");
  let entity;
  try { entity = JSON.parse(match[1])?.props?.pageProps?.state?.data?.entity; }
  catch { throw httpError(502, "Spotify returned invalid playlist data"); }
  if (entity?.type !== "playlist" || entity.id !== playlistId || !Array.isArray(entity.trackList)) {
    throw httpError(404, "Spotify playlist is unavailable or not public");
  }
  if (!entity.trackList.length) throw httpError(422, "This Spotify playlist has no available tracks");
  const tracks = entity.trackList.map((track) => ({
    title: typeof track.title === "string" ? track.title.trim() : "",
    artist: typeof track.subtitle === "string" ? track.subtitle.trim() : "",
    duration: Number.isFinite(track.duration) ? track.duration / 1000 : null,
    uri: typeof track.uri === "string" ? track.uri : "",
    status: "pending",
    songId: null,
    error: null
  }));
  return { name: String(entity.name || entity.title || "Spotify playlist").trim().slice(0, 80), tracks };
}

async function fetchSpotifyHtml(url, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { "User-Agent": "IrDJ/1.0", Accept: "text/html" },
      redirect: "error", signal: AbortSignal.timeout(15000)
    });
  } catch (error) {
    throw httpError(502, `Could not reach Spotify: ${error.message}`);
  }
  if (!response.ok) throw httpError(502, `Spotify returned HTTP ${response.status}`);
  if (Number(response.headers.get("content-length")) > MAX_HTML_BYTES) throw httpError(502, "Spotify playlist response is too large");
  const reader = response.body?.getReader();
  if (!reader) throw httpError(502, "Spotify returned an empty response");
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_HTML_BYTES) throw httpError(502, "Spotify playlist response is too large");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString("utf8");
}

export function spotifyPlaylistTotal(html, id) {
  const match = html.match(/<script\b[^>]*\bid="initialState"[^>]*>([\s\S]*?)<\/script>/i);
  if (!match) throw httpError(502, "Spotify did not provide the playlist's total track count");
  let total;
  try {
    const state = JSON.parse(Buffer.from(match[1], "base64").toString("utf8"));
    total = state?.entities?.items?.[`spotify:playlist:${id}`]?.content?.totalCount;
  } catch { throw httpError(502, "Spotify returned an invalid playlist track count"); }
  if (!Number.isSafeInteger(total) || total < 0) throw httpError(502, "Spotify did not provide a valid playlist track count");
  return total;
}

export async function fetchSpotifyPlaylist(url, fetchImpl = fetch) {
  const id = spotifyPlaylistId(url);
  const html = await fetchSpotifyHtml(`https://open.spotify.com/embed/playlist/${id}`, fetchImpl);
  const playlist = parseSpotifyEmbed(html, id);
  const page = await fetchSpotifyHtml(`https://open.spotify.com/playlist/${id}`, fetchImpl);
  if (spotifyPlaylistTotal(page, id) !== playlist.tracks.length) {
    throw httpError(422, "Spotify returned an incomplete public track list; this playlist cannot be imported safely");
  }
  return playlist;
}

function normalized(value) {
  return String(value || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function artistNames(value) {
  return String(value || "").split(/,\s*|\s+(?:feat\.?|ft\.?|and|&)\s+/i).map(normalized).filter(Boolean);
}

export function findLibraryTrack(track, songs) {
  const title = normalized(track.title);
  const artists = artistNames(track.artist);
  return songs.find((song) => title && normalized(song.title) === title &&
    artistNames(song.artist).some((artist) => artists.includes(artist))) || null;
}

export function findYoutubeMatch(track, results) {
  const title = normalized(track.title);
  const artists = artistNames(track.artist);
  if (!title || !artists.length) return null;
  const mediaTag = /\s*[\[(](?:official\s+)?(?:music\s+)?(?:video|audio|lyric(?:s)?(?:\s+video)?|visualizer)[\])]/gi;
  return results.find((result) => {
    if (result.isLive || !result.videoId || typeof result.title !== "string") return false;
    if (track.duration && result.duration && Math.abs(track.duration - result.duration) > Math.max(20, track.duration * 0.1)) return false;
    const video = normalized(result.title.replace(mediaTag, "").replace(/\s+(?:ft|feat)\.?\s+.+$/i, ""));
    const channel = normalized(String(result.channel || "").replace(/\s+-\s+topic$/i, ""));
    return [...artists, artists.join(" ")].some((artist) => video === `${artist} ${title}` || video === `${title} ${artist}` ||
      (video === title && channel === artist));
  }) || null;
}

async function saveJob(job, db = prisma) {
  job.updatedAt = new Date().toISOString();
  await db.appSetting.upsert({
    where: { key: KEY_PREFIX + job.id },
    create: { key: KEY_PREFIX + job.id, value: JSON.stringify(job) },
    update: { value: JSON.stringify(job) }
  });
}

export async function listSpotifyMoodImports() {
  const rows = await prisma.appSetting.findMany({
    where: { key: { startsWith: KEY_PREFIX } }, orderBy: { updatedAt: "desc" }, take: 20
  });
  return rows.map((row) => JSON.parse(row.value));
}

export async function recoverSpotifyMoodImports() {
  const rows = await prisma.appSetting.findMany({ where: { key: { startsWith: KEY_PREFIX } } });
  for (const row of rows) {
    const job = JSON.parse(row.value);
    if (job.status !== "running") continue;
    job.status = "interrupted";
    job.error = "Server restarted before this import finished; start the playlist import again.";
    await saveJob(job);
  }
}

export function stopSpotifyMoodImports() {
  stopping = true;
}

export async function processSpotifyMood(job, viewer, deps = {}) {
  const db = deps.db || prisma;
  const save = deps.save || ((value, target = db) => saveJob(value, target));
  const search = deps.search || searchYoutube;
  const download = deps.download || addYoutubeSong;
  const wait = deps.wait || waitForYoutubeJob;
  const shouldStop = deps.shouldStop || (() => stopping);
  const songs = await db.song.findMany({ orderBy: { createdAt: "asc" } });
  for (const track of job.tracks) {
    if (shouldStop()) return;
    try {
      if (!track.title || !track.artist || !track.uri.startsWith("spotify:track:")) {
        throw new Error("This playlist item is not an available music track");
      }
      let song = findLibraryTrack(track, songs);
      if (!song) {
        const query = `${track.artist} ${track.title}`.slice(0, 200);
        const result = findYoutubeMatch(track, await search(query));
        if (!result) throw new Error("No confident YouTube match found");
        if (result.songId) song = { id: result.songId, title: track.title, artist: track.artist };
        else {
          const downloadJob = await download({ videoId: result.videoId, title: result.title,
            channel: result.channel, viewer, importOnly: true });
          const completed = await wait(downloadJob.id);
          if (shouldStop()) return;
          if (completed.status !== "completed" || !completed.songId) {
            throw new Error(completed.error || "YouTube download did not complete");
          }
          song = { id: completed.songId, title: track.title, artist: track.artist };
        }
        songs.push(song);
      }
      if (job.tracks.some((entry) => entry !== track && entry.status === "ready" && entry.songId === song.id)) {
        track.status = "duplicate";
        track.error = "Already included in this mood";
      } else {
        track.status = "ready";
        track.songId = song.id;
      }
    } catch (error) {
      track.status = "failed";
      track.error = error.message || "Track import failed";
      runtime.logger?.error?.({ error, jobId: job.id, title: track.title }, "Spotify track import failed");
    }
    await save(job);
  }
  if (shouldStop()) return;
  const songIds = job.tracks.filter((track) => track.status === "ready").map((track) => track.songId);
  if (!songIds.length) {
    job.status = "failed";
    job.error = "No playlist tracks could be imported; see the track errors";
    await save(job);
    return;
  }
  await db.$transaction(async (tx) => {
    const mood = await tx.mood.create({
      data: { name: job.name, songs: { create: songIds.map((songId, position) => ({ songId, position })) } }
    });
    job.status = "completed";
    job.moodId = mood.id;
    await save(job, tx);
  });
  try { await runtime.realtime?.broadcastMoods(); }
  catch (error) { runtime.logger?.error?.({ error, jobId: job.id }, "Could not broadcast Spotify mood"); }
}

export async function startSpotifyMoodImport({ url, viewer }) {
  if (!viewer?.isAdmin) throw httpError(403, "Only an admin can import a Spotify playlist");
  if (activeJobs.size) throw httpError(429, "Another Spotify playlist import is already running");
  const playlist = await fetchSpotifyPlaylist(url);
  if (playlist.tracks.length > config.maxMoodSongs) throw httpError(400, "Playlist exceeds the mood song limit");
  if (activeJobs.size) throw httpError(429, "Another Spotify playlist import is already running");
  const job = { id: randomUUID(), name: playlist.name, tracks: playlist.tracks, status: "running",
    moodId: null, error: null, createdAt: new Date().toISOString() };
  activeJobs.add(job.id);
  try { await saveJob(job); } catch (error) { activeJobs.delete(job.id); throw error; }
  processSpotifyMood(job, viewer).catch(async (error) => {
    runtime.logger?.error?.({ error, jobId: job.id }, "Spotify mood import failed");
    if (stopping) return;
    job.status = "failed";
    job.moodId = null;
    job.error = error.message || "Spotify import failed";
    await saveJob(job);
  }).catch((error) => runtime.logger?.error?.({ error, jobId: job.id }, "Could not save Spotify import failure"))
    .finally(() => activeJobs.delete(job.id));
  return job;
}
