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
const interval = ref(15);
const repeat = ref('unlimited');
const count = ref(1);
const busy = ref(false);

async function load() {
  if (!session.isAdmin) return;
  try {
    const data = await api.get('/api/admin/announcements');
    configured.value = data.configured;
    announcements.value = data.announcements;
  } catch (error) { ui.error(error); }
}
onActivated(load);
watch(() => session.isAdmin, (isAdmin) => {
  if (isAdmin) load();
  else { announcements.value = []; configured.value = false; }
});

async function create() {
  busy.value = true;
  try {
    await api.post('/api/admin/announcements', {
      text: text.value, intervalMinutes: Number(interval.value),
      repeatCount: repeat.value === 'unlimited' ? null : Number(count.value)
    });
    text.value = '';
    await load();
    ui.success('Announcement created');
  } catch (error) { ui.error(error); }
  finally { busy.value = false; }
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
        <label for="announcement-interval">Interval in minutes</label>
        <input id="announcement-interval" v-model.number="interval" type="number" min="1" max="1440" required />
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
        <span>{{ item.playedCount }}{{ item.repeatCount === null ? '' : ` / ${item.repeatCount}` }} plays · every {{ item.intervalMinutes }} minutes · {{ item.enabled ? 'Enabled' : 'Stopped' }}</span>
        <span v-if="item.lastError" class="muted">{{ item.lastError }}</span>
        <button class="btn btn-sm" type="button" :disabled="busy || (!item.enabled && item.repeatCount !== null && item.playedCount >= item.repeatCount)" @click="toggle(item)">{{ item.enabled ? 'Disable' : 'Enable' }}</button>
        <button class="btn btn-sm btn-danger" type="button" :disabled="busy" @click="remove(item)">Delete</button>
      </div>
      <button class="btn" type="button" @click="load">Refresh</button>
    </template>
  </section>
</template>
