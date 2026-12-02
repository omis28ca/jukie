<script setup>
import { onActivated, ref, watch } from 'vue';
import { api } from '../../lib/api';
import { useSessionStore } from '../../stores/session';
import { useUiStore } from '../../stores/ui';

const emit = defineEmits(['open-panel']);
const session = useSessionStore();
const ui = useUiStore();
const configured = ref(false);
const announcements = ref([]);
const text = ref('');
const interval = ref(900);
const intervalDrafts = ref({});
const speedDrafts = ref({});
const repeat = ref('unlimited');
const count = ref(1);
const speed = ref(1);
const busy = ref(false);

async function load() {
  if (!session.isAdmin) return;
  try {
    const data = await api.get('/api/admin/announcements');
    configured.value = data.configured;
    announcements.value = data.announcements;
    intervalDrafts.value = Object.fromEntries(data.announcements.map((item) => [item.id, Math.min(3600, item.intervalSeconds)]));
    speedDrafts.value = Object.fromEntries(data.announcements.map((item) => [item.id, item.speed]));
  } catch (error) { ui.error(error); }
}
onActivated(load);
watch(() => session.isAdmin, (isAdmin) => {
  if (isAdmin) load();
  else { announcements.value = []; intervalDrafts.value = {}; speedDrafts.value = {}; configured.value = false; }
});

async function create() {
  busy.value = true;
  try {
    await api.post('/api/admin/announcements', {
      text: text.value, intervalSeconds: Number(interval.value),
      repeatCount: repeat.value === 'unlimited' ? null : Number(count.value), speed: Number(speed.value)
    });
    text.value = '';
    await load();
    ui.success('Announcement created');
  } catch (error) { ui.error(error); }
  finally { busy.value = false; }
}

function formatInterval(seconds) {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return [minutes ? `${minutes} min` : '', remainder ? `${remainder} sec` : ''].filter(Boolean).join(' ');
}

async function setInterval(item) {
  busy.value = true;
  try {
    const result = await api.post(`/api/admin/announcements/${encodeURIComponent(item.id)}/interval`, {
      intervalSeconds: Number(intervalDrafts.value[item.id])
    });
    item.intervalSeconds = result.announcement.intervalSeconds;
    ui.success('Announcement interval updated');
  } catch (error) {
    intervalDrafts.value[item.id] = Math.min(3600, item.intervalSeconds);
    ui.error(error);
  } finally { busy.value = false; }
}

function formatSpeed(value) {
  return `${Number(value).toFixed(2)}×`;
}

async function setSpeed(item) {
  const value = Number(speedDrafts.value[item.id]);
  busy.value = true;
  try {
    const result = await api.post(`/api/admin/announcements/${encodeURIComponent(item.id)}/speed`, { speed: value });
    item.speed = result.announcement.speed;
    speedDrafts.value[item.id] = item.speed;
    ui.success('Announcement speed updated');
  } catch (error) {
    speedDrafts.value[item.id] = item.speed;
    ui.error(error);
  } finally { busy.value = false; }
}

async function toggle(item) {
  busy.value = true;
  try {
    await api.post(`/api/admin/announcements/${encodeURIComponent(item.id)}/enabled`, { enabled: !item.enabled });
    await load();
  } catch (error) { ui.error(error); }
  finally { busy.value = false; }
}

async function remove(item) {
  if (!window.confirm('Delete this announcement and its saved audio?')) return;
  busy.value = true;
  try {
    await api.del(`/api/admin/announcements/${encodeURIComponent(item.id)}`);
    await load();
  } catch (error) { ui.error(error); }
  finally { busy.value = false; }
}
</script>

<template>
  <section class="section">
    <h2>Announcements</h2>
    <p v-if="!session.isAdmin">Admin access is required. <button class="btn btn-sm" type="button" @click="emit('open-panel', 'admin')">Open Admin</button></p>
    <template v-else>
      <p v-if="!configured" class="muted">Configure ANNOUNCEMENT_VOICE_ID and the ElevenLabs API key on the server.</p>
      <form class="stack panel" @submit.prevent="create">
        <label for="announcement-text">Announcement text</label>
        <textarea id="announcement-text" v-model="text" maxlength="250" required />
        <label for="announcement-interval">Interval: {{ formatInterval(interval) }}</label>
        <input id="announcement-interval" v-model.number="interval" type="range" min="5" max="3600" step="1" :aria-valuetext="formatInterval(interval)" />
        <span class="muted">5 seconds to 60 minutes</span>
        <label for="announcement-speed">Voice speed: {{ formatSpeed(speed) }}</label>
        <input id="announcement-speed" v-model.number="speed" type="range" min="0.5" max="1.5" step="0.01" :aria-valuetext="formatSpeed(speed)" />
        <span class="muted">1 is normal speed; try 0.8 for slower speech.</span>
        <label for="announcement-repeat">Repetition</label>
        <select id="announcement-repeat" v-model="repeat">
          <option value="unlimited">Repeat indefinitely</option>
          <option value="count">Specified number of plays</option>
        </select>
        <template v-if="repeat === 'count'">
          <label for="announcement-count">Number of plays</label>
          <input id="announcement-count" v-model.number="count" type="number" min="1" max="10000" required />
        </template>
        <p class="muted">First playback is after the interval. Announcements wait for music to play and duck it during the clip. Voice generation uses ElevenLabs credits; repeats reuse saved audio.</p>
        <button class="btn btn-primary" type="submit" :disabled="busy || !configured">Create announcement</button>
      </form>
      <div v-for="item in announcements" :key="item.id" class="panel stack">
        <strong>{{ item.text }}</strong>
        <span>{{ item.playedCount }}{{ item.repeatCount === null ? '' : ` / ${item.repeatCount}` }} plays · every {{ formatInterval(item.intervalSeconds) }} · {{ item.enabled ? 'Enabled' : 'Stopped' }}</span>
        <span v-if="item.lastError" class="muted">{{ item.lastError }}</span>
        <label :for="`announcement-interval-${item.id}`">Interval: {{ formatInterval(intervalDrafts[item.id]) }}</label>
        <input :id="`announcement-interval-${item.id}`" v-model.number="intervalDrafts[item.id]" type="range" min="5" max="3600" step="1" :disabled="busy" :aria-valuetext="formatInterval(intervalDrafts[item.id])" @change="setInterval(item)" />
        <span v-if="item.intervalSeconds > 3600" class="muted">The existing interval exceeds 60 minutes and remains unchanged until you adjust the slider.</span>
        <label :for="`announcement-speed-${item.id}`">Voice speed: {{ formatSpeed(speedDrafts[item.id]) }}</label>
        <input :id="`announcement-speed-${item.id}`" v-model.number="speedDrafts[item.id]" type="range" min="0.5" max="1.5" step="0.01" :disabled="busy" :aria-valuetext="formatSpeed(speedDrafts[item.id])" @change="setSpeed(item)" />
        <span class="muted">1 is normal speed; try 0.8 for slower speech.</span>
        <button class="btn btn-sm" type="button" :disabled="busy || (!item.enabled && item.repeatCount !== null && item.playedCount >= item.repeatCount)" @click="toggle(item)">{{ item.enabled ? 'Disable' : 'Enable' }}</button>
        <button class="btn btn-sm btn-danger" type="button" :disabled="busy" @click="remove(item)">Delete</button>
      </div>
      <button class="btn" type="button" @click="load">Refresh</button>
    </template>
  </section>
</template>
