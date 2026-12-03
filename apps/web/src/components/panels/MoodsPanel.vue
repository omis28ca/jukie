<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import MoodCard from '../MoodCard.vue';
import SongCard from '../SongCard.vue';
import { useMoodsStore } from '../../stores/moods';
import { useSessionStore } from '../../stores/session';
import { useLibraryStore } from '../../stores/library';
import { useUiStore } from '../../stores/ui';
import { useYoutubeStore } from '../../stores/youtube';
import { api } from '../../lib/api';
import { isExactVideoMatch } from '../../lib/video-match';

const emit = defineEmits(['open-panel']);
const moods = useMoodsStore();
const session = useSessionStore();
const library = useLibraryStore();
const ui = useUiStore();
const youtube = useYoutubeStore();

const seedSearch = ref('');
const seedId = ref('');
const generatedName = ref('');
const durationMinutes = ref(120);
const preview = ref(null);
const generating = ref(false);
const recordingChoices = ref([]);
const recordingId = ref('');
const lookingUp = ref(false);
const lookedUp = ref(false);
const sourceTrack = ref(null);
const sourceResults = ref([]);
const sourceSearching = ref(false);
const sourceSearched = ref(false);
const reviewedImports = ref([]);
const importsAuthorized = ref(false);
const importing = ref(false);
const findingMatches = ref(false);
const matchProgress = ref('');
const matchReport = ref('');
let cancelMatchSearch = false;
let searchedTracks = new Set();
const scanStatus = ref(null);
const scanLoading = ref(false);
const importJobs = computed(() => youtube.jobs.filter((job) => job.importRequested));
const spotifyUrl = ref('');
const spotifyJobs = ref([]);
const spotifyStarting = ref(false);
let spotifyPoll;

async function refreshSpotifyImports() {
  if (!session.isAdmin) return;
  try {
    const response = await api.get('/api/moods/spotify-imports');
    const wasRunning = spotifyJobs.value.some((job) => job.status === 'running');
    spotifyJobs.value = response.jobs;
    if (wasRunning && !response.jobs.some((job) => job.status === 'running')) {
      moods.fetch();
      library.fetch();
    }
  } catch (error) {
    clearInterval(spotifyPoll);
    spotifyPoll = null;
    ui.error(error);
  }
}

function startSpotifyPolling() {
  if (spotifyPoll || !session.isAdmin) return;
  refreshSpotifyImports();
  spotifyPoll = setInterval(refreshSpotifyImports, 3000);
}

async function importSpotifyPlaylist() {
  spotifyStarting.value = true;
  try {
    const response = await api.post('/api/moods/spotify-imports', { url: spotifyUrl.value.trim() });
    spotifyJobs.value = [response.job, ...spotifyJobs.value.filter((job) => job.id !== response.job.id)];
    spotifyUrl.value = '';
    ui.info('Spotify playlist import started');
    startSpotifyPolling();
  } catch (error) {
    ui.error(error);
  } finally {
    spotifyStarting.value = false;
  }
}

watch(() => session.isAdmin, (isAdmin) => {
  if (isAdmin) startSpotifyPolling();
  else {
    clearInterval(spotifyPoll);
    spotifyPoll = null;
    spotifyJobs.value = [];
  }
});
onBeforeUnmount(() => clearInterval(spotifyPoll));
const seedOptions = computed(() => {
  const term = seedSearch.value.trim().toLowerCase();
  return library.songs.filter((song) =>
    [song.title, song.artist, song.album].filter(Boolean).join(' ').toLowerCase().includes(term)
  ).slice(0, 100);
});
watch([seedId, durationMinutes], () => { preview.value = null; });
watch(seedId, () => { recordingChoices.value = []; recordingId.value = ''; lookedUp.value = false; });
watch(recordingId, () => { preview.value = null; });

async function lookupSeed() {
  lookingUp.value = true;
  lookedUp.value = false;
  recordingChoices.value = [];
  recordingId.value = '';
  try {
    const response = await api.post('/api/moods/seed-recordings', { seedId: seedId.value });
    recordingChoices.value = response.recordings;
    lookedUp.value = true;
  } catch (error) {
    ui.error(error);
  } finally {
    lookingUp.value = false;
  }
}

async function analyzeLibrary() {
  scanLoading.value = true;
  try {
    scanStatus.value = await api.post('/api/admin/party-dj/scan');
    ui.info('Library analysis started without enabling Party DJ');
  } catch (error) {
    ui.error(error);
  } finally {
    scanLoading.value = false;
  }
}

async function refreshAnalysis() {
  scanLoading.value = true;
  try {
    scanStatus.value = await api.get('/api/admin/party-dj');
  } catch (error) {
    ui.error(error);
  } finally {
    scanLoading.value = false;
  }
}

async function generatePreview() {
  generating.value = true;
  preview.value = null;
  sourceTrack.value = null;
  searchedTracks = new Set();
  matchReport.value = '';
  try {
    preview.value = await api.post('/api/moods/generate-preview', {
      seedId: seedId.value, durationMinutes: durationMinutes.value,
      ...(recordingId.value ? { recordingId: recordingId.value } : {})
    });
  } catch (error) {
    ui.error(error);
  } finally {
    generating.value = false;
  }
}

async function findSource(track) {
  sourceTrack.value = track;
  sourceResults.value = [];
  sourceSearched.value = false;
  sourceSearching.value = true;
  try {
    const query = `${track.artist} ${track.title}`.slice(0, 200);
    const response = await api.get(`/api/external/youtube/search?q=${encodeURIComponent(query)}`);
    sourceResults.value = response.results || [];
    sourceSearched.value = true;
  } catch (error) {
    ui.error(error);
  } finally {
    sourceSearching.value = false;
  }
}

function reviewSource(result) {
  const track = sourceTrack.value;
  const otherTrack = reviewedImports.value.find((entry) => entry.result.videoId === result.videoId &&
    (entry.track.title !== track.title || entry.track.artist !== track.artist));
  if (otherTrack) {
    ui.error('This video is already selected for another recording. Review the match before replacing it.');
    return;
  }
  reviewedImports.value = [
    ...reviewedImports.value.filter((entry) => entry.track.title !== track.title || entry.track.artist !== track.artist),
    { track, result }
  ];
  importsAuthorized.value = false;
  ui.info('Added to reviewed imports');
}

function removeReviewed(index) {
  reviewedImports.value.splice(index, 1);
  importsAuthorized.value = false;
}

async function findMatchingSources() {
  if (!preview.value || findingMatches.value) return;
  const seen = new Set([...searchedTracks, ...reviewedImports.value.map((entry) => `${entry.track.artist}\0${entry.track.title}`)]);
  const tracks = [...preview.value.missingSimilar, ...preview.value.missing].filter((track) => {
    const key = `${track.artist}\0${track.title}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 15);
  findingMatches.value = true;
  cancelMatchSearch = false;
  matchReport.value = '';
  let matches = 0;
  let unmatched = 0;
  let failed = 0;
  let processed = 0;
  try {
    for (const track of tracks) {
      if (cancelMatchSearch) break;
      matchProgress.value = `Searching ${processed + 1} of ${tracks.length}: ${track.title} — ${track.artist}`;
      try {
        const query = `${track.artist} ${track.title}`.slice(0, 200);
        const response = await api.get(`/api/external/youtube/search?q=${encodeURIComponent(query)}`);
        const results = (response.results || []).filter((result) =>
          isExactVideoMatch(track, result, { allowTooLong: session.isAdmin }));
        searchedTracks.add(`${track.artist}\0${track.title}`);
        if (results.length !== 1 || reviewedImports.value.some((entry) => entry.result.videoId === results[0]?.videoId)) {
          unmatched += 1;
        } else {
          reviewedImports.value.push({ track, result: results[0] });
          importsAuthorized.value = false;
          matches += 1;
        }
      } catch (error) {
        failed += 1;
        ui.error(`${track.title}: ${error.message}`);
        processed += 1;
        if (error.status === 429) break;
        continue;
      }
      processed += 1;
    }
    matchReport.value = `${matches} possible matches added for review; ${unmatched} ambiguous or unmatched; ${failed} searches failed. ${processed} of ${tracks.length} searched.`;
  } finally {
    findingMatches.value = false;
    matchProgress.value = '';
  }
}

async function importReviewed() {
  if (!importsAuthorized.value || importing.value) return;
  importing.value = true;
  const failed = [];
  let accepted = 0;
  try {
    for (const entry of reviewedImports.value) {
      try {
        const result = entry.result;
        const response = await api.post('/api/external/youtube/import', {
          videoId: result.videoId, title: result.title, channel: result.channel, authorized: true
        });
        if (response.job) youtube.applyJob(response.job);
        else library.upsertSong(response.song);
        accepted += 1;
      } catch (error) {
        failed.push(entry);
        ui.error(`${entry.track.title}: ${error.message}`);
      }
    }
    reviewedImports.value = failed;
    if (accepted) ui.info(`${accepted} reviewed ${accepted === 1 ? 'import was' : 'imports were'} queued or already in the library; playback was not requested`);
  } finally {
    importsAuthorized.value = false;
    importing.value = false;
  }
}

async function savePreview() {
  if (!preview.value || !generatedName.value.trim()) return;
  saving.value = true;
  try {
    await moods.create(generatedName.value.trim(), preview.value.songs.map((song) => song.id));
    preview.value = null;
    generatedName.value = '';
  } catch {
    /* toast already raised */
  } finally {
    saving.value = false;
  }
}

const openId = ref('');
const editing = ref(false);
const saving = ref(false);
const draftSongs = ref([]);
const songSearch = ref('');
const opening = ref(false);
const availableSongs = computed(() => {
  const ids = new Set(draftSongs.value.map((song) => song.id));
  const term = songSearch.value.trim().toLowerCase();
  return library.songs.filter((song) => !ids.has(song.id) &&
    [song.title, song.artist, song.album].filter(Boolean).join(' ').toLowerCase().includes(term));
});

onMounted(() => {
  if (!moods.loaded) moods.fetch();
  if (session.isAdmin) youtube.fetchJobs();
  startSpotifyPolling();
});

async function open(mood) {
  editing.value = false;
  if (openId.value === mood.id) {
    openId.value = '';
    return;
  }
  openId.value = mood.id;
  opening.value = true;
  try {
    await moods.fetchOne(mood.id);
  } catch {
    openId.value = '';
  } finally {
    opening.value = false;
  }
}

function editSongs() {
  draftSongs.value = [...(moods.detail?.songs || [])];
  songSearch.value = '';
  editing.value = true;
  if (!library.loaded) library.fetch();
}

function moveSong(index, offset) {
  const songs = [...draftSongs.value];
  const [song] = songs.splice(index, 1);
  songs.splice(index + offset, 0, song);
  draftSongs.value = songs;
}

async function saveSongs() {
  saving.value = true;
  try {
    await moods.updateSongs(openId.value, moods.detail.name, draftSongs.value.map((song) => song.id));
    editing.value = false;
  } catch {
    /* toast already raised */
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div>
    <details v-if="session.isAdmin" class="section panel">
      <summary>Create a mood from a Spotify playlist</summary>
      <form class="stack" @submit.prevent="importSpotifyPlaylist">
        <p class="muted">Public playlists only. Existing library songs are reused; missing tracks are matched on YouTube and downloaded without changing playback. Spotify may not expose every track in large playlists; incomplete lists cannot be imported.</p>
        <label for="spotify-playlist-url">Spotify playlist URL</label>
        <input id="spotify-playlist-url" v-model="spotifyUrl" type="url" required placeholder="https://open.spotify.com/playlist/…" :disabled="spotifyStarting" />
        <button class="btn btn-primary" type="submit" :disabled="spotifyStarting || !spotifyUrl.trim()">{{ spotifyStarting ? 'Reading playlist…' : 'Create mood' }}</button>
      </form>
      <div v-for="job in spotifyJobs" :key="job.id" class="stack">
        <h3>{{ job.name }} — {{ job.status }}</h3>
        <p role="status">{{ job.tracks.filter((track) => track.status !== 'pending').length }} / {{ job.tracks.length }} processed<template v-if="job.error"> — {{ job.error }}</template></p>
        <p v-if="job.status === 'completed'" class="muted">Mood created with {{ job.tracks.filter((track) => track.status === 'ready').length }} songs. Unmatched, failed, and duplicate tracks are listed below.</p>
        <details>
          <summary>Track details</summary>
          <ul class="available-songs">
            <li v-for="(track, index) in job.tracks" :key="index">{{ track.title || 'Unknown track' }} — {{ track.artist || 'Unknown artist' }}: {{ track.status }}<template v-if="track.error"> — {{ track.error }}</template></li>
          </ul>
        </details>
      </div>
    </details>
    <details v-if="session.isAdmin" class="section panel" @toggle="!library.loaded && library.fetch()">
      <summary>Generate a mood from a song</summary>
      <form class="stack" @submit.prevent="generatePreview">
        <p class="muted">Uses analyzed library songs with similar tempo and estimated danceability, with a small boost for ListenBrainz weekly chart tracks.</p>
        <div class="row">
          <button class="btn" type="button" :disabled="scanLoading" @click="analyzeLibrary">Analyze library</button>
          <button class="btn" type="button" :disabled="scanLoading" @click="refreshAnalysis">Refresh analysis status</button>
        </div>
        <p v-if="scanStatus" class="muted">{{ scanStatus.analyzed }} of {{ scanStatus.total }} analyzed; {{ scanStatus.failed }} failed. {{ scanStatus.scanning ? 'Analysis running.' : 'Analysis idle.' }}<template v-if="scanStatus.lastError"> {{ scanStatus.lastError }}</template></p>
        <label for="seed-search">Search for a seed song</label>
        <input id="seed-search" v-model="seedSearch" type="search" placeholder="Search title or artist" />
        <label for="seed-song">Seed song (first 100 matches)</label>
        <select id="seed-song" v-model="seedId" required :disabled="generating || lookingUp || findingMatches">
          <option value="">Choose a song</option>
          <option v-for="song in seedOptions" :key="song.id" :value="song.id">{{ song.title }} — {{ song.artist || 'Unknown artist' }}</option>
        </select>
        <button class="btn" type="button" :disabled="!seedId || lookingUp || generating || findingMatches" @click="lookupSeed">{{ lookingUp ? 'Searching MusicBrainz…' : 'Find seed recording for suggestions' }}</button>
        <template v-if="recordingChoices.length">
          <label for="seed-recording">Confirm the matching recording and version (optional)</label>
          <select id="seed-recording" v-model="recordingId" :disabled="generating || findingMatches">
            <option value="">Do not use similar-recording suggestions</option>
            <option v-for="record in recordingChoices" :key="record.id" :value="record.id">{{ record.title }} — {{ record.artist }}{{ record.release ? ` (${record.release})` : '' }}</option>
          </select>
        </template>
        <p v-else-if="lookedUp" class="muted">No recording matches found; you can still generate from the library.</p>
        <label for="mood-duration">Maximum duration in minutes (1–240)</label>
        <input id="mood-duration" v-model.number="durationMinutes" type="number" min="1" max="240" required :disabled="generating || findingMatches" />
        <button class="btn btn-primary" type="submit" :disabled="generating || findingMatches || !seedId">{{ generating ? 'Generating…' : 'Preview mood' }}</button>
      </form>
      <div v-if="preview" class="stack">
        <p>{{ Math.floor(preview.durationSeconds / 60) }} of {{ Math.floor(preview.targetSeconds / 60) }} minutes, {{ preview.songs.length }} songs. {{ preview.unanalyzed }} library songs lack usable analysis; {{ preview.missingDuration }} lack a usable duration.</p>
        <p v-if="preview.durationSeconds < preview.targetSeconds" class="muted">The selected compatible songs do not fill the target; this is the actual duration.</p>
        <ol class="available-songs">
          <li v-for="song in preview.songs" :key="song.id">{{ song.title }} — {{ song.artist || 'Unknown artist' }}</li>
        </ol>
        <label for="generated-name">Mood name</label>
        <input id="generated-name" v-model="generatedName" maxlength="80" placeholder="Name this mood" />
        <button class="btn btn-primary" type="button" :disabled="saving || findingMatches || !generatedName.trim()" @click="savePreview">Save mood without changing playback</button>
        <button class="btn" type="button" :disabled="findingMatches || importing || sourceSearching" @click="findMatchingSources">
          Find possible matches for up to 15 missing tracks
        </button>
        <button v-if="findingMatches" class="btn btn-sm" type="button" @click="cancelMatchSearch = true">Stop searching</button>
        <p v-if="matchProgress || matchReport" class="muted" role="status">{{ matchProgress || matchReport }}</p>
        <details v-if="recordingId">
          <summary>{{ preview.missingSimilar.length }} related recordings not found by title and artist</summary>
          <p class="muted">ListenBrainz listening-session associations are not proof of tempo, energy, or version compatibility. Review and analyze before use.</p>
          <p v-if="!preview.missingSimilar.length" class="muted">No missing related recordings were returned; all may be in the library or no associations were available.</p>
          <ul class="available-songs">
            <li v-for="track in preview.missingSimilar" :key="track.recordingId" class="row">
              <span class="editor-title">{{ track.title }} — {{ track.artist }}<template v-if="track.release"> ({{ track.release }})</template></span>
              <button class="btn btn-sm" type="button" :disabled="sourceSearching || importing || findingMatches" @click="findSource(track)">Find on YouTube</button>
            </li>
          </ul>
        </details>
        <details>
          <summary>{{ preview.missing.length }} weekly chart tracks not found by title and artist</summary>
          <p class="muted">These are chart entries, not seed recommendations. Matches are approximate; verify versions and rights before sourcing. No tracks are downloaded automatically.</p>
          <ul class="available-songs">
            <li v-for="(track, index) in preview.missing" :key="index" class="row">
              <span class="editor-title">{{ track.title }} — {{ track.artist }}</span>
              <button class="btn btn-sm" type="button" :disabled="sourceSearching || importing || findingMatches" @click="findSource(track)">Find on YouTube</button>
            </li>
          </ul>
        </details>
          <div v-if="sourceTrack" class="stack">
            <h3>Review sources for {{ sourceTrack.title }} — {{ sourceTrack.artist }}</h3>
            <p class="muted">Confirm the recording and version yourself. YouTube results are not verified matches. Imports do not enter the playback queue.</p>
            <p v-if="sourceSearching">Searching…</p>
            <p v-else-if="sourceSearched && !sourceResults.length">No YouTube results found.</p>
            <template v-if="sourceResults.length">
              <ul class="available-songs stack">
                <li v-for="result in sourceResults" :key="result.videoId" class="row">
                  <span class="editor-title">
                    <a :href="result.url" target="_blank" rel="noopener noreferrer">{{ result.title }}</a>
                    — {{ result.channel || 'Unknown channel' }}<template v-if="result.duration"> ({{ Math.floor(result.duration / 60) }}:{{ String(result.duration % 60).padStart(2, '0') }})</template>
                    <template v-if="result.songId"> — already in library</template>
                    <template v-if="result.isLive"> — not eligible</template>
                  </span>
                  <button class="btn btn-sm" type="button" :disabled="importing || findingMatches || result.isLive" @click="reviewSource(result)">Select this match</button>
                </li>
              </ul>
            </template>
          </div>
        <p class="muted">Popularity data: <a href="https://listenbrainz.org/" target="_blank" rel="noopener noreferrer">ListenBrainz</a> weekly sitewide chart<template v-if="preview.chartUpdatedAt">, updated {{ new Date(preview.chartUpdatedAt * 1000).toLocaleString() }}</template>.</p>
      </div>
      <div v-if="reviewedImports.length" class="stack">
        <h3>Matches to review ({{ reviewedImports.length }})</h3>
        <p class="muted">Confirm each selected video is the intended recording and version. Selection does not guarantee tempo or energy compatibility.</p>
        <ul class="available-songs stack">
          <li v-for="(entry, index) in reviewedImports" :key="entry.result.videoId" class="row">
            <span class="editor-title">{{ entry.track.title }} — {{ entry.track.artist }}: <a :href="entry.result.url" target="_blank" rel="noopener noreferrer">{{ entry.result.title }}</a> — {{ entry.result.channel || 'Unknown channel' }}</span>
            <button class="btn btn-sm" type="button" :disabled="importing || findingMatches" @click="removeReviewed(index)">Remove</button>
          </li>
        </ul>
        <label><input v-model="importsAuthorized" type="checkbox" :disabled="importing || findingMatches" /> I have permission to download and store all selected recordings for this use.</label>
        <button class="btn btn-primary" type="button" :disabled="!importsAuthorized || importing || findingMatches" @click="importReviewed">{{ importing ? 'Queueing imports…' : 'Queue reviewed imports' }}</button>
      </div>
      <details v-if="importJobs.length">
        <summary>Reviewed imports ({{ importJobs.length }})</summary>
        <p class="muted">After imports complete, run library analysis and preview again to check compatibility. Jobs are retained only until the server restarts.</p>
        <ul class="available-songs">
          <li v-for="job in importJobs" :key="job.id">{{ job.title || job.videoId }}: {{ job.status }} — {{ job.error || job.message }}</li>
        </ul>
      </details>
    </details>
    <section class="section">
      <div class="section-head">
        <h2>Moods</h2>
        <span class="sub">{{ moods.moods.length }} playlists</span>
      </div>

      <div v-if="moods.loading && !moods.loaded" class="empty">Loading moods…</div>
      <div v-else-if="!moods.moods.length" class="empty">
        No moods yet.
        <template v-if="session.isAdmin">
          Create one in <button class="btn btn-sm" type="button" @click="emit('open-panel', 'admin')">Admin</button>.
        </template>
        <template v-else>An admin can create them from the Admin drawer.</template>
      </div>
      <div v-else class="card-grid">
        <div v-for="mood in moods.moods" :key="mood.id" class="mood-wrap">
          <MoodCard :mood="mood" />
          <button
            class="btn btn-sm details-btn"
            type="button"
            :disabled="saving || opening"
            :aria-expanded="openId === mood.id"
            :aria-label="`Show the songs in ${mood.name}`"
            @click="open(mood)"
          >
            {{ openId === mood.id ? 'Hide songs' : 'Show songs' }}
          </button>
        </div>
      </div>
    </section>

    <section v-if="openId" class="section">
      <div class="section-head">
        <h2>{{ moods.detail?.name || 'Mood' }}</h2>
        <span class="sub">{{ moods.detail?.songs?.length || 0 }} songs</span>
        <button v-if="session.isAdmin && !editing && !moods.detailLoading" class="btn btn-sm" type="button" @click="editSongs">
          Edit songs
        </button>
      </div>
      <fieldset v-if="editing && session.isAdmin" class="song-editor stack panel" :disabled="saving">
        <legend>Edit mood songs</legend>
        <ol class="stack">
          <li v-for="(song, index) in draftSongs" :key="song.id" class="row">
            <span class="editor-title">{{ index + 1 }}. {{ song.title }} — {{ song.artist || 'Unknown artist' }}</span>
            <button class="btn btn-sm" type="button" :disabled="index === 0" :aria-label="`Move ${song.title} up`" @click="moveSong(index, -1)">Up</button>
            <button class="btn btn-sm" type="button" :disabled="index === draftSongs.length - 1" :aria-label="`Move ${song.title} down`" @click="moveSong(index, 1)">Down</button>
            <button class="btn btn-sm btn-danger" type="button" :aria-label="`Remove ${song.title} from mood`" @click="draftSongs.splice(index, 1)">Remove</button>
          </li>
        </ol>
        <p v-if="!draftSongs.length" class="muted">No songs selected. Saving will empty this mood.</p>
        <label for="mood-song-search">Add songs from the library</label>
        <input id="mood-song-search" v-model="songSearch" type="search" placeholder="Search library…" />
        <p v-if="library.loading" class="muted">Loading library…</p>
        <ul class="available-songs stack">
          <li v-for="song in availableSongs" :key="song.id" class="row">
            <span class="editor-title">{{ song.title }} — {{ song.artist || 'Unknown artist' }}</span>
            <button class="btn btn-sm" type="button" :aria-label="`Add ${song.title} to mood`" @click="draftSongs.push(song)">Add</button>
          </li>
        </ul>
        <div class="row">
          <button class="btn btn-primary" type="button" @click="saveSongs">{{ saving ? 'Saving…' : 'Save songs' }}</button>
          <button class="btn" type="button" @click="editing = false">Cancel</button>
        </div>
      </fieldset>
      <div v-else-if="moods.detailLoading" class="empty">Loading songs…</div>
      <div v-else-if="!moods.detail?.songs?.length" class="empty">This mood has no songs yet.</div>
      <div v-else class="card-grid">
        <SongCard v-for="song in moods.detail.songs" :key="song.id" :song="song" />
      </div>
    </section>
  </div>
</template>

<style scoped>
.song-editor {
  min-width: 0;
}

.editor-title {
  flex: 1;
  min-width: 120px;
  overflow-wrap: anywhere;
}

.available-songs {
  max-height: 300px;
  overflow-y: auto;
}

.mood-wrap {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
}

.details-btn {
  width: 100%;
}
</style>
