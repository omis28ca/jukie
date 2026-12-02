<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue';
import ArtThumb from '../ArtThumb.vue';
import { api } from '../../lib/api';
import { useSessionStore } from '../../stores/session';
import { usePlayerStore } from '../../stores/player';
import { useQueueStore } from '../../stores/queue';
import { useLibraryStore } from '../../stores/library';
import { useMoodsStore } from '../../stores/moods';
import { useUiStore } from '../../stores/ui';
import { formatTime } from '../../lib/format';
import WifiPanel from '../WifiPanel.vue';

const session = useSessionStore();
const player = usePlayerStore();
const queue = useQueueStore();
const library = useLibraryStore();
const moods = useMoodsStore();
const ui = useUiStore();

const pin = ref('');
const pinError = ref('');
const partyDj = ref(null);
const partyDjBusy = ref(false);
const partyDjSongId = ref('');
const partyDjAnalysis = ref(null);
const partyDjCorrection = ref({ bpm: '', danceability: '', key: '', scale: '' });
const partyDjCorrectionBusy = ref(false);
let partyDjTimer = null;
const djVoiceConfigured = ref(false);
const shoutoutHistory = ref([]);
const savedShoutouts = ref([]);
const stationSchedule = ref({ enabled: false, intervalMinutes: 15 });
const shoutout = ref('');
const shoutoutBusy = ref(false);
const requesterQueueLimit = ref(5);
const queueLimitLoading = ref(false);
const songRepeatMinutes = ref(60);
const songRepeatLoading = ref(false);

const newMoodName = ref('');
const renamingId = ref('');
const renameValue = ref('');
const moodBusy = ref('');

const historyMoodName = ref('');
const historySelection = ref(new Set());

const historyEntries = computed(() => queue.history);
const selectedHistoryCount = computed(() => historySelection.value.size);

const outputs = ref([]);
const selectedOutput = ref('');
const outputMessage = ref('');
const outputApplied = ref(false);
const outputLoading = ref(false);

const songFilter = ref('');

const storage = ref(null);
const storageRootInput = ref('');
const storageMove = ref(true);
const storageLoading = ref(false);
const storageReport = ref(null);
const reportLoading = ref(false);
const pruning = ref(false);
const orphanCount = computed(() =>
  (storageReport.value?.uploads?.orphanCount || 0) + (storageReport.value?.artwork?.orphanCount || 0)
);

const isAdmin = computed(() => session.isAdmin);

const storageVolumes = computed(() => storage.value?.volumes ?? []);
const storageChanged = computed(
  () => Boolean(storageRootInput.value.trim()) && storageRootInput.value.trim() !== storage.value?.root
);

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

const filteredSongs = computed(() => {
  const term = songFilter.value.trim().toLowerCase();
  if (!term) return library.songs;
  return library.songs.filter((song) =>
    [song.title, song.artist, song.album, song.genre, song.uploadedBy]
      .filter(Boolean)
      .some((field) => String(field).toLowerCase().includes(term))
  );
});

onMounted(async () => {
  if (!library.loaded) library.fetch();
  if (!moods.loaded) moods.fetch();
  if (session.pin && !session.isAdmin) await session.restoreAdmin();
  if (session.isAdmin) {
    await loadOutputs();
    await loadHistory();
    await loadStorage();
    await loadPartyDj();
    await loadDjVoice();
    await loadQueueLimit();
    await loadSongRepeat();
  }
  partyDjTimer = setInterval(() => {
    if (session.isAdmin) loadPartyDj();
  }, 5000);
});

onUnmounted(() => clearInterval(partyDjTimer));

async function loadPartyDj() {
  try {
    partyDj.value = await api.get('/api/admin/party-dj');
  } catch (error) {
    ui.error(error);
  }
}

async function loadDjVoice() {
  try {
    const result = await api.get('/api/admin/dj-voice');
    djVoiceConfigured.value = result.configured;
    shoutoutHistory.value = result.history;
    savedShoutouts.value = result.clips;
    stationSchedule.value = result.schedule;
  } catch (error) {
    ui.error(error);
  }
}

async function queueShoutout(text) {
  if (shoutoutBusy.value || player.announcement || !djVoiceConfigured.value) return false;
  shoutoutBusy.value = true;
  try {
    const result = await api.post('/api/admin/dj-voice', { text });
    ui.success('Shout-out queued after the current song');
    if (result.history) shoutoutHistory.value = result.history;
    else ui.error('Shout-out was queued, but its history could not be saved.');
    await loadDjVoice();
    return true;
  } catch (error) {
    ui.error(error);
    return false;
  } finally {
    shoutoutBusy.value = false;
  }
}

async function requeueSaved(clip) {
  if (shoutoutBusy.value || player.announcement) return;
  shoutoutBusy.value = true;
  try {
    const result = await api.post(`/api/admin/dj-voice/clips/${encodeURIComponent(clip.id)}/queue`);
    if (result.history) shoutoutHistory.value = result.history;
    else ui.error('Shout-out was queued, but its history could not be saved.');
    ui.success('Saved shout-out queued after the current song');
  } catch (error) {
    ui.error(error);
  } finally {
    shoutoutBusy.value = false;
  }
}

async function toggleStationClip(clip) {
  shoutoutBusy.value = true;
  try {
    const result = await api.post(`/api/admin/dj-voice/clips/${encodeURIComponent(clip.id)}/station`, { enabled: !clip.stationId });
    savedShoutouts.value = result.clips;
  } catch (error) { ui.error(error); }
  finally { shoutoutBusy.value = false; }
}

async function saveStationSchedule() {
  shoutoutBusy.value = true;
  try {
    stationSchedule.value = await api.post('/api/admin/dj-voice/schedule', {
      enabled: stationSchedule.value.enabled, intervalMinutes: Number(stationSchedule.value.intervalMinutes)
    });
    ui.success('Station ID schedule saved');
  } catch (error) { ui.error(error); }
  finally { shoutoutBusy.value = false; }
}

async function sendShoutout() {
  if (await queueShoutout(shoutout.value)) shoutout.value = '';
}

function requeueHistory(entry) {
  const clip = savedShoutouts.value.find((item) => item.id === entry.clipId);
  if (clip) return requeueSaved(clip);
  if (window.confirm('This older shout-out has no saved audio. Generate it again using ElevenLabs credits?')) {
    return queueShoutout(entry.text);
  }
}

async function togglePartyDj() {
  partyDjBusy.value = true;
  try {
    partyDj.value = await api.post('/api/admin/party-dj', { enabled: !partyDj.value?.enabled });
  } catch (error) {
    ui.error(error);
  } finally {
    partyDjBusy.value = false;
  }
}

async function retryPartyDj() {
  partyDjBusy.value = true;
  try {
    partyDj.value = await api.post('/api/admin/party-dj/retry');
  } catch (error) {
    ui.error(error);
  } finally {
    partyDjBusy.value = false;
  }
}

async function loadPartyDjAnalysis() {
  const songId = partyDjSongId.value;
  partyDjAnalysis.value = null;
  partyDjCorrection.value = { bpm: '', danceability: '', key: '', scale: '' };
  if (!songId) return;
  partyDjCorrectionBusy.value = true;
  try {
    const result = await api.get(`/api/admin/party-dj/analysis/${encodeURIComponent(songId)}`);
    if (partyDjSongId.value !== songId) return;
    partyDjAnalysis.value = result;
    partyDjCorrection.value = {
      bpm: result.override?.bpm ?? '',
      danceability: result.override?.danceability ?? '',
      key: result.override?.key ?? '',
      scale: result.override?.scale ?? ''
    };
  } catch (error) {
    ui.error(error);
  } finally {
    partyDjCorrectionBusy.value = false;
  }
}

async function savePartyDjCorrection(reset = false) {
  if (!partyDjSongId.value) return;
  const correction = partyDjCorrection.value;
  const payload = reset ? {} : {
    bpm: correction.bpm === '' ? null : Number(correction.bpm),
    danceability: correction.danceability === '' ? null : Number(correction.danceability),
    key: correction.key || null,
    scale: correction.scale || null
  };
  partyDjCorrectionBusy.value = true;
  try {
    partyDjAnalysis.value = await api.post(
      `/api/admin/party-dj/analysis/${encodeURIComponent(partyDjSongId.value)}`, payload
    );
    if (reset) partyDjCorrection.value = { bpm: '', danceability: '', key: '', scale: '' };
    ui.success(reset ? 'Analysis corrections cleared' : 'Analysis corrections saved');
  } catch (error) {
    ui.error(error);
  } finally {
    partyDjCorrectionBusy.value = false;
  }
}

async function loadStorage() {
  storageLoading.value = true;
  try {
    storage.value = await api.get('/api/admin/storage/location');
    storageRootInput.value = storage.value?.root || '';
    await loadStorageReport();
  } catch (error) {
    ui.error(error);
  } finally {
    storageLoading.value = false;
  }
}

async function loadStorageReport() {
  reportLoading.value = true;
  try {
    storageReport.value = await api.get('/api/admin/storage');
  } catch (error) {
    ui.error(error);
  } finally {
    reportLoading.value = false;
  }
}

async function pruneStorage() {
  if (!window.confirm('Delete unreferenced upload and artwork files? This cannot be undone.')) return;
  pruning.value = true;
  try {
    const result = await api.post('/api/admin/storage/prune');
    ui.success(`Removed ${result.removedCount} unreferenced files`);
    await loadStorageReport();
  } catch (error) {
    ui.error(error);
  } finally {
    pruning.value = false;
  }
}

/** Repoints the library at another drive; `move` also relocates the files already stored. */
async function saveStorageRoot({ useDefault = false } = {}) {
  const root = storageRootInput.value.trim();
  if (!useDefault && !root) {
    ui.error('Enter the folder that should hold the music');
    return;
  }
  if (
    storageMove.value &&
    !window.confirm('Move the existing music, artwork and pending imports to the new location?')
  ) {
    return;
  }

  storageLoading.value = true;
  try {
    const payload = await api.post('/api/admin/storage/location', {
      root: useDefault ? undefined : root,
      useDefault,
      move: storageMove.value
    });
    storage.value = payload;
    storageRootInput.value = payload?.root || root;
    ui.success(
      payload?.movedCount
        ? `Music storage moved to ${payload.root} (${payload.movedCount} items)`
        : `Music storage set to ${payload?.root || root}`
    );
    await library.fetch();
    await loadStorageReport();
  } catch (error) {
    ui.error(error);
  } finally {
    storageLoading.value = false;
  }
}

function resetHistorySelection() {
  historySelection.value = new Set(queue.history.map((entry) => entry.song?.id).filter(Boolean));
}

async function loadHistory() {
  try {
    await queue.fetchHistory(50);
    resetHistorySelection();
  } catch {
    /* toast already raised */
  }
}

function toggleHistory(songId) {
  if (!songId) return;
  const next = new Set(historySelection.value);
  if (next.has(songId)) next.delete(songId);
  else next.add(songId);
  historySelection.value = next;
}

/** Saves the checked tracks in the order the room heard them (oldest first). */
async function saveHistoryMood() {
  const name = historyMoodName.value.trim();
  if (!name) {
    ui.error('Give the mood a name first');
    return;
  }

  const songIds = [
    ...new Set(
      [...queue.history]
        .reverse()
        .map((entry) => entry.song?.id)
        .filter((songId) => songId && historySelection.value.has(songId))
    )
  ];

  if (!songIds.length) {
    ui.error('Pick at least one played track');
    return;
  }

  moodBusy.value = 'history';
  try {
    await moods.createFromHistory(name, { songIds });
    historyMoodName.value = '';
  } catch {
    /* toast already raised */
  } finally {
    moodBusy.value = '';
  }
}

async function submitPin() {
  pinError.value = '';
  const value = pin.value.trim();
  if (!/^\d{4}$/.test(value)) {
    pinError.value = 'Enter the 4-digit admin PIN.';
    return;
  }
  try {
    await session.validatePin(value);
    ui.success('Admin unlocked');
    pin.value = '';
    await loadOutputs();
    await loadHistory();
    await loadStorage();
    await loadPartyDj();
    await loadDjVoice();
    await loadQueueLimit();
    await loadSongRepeat();
  } catch (error) {
    pinError.value = error?.message || 'That PIN was rejected.';
  }
}

function lock() {
  session.signOutAdmin();
  outputs.value = [];
  shoutoutHistory.value = [];
  savedShoutouts.value = [];
  ui.info('Admin locked');
}

async function loadOutputs() {
  outputLoading.value = true;
  try {
    const payload = await api.get('/api/admin/settings/audio-output');
    outputs.value = Array.isArray(payload?.devices) ? payload.devices : [];
    selectedOutput.value = payload?.deviceId ?? '';
    outputApplied.value = Boolean(payload?.applied);
    outputMessage.value = payload?.message || '';
  } catch (error) {
    ui.error(error);
  } finally {
    outputLoading.value = false;
  }
}

async function loadQueueLimit() {
  queueLimitLoading.value = true;
  try {
    const result = await api.get('/api/admin/settings/queue-limit');
    requesterQueueLimit.value = result.limit;
  } catch (error) { ui.error(error); }
  finally { queueLimitLoading.value = false; }
}

async function saveQueueLimit() {
  queueLimitLoading.value = true;
  try {
    const result = await api.post('/api/admin/settings/queue-limit', { limit: Number(requesterQueueLimit.value) });
    requesterQueueLimit.value = result.limit;
    ui.success('Requester queue limit updated');
  } catch (error) { ui.error(error); await loadQueueLimit(); }
  finally { queueLimitLoading.value = false; }
}

async function loadSongRepeat() {
  songRepeatLoading.value = true;
  try {
    songRepeatMinutes.value = (await api.get('/api/admin/settings/song-repeat')).minutes;
  } catch (error) { ui.error(error); }
  finally { songRepeatLoading.value = false; }
}

async function saveSongRepeat() {
  songRepeatLoading.value = true;
  try {
    songRepeatMinutes.value = (await api.post('/api/admin/settings/song-repeat', { minutes: Number(songRepeatMinutes.value) })).minutes;
    ui.success('Song repeat interval updated');
  } catch (error) { ui.error(error); await loadSongRepeat(); }
  finally { songRepeatLoading.value = false; }
}

async function saveOutput() {
  outputLoading.value = true;
  try {
    const payload = await api.post('/api/admin/settings/audio-output', {
      deviceId: selectedOutput.value
    });
    outputs.value = Array.isArray(payload?.devices) ? payload.devices : outputs.value;
    selectedOutput.value = payload?.deviceId ?? selectedOutput.value;
    outputApplied.value = Boolean(payload?.applied);
    outputMessage.value = payload?.message || '';
    ui.success(payload?.message || 'Audio output updated');
  } catch (error) {
    ui.error(error);
  } finally {
    outputLoading.value = false;
  }
}

function onVolume(event) {
  player.setVolume(Number(event.target.value)).catch(() => {});
}

async function clearQueue() {
  if (!window.confirm('Clear every queued song?')) return;
  await queue.clear().catch(() => {});
}

async function createMood() {
  const name = newMoodName.value.trim();
  if (!name) {
    ui.error('Give the mood a name first');
    return;
  }
  moodBusy.value = 'create';
  try {
    await moods.create(name);
    newMoodName.value = '';
  } catch {
    /* toast already raised */
  } finally {
    moodBusy.value = '';
  }
}

function startRename(mood) {
  renamingId.value = mood.id;
  renameValue.value = mood.name;
}

async function commitRename(mood) {
  const name = renameValue.value.trim();
  if (!name || name === mood.name) {
    renamingId.value = '';
    return;
  }
  moodBusy.value = mood.id;
  try {
    await moods.rename(mood.id, name);
    renamingId.value = '';
  } catch {
    /* toast already raised */
  } finally {
    moodBusy.value = '';
  }
}

async function deleteMood(mood) {
  if (!window.confirm(`Delete the mood “${mood.name}”?`)) return;
  moodBusy.value = mood.id;
  try {
    await moods.remove(mood.id);
  } catch {
    /* toast already raised */
  } finally {
    moodBusy.value = '';
  }
}

async function selectMood(mood) {
  moodBusy.value = mood.id;
  try {
    await moods.select(mood.id);
  } catch {
    /* toast already raised */
  } finally {
    moodBusy.value = '';
  }
}

async function deleteSong(song) {
  if (!window.confirm(`Delete “${song.title}” and its stored files?`)) return;
  await library.deleteSong(song.id).catch(() => {});
}
</script>

<template>
  <div class="admin">
    <!-- PIN gate -->
    <section class="section">
      <div class="panel pin-panel">
        <div class="pin-head">
          <h2>Admin access</h2>
          <span class="badge" :class="{ 'badge-accent': isAdmin }">
            {{ isAdmin ? 'Unlocked' : 'Locked' }}
          </span>
        </div>

        <form v-if="!isAdmin" class="pin-form" @submit.prevent="submitPin">
          <div class="pin-field">
            <label for="admin-pin">4-digit PIN</label>
            <input
              id="admin-pin"
              v-model="pin"
              type="password"
              inputmode="numeric"
              autocomplete="off"
              maxlength="4"
              placeholder="••••"
              :aria-invalid="Boolean(pinError)"
              aria-describedby="pin-error"
              @input="pinError = ''"
            />
          </div>
          <button class="btn btn-primary" type="submit" :disabled="session.validating">
            {{ session.validating ? 'Checking…' : 'Unlock' }}
          </button>
        </form>
        <p v-if="pinError" id="pin-error" class="pin-error">{{ pinError }}</p>
        <p v-if="!isAdmin" class="muted small">
          Admin controls stay disabled until the PIN is verified by the server.
        </p>

        <div v-else class="row">
          <p class="muted small min">The PIN is stored on this device and sent with every request.</p>
          <button class="btn btn-sm" type="button" @click="lock">Lock admin</button>
        </div>
      </div>
    </section>

    <fieldset class="admin-body" :disabled="!isAdmin">
      <section class="section">
        <div class="section-head"><h2>DJ voice shout-out</h2></div>
        <form class="panel stack" @submit.prevent="sendShoutout">
          <p class="muted small">Admin-written text is sent to ElevenLabs for speech generation and plays after the current song. One shout-out can be queued at a time.</p>
          <p v-if="!djVoiceConfigured" class="muted small">Configure the ElevenLabs API key and voice ID on the server to enable shout-outs.</p>
          <p v-if="player.announcement" class="muted small">Shout-out {{ player.announcement }}.</p>
          <label for="dj-shoutout">Message (up to 250 characters)</label>
          <textarea id="dj-shoutout" v-model="shoutout" maxlength="250" rows="3" required :disabled="!djVoiceConfigured || shoutoutBusy"></textarea>
          <button class="btn btn-primary" type="submit" :disabled="!djVoiceConfigured || shoutoutBusy || Boolean(player.announcement) || !shoutout.trim()">
            {{ shoutoutBusy ? 'Generating…' : 'Queue shout-out' }}
          </button>
          <div v-if="isAdmin" class="shoutout-history">
            <h3>Last 10 queued shout-outs</h3>
            <p v-if="shoutoutHistory.length" class="muted small">Older shout-outs without saved audio must be generated again and use ElevenLabs credits.</p>
            <ol v-if="shoutoutHistory.length" class="shoutout-list">
              <li v-for="(entry, index) in shoutoutHistory" :key="`${entry.queuedAt}-${index}`">
                <button class="shoutout-requeue" type="button" :disabled="shoutoutBusy || Boolean(player.announcement) || (!entry.clipId && !djVoiceConfigured)"
                  :aria-label="`Queue shout-out again: ${entry.text}`" @click="requeueHistory(entry)">{{ entry.text }}</button>
                <time class="muted small" :datetime="entry.queuedAt">{{ new Date(entry.queuedAt).toLocaleString() }}</time>
              </li>
            </ol>
            <p v-else class="muted small">No shout-outs queued yet.</p>
          </div>
          <div v-if="isAdmin" class="shoutout-history">
            <h3>Saved clips and station IDs</h3>
            <p class="muted small">Saved clips replay without ElevenLabs credits. Enable clips as station IDs, then enable the schedule. IDs play between songs, never over music.</p>
            <ul v-if="savedShoutouts.length" class="shoutout-list">
              <li v-for="clip in savedShoutouts" :key="clip.id">
                <button class="shoutout-requeue" type="button" :disabled="shoutoutBusy || Boolean(player.announcement)" @click="requeueSaved(clip)">{{ clip.text }}</button>
                <label><input type="checkbox" :checked="clip.stationId" :disabled="shoutoutBusy" @change="toggleStationClip(clip)" /> Station ID</label>
              </li>
            </ul>
            <p v-else class="muted small">New shout-outs are saved here after generation.</p>
            <label><input v-model="stationSchedule.enabled" type="checkbox" :disabled="shoutoutBusy" /> Enable scheduled station IDs</label>
            <label for="station-interval">Interval in minutes</label>
            <input id="station-interval" v-model.number="stationSchedule.intervalMinutes" type="number" min="1" max="1440" :disabled="shoutoutBusy" />
            <button type="button" class="btn btn-sm" :disabled="shoutoutBusy" @click="saveStationSchedule">Save station schedule</button>
          </div>
        </form>
      </section>
      <section class="section">
        <div class="section-head"><h2>Party DJ</h2></div>
        <div class="panel stack">
          <p>Automatically pick analyzed library songs when guest requests run out.</p>
          <p v-if="partyDj" class="muted small">
            {{ partyDj.analyzed }} of {{ partyDj.total }} analyzed · {{ partyDj.failed }} failed
            <template v-if="partyDj.scanning"> · scanning</template>
          </p>
          <p v-if="partyDj?.lastError" class="pin-error">{{ partyDj.lastError }}</p>
          <p class="muted small">
            When possible, Party DJ overlaps songs and aligns their beats with a small tempo adjustment.
            Uncertain or incompatible beats use a regular crossfade.
          </p>
          <div class="row">
            <button class="btn btn-primary" type="button" :disabled="partyDjBusy || !partyDj" @click="togglePartyDj">
              {{ partyDj?.enabled ? 'Turn Party DJ off' : 'Turn Party DJ on' }}
            </button>
            <button class="btn" type="button" @click="loadPartyDj">Refresh</button>
            <button v-if="partyDj?.failed" class="btn" type="button" :disabled="partyDjBusy" @click="retryPartyDj">
              Retry failed tracks
            </button>
          </div>
          <div>
            <label for="party-dj-song">Review or correct a track</label>
            <select id="party-dj-song" v-model="partyDjSongId" :disabled="partyDjCorrectionBusy" @change="loadPartyDjAnalysis">
              <option value="">Choose a track…</option>
              <option v-for="song in library.songs" :key="song.id" :value="song.id">
                {{ song.title }} — {{ song.artist || 'Unknown artist' }}
              </option>
            </select>
          </div>
          <template v-if="partyDjAnalysis?.analysis">
            <p class="muted small">
              Detected: {{ partyDjAnalysis.analysis.bpm?.toFixed(1) }} BPM ·
              danceability {{ partyDjAnalysis.analysis.danceability?.toFixed(2) }} ·
              {{ partyDjAnalysis.analysis.key }} {{ partyDjAnalysis.analysis.scale }}
            </p>
            <div class="row">
              <div class="min grow">
                <label for="party-dj-bpm">BPM override</label>
                <input id="party-dj-bpm" v-model="partyDjCorrection.bpm" type="number" min="40" max="250" step="0.1" placeholder="Detected BPM" />
              </div>
              <div class="min grow">
                <label for="party-dj-danceability">Danceability override</label>
                <input id="party-dj-danceability" v-model="partyDjCorrection.danceability" type="number" min="0" max="3" step="0.1" placeholder="Detected value" />
              </div>
            </div>
            <div class="row">
              <div class="min grow">
                <label for="party-dj-key">Key override</label>
                <select id="party-dj-key" v-model="partyDjCorrection.key">
                  <option value="">Detected key</option>
                  <option v-for="key in ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']" :key="key" :value="key">{{ key }}</option>
                </select>
              </div>
              <div class="min grow">
                <label for="party-dj-scale">Scale override</label>
                <select id="party-dj-scale" v-model="partyDjCorrection.scale">
                  <option value="">Detected scale</option>
                  <option value="major">Major</option>
                  <option value="minor">Minor</option>
                </select>
              </div>
            </div>
            <p class="muted small">Leave fields blank to use detected values. A manual BPM uses a regular crossfade because the detected beat grid may not match it.</p>
            <div class="row">
              <button class="btn" type="button" :disabled="partyDjCorrectionBusy" @click="savePartyDjCorrection()">Save corrections</button>
              <button class="btn" type="button" :disabled="partyDjCorrectionBusy" @click="savePartyDjCorrection(true)">Reset corrections</button>
            </div>
          </template>
          <p v-else-if="partyDjSongId && !partyDjCorrectionBusy" class="muted small">This track has not been analyzed successfully yet.</p>
        </div>
      </section>
      <!-- Playback -->
      <section class="section">
        <div class="section-head"><h2>Playback</h2></div>
        <div class="panel stack">
          <form class="stack" @submit.prevent="saveQueueLimit">
            <label for="requester-queue-limit">Waiting songs per requester</label>
            <input id="requester-queue-limit" v-model.number="requesterQueueLimit" type="number" min="1" max="1000" required :disabled="queueLimitLoading" />
            <span class="muted small">Applies to guests' waiting songs. The current song is not counted; admins are unlimited.</span>
            <button class="btn" type="submit" :disabled="queueLimitLoading">Save queue limit</button>
          </form>
          <form class="stack" @submit.prevent="saveSongRepeat">
            <label for="song-repeat-minutes">Minimum time before a song repeats (minutes)</label>
            <input id="song-repeat-minutes" v-model.number="songRepeatMinutes" type="number" min="0" max="10080" required :disabled="songRepeatLoading" />
            <span class="muted small">Applies to all playback, including admins and Party DJ. Use 0 to disable; blocked songs remain queued.</span>
            <button class="btn" type="submit" :disabled="songRepeatLoading">Save repeat interval</button>
          </form>
          <div class="vol-row">
            <label for="admin-volume">Room volume — {{ player.volume }}%</label>
            <input
              id="admin-volume"
              type="range"
              min="0"
              max="100"
              step="1"
              :value="player.volume"
              :aria-valuetext="`${player.volume} percent`"
              @input="onVolume"
            />
          </div>

          <div class="row">
            <button class="btn" type="button" @click="player.start()">Start queue</button>
            <button class="btn" type="button" @click="player.stop()">Stop queue</button>
            <button class="btn" type="button" @click="player.skip()">Skip track</button>
            <button class="btn" type="button" @click="player.toggleLoop()">
              Loop {{ player.loopQueue ? 'on' : 'off' }}
            </button>
            <button class="btn btn-danger" type="button" @click="clearQueue">
              Clear queue ({{ queue.count }})
            </button>
          </div>
          <p class="muted small">Loop repeats mood and Party DJ tracks; individual requests play once.</p>

          <p class="muted small">
            Player state: <strong>{{ player.state }}</strong> ·
            {{ player.queueStopped ? 'queue stopped' : 'queue running' }} ·
            {{ formatTime(player.positionSeconds) }} elapsed
          </p>
        </div>
      </section>

      <!-- Audio output -->
      <section class="section">
        <div class="section-head">
          <h2>Audio output</h2>
          <button class="btn btn-sm" type="button" :disabled="outputLoading" @click="loadOutputs">
            Refresh devices
          </button>
        </div>
        <div class="panel stack">
          <div>
            <label for="audio-output">Output device</label>
            <select id="audio-output" v-model="selectedOutput" :disabled="outputLoading">
              <option value="">System default</option>
              <option v-for="device in outputs" :key="device.id" :value="device.id">
                {{ device.name || device.id }}
              </option>
            </select>
          </div>
          <div class="row">
            <button class="btn btn-primary" type="button" :disabled="outputLoading" @click="saveOutput">
              {{ outputLoading ? 'Applying…' : 'Apply output' }}
            </button>
            <span v-if="outputMessage" class="badge" :class="{ 'badge-accent': outputApplied }">
              {{ outputMessage }}
            </span>
          </div>
          <p v-if="!outputs.length && !outputLoading" class="muted small">
            No devices reported by the server yet.
          </p>
        </div>
      </section>

      <WifiPanel v-if="isAdmin" />

      <!-- Moods -->
      <section class="section">
        <div class="section-head">
          <h2>Moods</h2>
          <span class="sub">{{ moods.moods.length }} playlists</span>
        </div>

        <div class="panel stack">
          <form class="row" @submit.prevent="createMood">
            <div class="min grow">
              <label class="visually-hidden" for="new-mood">New mood name</label>
              <input id="new-mood" v-model="newMoodName" type="text" placeholder="New mood name…" />
            </div>
            <button class="btn btn-primary" type="submit" :disabled="moodBusy === 'create'">
              Create mood
            </button>
          </form>

          <ul v-if="moods.moods.length" class="mood-list">
            <li v-for="mood in moods.moods" :key="mood.id" class="mood-row">
              <template v-if="renamingId === mood.id">
                <label class="visually-hidden" :for="`rename-${mood.id}`">Rename {{ mood.name }}</label>
                <input
                  :id="`rename-${mood.id}`"
                  v-model="renameValue"
                  type="text"
                  class="rename-input"
                  @keyup.enter="commitRename(mood)"
                  @keyup.esc="renamingId = ''"
                />
                <div class="mood-actions">
                  <button class="btn btn-sm btn-primary" type="button" @click="commitRename(mood)">
                    Save
                  </button>
                  <button class="btn btn-sm btn-ghost" type="button" @click="renamingId = ''">
                    Cancel
                  </button>
                </div>
              </template>
              <template v-else>
                <div class="min">
                  <span class="mood-name truncate">{{ mood.name }}</span>
                  <span class="muted small">{{ mood.songCount || 0 }} songs</span>
                </div>
                <div class="mood-actions">
                  <button
                    class="btn btn-sm"
                    type="button"
                    :disabled="moodBusy === mood.id"
                    :aria-label="`Select the ${mood.name} mood`"
                    @click="selectMood(mood)"
                  >
                    Select
                  </button>
                  <button
                    class="btn btn-sm"
                    type="button"
                    :aria-label="`Rename the ${mood.name} mood`"
                    @click="startRename(mood)"
                  >
                    Rename
                  </button>
                  <button
                    class="btn btn-sm btn-danger"
                    type="button"
                    :disabled="moodBusy === mood.id"
                    :aria-label="`Delete the ${mood.name} mood`"
                    @click="deleteMood(mood)"
                  >
                    Delete
                  </button>
                </div>
              </template>
            </li>
          </ul>
          <p v-else class="muted small">No moods yet.</p>
        </div>
      </section>

      <!-- Mood from playback history -->
      <section class="section">
        <div class="section-head">
          <h2>Save a mood from what was played</h2>
          <button
            class="btn btn-sm"
            type="button"
            :disabled="queue.historyLoading"
            @click="loadHistory"
          >
            {{ queue.historyLoading ? 'Refreshing…' : 'Refresh history' }}
          </button>
        </div>

        <div class="panel stack">
          <p class="muted small">
            Tick the tracks the room actually enjoyed and save them as a playlist. They are stored in
            the order they were played, and repeats are saved once.
          </p>

          <form class="row" @submit.prevent="saveHistoryMood">
            <div class="min grow">
              <label class="visually-hidden" for="history-mood">Name for the new mood</label>
              <input
                id="history-mood"
                v-model="historyMoodName"
                type="text"
                placeholder="e.g. Friday night set…"
              />
            </div>
            <button
              class="btn btn-primary"
              type="submit"
              :disabled="moodBusy === 'history' || !selectedHistoryCount"
            >
              {{ moodBusy === 'history' ? 'Saving…' : `Save ${selectedHistoryCount} as mood` }}
            </button>
          </form>

          <div v-if="historyEntries.length" class="row">
            <button class="btn btn-sm btn-ghost" type="button" @click="resetHistorySelection">
              Select all
            </button>
            <button
              class="btn btn-sm btn-ghost"
              type="button"
              @click="historySelection = new Set()"
            >
              Clear selection
            </button>
          </div>

          <ul v-if="historyEntries.length" class="song-list">
            <li v-for="entry in historyEntries" :key="entry.id" class="song-row">
              <input
                :id="`history-${entry.id}`"
                class="history-check"
                type="checkbox"
                :checked="historySelection.has(entry.song?.id)"
                :aria-label="`Include ${entry.song?.title} in the new mood`"
                @change="toggleHistory(entry.song?.id)"
              />
              <ArtThumb class="song-art" :song="entry.song" size="40px" />
              <label class="min history-label" :for="`history-${entry.id}`">
                <span class="song-title truncate">{{ entry.song?.title }}</span>
                <span class="muted small truncate">
                  {{ entry.song?.artist || 'Unknown artist' }} ·
                  {{ entry.status === 'skipped' ? 'skipped' : 'played' }}
                  <template v-if="entry.requestedBy"> · by {{ entry.requestedBy }}</template>
                </span>
              </label>
            </li>
          </ul>
          <p v-else-if="queue.historyLoading" class="muted small">Loading history…</p>
          <p v-else class="muted small">
            Nothing has finished playing yet — the history fills up as the queue plays.
          </p>
        </div>
      </section>

      <!-- Music storage drive -->
      <section class="section">
        <div class="section-head">
          <h2>Music storage drive</h2>
          <button class="btn btn-sm" type="button" :disabled="storageLoading" @click="loadStorage">
            Refresh
          </button>
        </div>

        <div class="panel stack">
          <div class="storage-now">
            <p class="storage-path">{{ storage?.root || '—' }}</p>
            <p class="muted small">
              <template v-if="storage">
                {{ storage.source === 'setting' ? 'Set from this panel' : 'From the server configuration' }}
                <template v-if="storage.disk?.freeBytes != null">
                  · {{ formatBytes(storage.disk.freeBytes) }} free of
                  {{ formatBytes(storage.disk.totalBytes) }}
                </template>
              </template>
              <template v-else>Loading…</template>
            </p>
            <p v-if="storage" class="muted small">
              Uploads: {{ storage.uploadDir }} · Artwork: {{ storage.artworkDir }} · Drop folder:
              {{ storage.importDir }}
            </p>
          </div>

          <div v-if="storageVolumes.length">
            <label for="storage-volume">Detected drives</label>
            <select
              id="storage-volume"
              :disabled="storageLoading"
              @change="storageRootInput = $event.target.value"
            >
              <option value="">Choose a drive…</option>
              <option v-for="volume in storageVolumes" :key="volume.path" :value="volume.suggestedRoot">
                {{ volume.path }}
                <template v-if="volume.freeBytes != null"> — {{ formatBytes(volume.freeBytes) }} free</template>
                <template v-if="!volume.writable"> (read-only)</template>
              </option>
            </select>
          </div>

          <div>
            <label for="storage-root">Music folder</label>
            <input
              id="storage-root"
              v-model="storageRootInput"
              type="text"
              spellcheck="false"
              placeholder="/mnt/music or D:\irdj-music"
            />
            <p class="muted small">
              IrDJ creates <code>uploads</code>, <code>artwork</code> and <code>imports</code> inside this
              folder.
            </p>
          </div>

          <label class="storage-check">
            <input v-model="storageMove" type="checkbox" :disabled="storageLoading" />
            <span>Move the existing library to the new drive (stop playback first)</span>
          </label>

          <div class="row">
            <button
              class="btn btn-primary"
              type="button"
              :disabled="storageLoading || !storageChanged"
              @click="saveStorageRoot()"
            >
              {{ storageLoading ? 'Working…' : 'Use this folder' }}
            </button>
            <button
              class="btn btn-sm"
              type="button"
              :disabled="storageLoading || storage?.isDefault"
              @click="saveStorageRoot({ useDefault: true })"
            >
              Reset to default
            </button>
          </div>
        </div>
      </section>

      <!-- Storage / library -->
      <section class="section">
        <div class="section-head">
          <h2>Storage usage and cleanup</h2>
          <button class="btn btn-sm" type="button" :disabled="reportLoading || pruning" @click="loadStorageReport">Refresh usage</button>
        </div>
        <div class="panel stack">
          <template v-if="storageReport">
            <p>Uploads: {{ storageReport.uploads.fileCount }} files · {{ formatBytes(storageReport.uploads.totalBytes) }}</p>
            <p>Artwork: {{ storageReport.artwork.fileCount }} files · {{ formatBytes(storageReport.artwork.totalBytes) }}</p>
            <p>{{ orphanCount }} unreferenced files can be removed.</p>
          </template>
          <p v-else class="muted">{{ reportLoading ? 'Loading storage usage…' : 'Storage usage unavailable. Try refreshing.' }}</p>
          <button class="btn btn-danger" type="button" :disabled="!orphanCount || reportLoading || pruning || storageLoading" @click="pruneStorage">
            {{ pruning ? 'Cleaning…' : 'Remove unreferenced files' }}
          </button>
        </div>
      </section>

      <section class="section">
        <div class="section-head">
          <h2>Storage &amp; library</h2>
          <span class="sub">{{ library.songs.length }} songs stored</span>
        </div>

        <div class="panel stack">
          <div>
            <label class="visually-hidden" for="song-filter">Filter stored songs</label>
            <input
              id="song-filter"
              v-model="songFilter"
              type="search"
              placeholder="Filter stored songs…"
            />
          </div>

          <ul v-if="filteredSongs.length" class="song-list">
            <li v-for="song in filteredSongs" :key="song.id" class="song-row">
              <ArtThumb class="song-art" :song="song" size="40px" />
              <div class="min">
                <span class="song-title truncate">{{ song.title }}</span>
                <span class="muted small truncate">
                  {{ song.artist || 'Unknown artist' }} · {{ formatTime(song.duration) }}
                  <template v-if="song.uploadedBy"> · by {{ song.uploadedBy }}</template>
                </span>
              </div>
              <button
                class="btn btn-sm btn-danger"
                type="button"
                :aria-label="`Delete ${song.title} from storage`"
                @click="deleteSong(song)"
              >
                Delete
              </button>
            </li>
          </ul>
          <p v-else class="muted small">No songs match that filter.</p>
        </div>
      </section>
    </fieldset>
  </div>
</template>

<style scoped>
.admin {
  max-width: 900px;
}

.admin-body {
  border: none;
  margin: 0;
  padding: 0;
  min-width: 0;
}

.admin-body:disabled {
  opacity: 0.45;
}

.pin-panel {
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
}

.pin-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}

.pin-form {
  display: flex;
  align-items: flex-end;
  gap: 0.6rem;
}

.pin-field {
  width: 160px;
}

.pin-field input {
  letter-spacing: 0.4em;
  text-align: center;
  font-size: 1.1rem;
}

.pin-error {
  margin: 0;
  color: var(--danger);
  font-size: 0.82rem;
}

.small {
  font-size: 0.79rem;
}

.min {
  min-width: 0;
}

.grow {
  flex: 1;
}

.shoutout-list {
  margin: 0.5rem 0 0;
  padding-left: 1.5rem;
  overflow-wrap: anywhere;
}

.shoutout-list li {
  padding: 0.3rem 0;
}

.shoutout-requeue {
  color: var(--accent);
  background: none;
  border: 0;
  padding: 0;
  font: inherit;
  text-align: left;
  cursor: pointer;
  text-decoration: underline;
  overflow-wrap: anywhere;
}

.shoutout-requeue:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.shoutout-list time {
  display: block;
}

.vol-row {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
}

.mood-list,
.song-list {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  max-height: 420px;
  overflow-y: auto;
}

.mood-row,
.song-row {
  display: flex;
  align-items: center;
  gap: 0.7rem;
  padding: 0.45rem 0.55rem;
  border-radius: var(--radius-sm);
}

.mood-row:hover,
.song-row:hover {
  background: var(--surface-2);
}

.mood-row .min,
.song-row .min {
  flex: 1;
  display: flex;
  flex-direction: column;
}

.mood-name,
.song-title {
  font-size: 0.89rem;
  font-weight: 600;
}

.mood-actions {
  display: flex;
  gap: 0.3rem;
  flex-wrap: wrap;
}

.rename-input {
  flex: 1;
}

.song-art {
  width: 40px;
  height: 40px;
  flex: none;
}

.history-check {
  width: 1.05rem;
  height: 1.05rem;
  flex: none;
  accent-color: var(--accent);
}

.storage-now {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

.storage-path {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.95rem;
  word-break: break-all;
}

.storage-check {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  cursor: pointer;
}

.storage-check input {
  width: 1.05rem;
  height: 1.05rem;
  accent-color: var(--accent);
}

.history-label {
  flex: 1;
  display: flex;
  flex-direction: column;
  cursor: pointer;
}

@media (max-width: 640px) {
  .pin-form {
    flex-direction: column;
    align-items: stretch;
  }

  .pin-field {
    width: 100%;
  }

  .mood-row,
  .song-row {
    flex-wrap: wrap;
  }
}
</style>
