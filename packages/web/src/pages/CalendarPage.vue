<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { RouterLink } from 'vue-router'
import { useOffline } from '@/composables/useOffline'
import { getCalendars, importEvents } from '@/utils/api'
import type { CalendarsResponse, CalendarInfo } from '@/utils/api'
import MustBeOnline from '@/components/MustBeOnline.vue'

const { isOnline } = useOffline()

const data = ref<CalendarsResponse | null>(null)
const loadError = ref(false)
const davUrl = computed(() => data.value ? window.location.origin + data.value.path : '')

async function load() {
  loadError.value = false
  try {
    data.value = await getCalendars()
  } catch (e) {
    console.error('Failed to load calendars:', e)
    loadError.value = true
  }
}

onMounted(() => {
  document.title = 'Calendar - MereMail'
  load()
})

// Importing a .ics file into a calendar
const fileInput = ref<HTMLInputElement | null>(null)
const importTarget = ref<CalendarInfo | null>(null)
const importingId = ref<number | null>(null)
const importMessage = ref<{ calendarId: number; text: string; failed: boolean } | null>(null)

function chooseImportFile(calendar: CalendarInfo) {
  importTarget.value = calendar
  fileInput.value?.click()
}

async function handleImportFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  const calendar = importTarget.value
  // Let the same file be chosen again
  input.value = ''
  if (!file || !calendar) return

  importingId.value = calendar.id
  importMessage.value = null
  try {
    const result = await importEvents(calendar.id, file)
    const parts = [`${result.added} added`]
    if (result.updated) parts.push(`${result.updated} updated`)
    if (result.unchanged) parts.push(`${result.unchanged} already there`)
    if (result.skipped) parts.push(`${result.skipped} could not be imported`)
    importMessage.value = { calendarId: calendar.id, text: parts.join(', '), failed: false }
    await load()
  } catch (e) {
    importMessage.value = { calendarId: calendar.id, text: e instanceof Error ? e.message : 'Import failed', failed: true }
  } finally {
    importingId.value = null
  }
}
</script>

<template>
  <div class="calendar-page">
    <header class="page-header">
      <RouterLink to="/" class="back-link">&larr; Inbox</RouterLink>
      <h1>Calendar</h1>
    </header>

    <MustBeOnline v-if="!isOnline" message="Managing calendars requires an internet connection" />
    <div v-else-if="loadError" class="empty-state">Could not load calendars</div>
    <div v-else-if="!data" class="loading-state">Loading...</div>

    <template v-else>
      <p class="intro">
        Your calendars sync with your phone or computer over CalDAV, at
        <code>{{ davUrl }}</code> with the same sign-in as contacts. To bring events over from
        another calendar, export them as a .ics file and import it here. Importing never sends
        invitations.
      </p>

      <div class="calendar-list">
        <div v-for="calendar in data.calendars" :key="calendar.id" class="calendar-card">
          <span class="calendar-swatch" :style="{ background: calendar.color?.slice(0, 7) || '#7e22ce' }"></span>
          <div class="calendar-info">
            <div class="calendar-name">{{ calendar.name }}</div>
            <div class="calendar-meta">
              {{ calendar.events }} event{{ calendar.events !== 1 ? 's' : '' }}
              <span
                v-if="importMessage?.calendarId === calendar.id"
                class="import-message"
                :class="{ failed: importMessage.failed }"
                role="status"
              >&middot; {{ importMessage.text }}</span>
            </div>
          </div>
          <button class="import-btn" :disabled="importingId !== null" @click="chooseImportFile(calendar)">
            {{ importingId === calendar.id ? 'Importing...' : 'Import .ics' }}
          </button>
        </div>
      </div>
      <input
        ref="fileInput"
        type="file"
        accept=".ics,.ical,.ifb,text/calendar"
        class="file-input"
        @change="handleImportFile"
      />
    </template>
  </div>
</template>

<style scoped>
.calendar-page {
  max-width: 800px;
  margin: 0 auto;
  padding: 20px;
  padding-bottom: 120px;
}

.page-header {
  margin-bottom: 16px;
}

.back-link {
  display: inline-block;
  color: #666;
  text-decoration: none;
  font-size: 14px;
  margin-bottom: 8px;
}

.back-link:hover {
  color: #000;
}

h1 {
  font-size: 24px;
  font-weight: 600;
  margin: 0 0 16px 0;
}

.intro {
  font-size: 14px;
  line-height: 1.5;
  color: #666;
  margin: 0 0 16px 0;
}

.intro code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 13px;
  color: #333;
  overflow-wrap: anywhere;
  user-select: all;
}

.empty-state,
.loading-state {
  text-align: center;
  padding: 60px 20px;
  color: #666;
}

.calendar-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.calendar-card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 16px;
  background: #fff;
  border: 1px solid #e5e5e5;
  border-radius: 8px;
}

.calendar-swatch {
  flex: none;
  width: 12px;
  height: 12px;
  border-radius: 50%;
}

.calendar-info {
  flex: 1;
  min-width: 0;
}

.calendar-name {
  font-weight: 500;
  font-size: 15px;
  margin-bottom: 2px;
}

.calendar-meta {
  font-size: 12px;
  color: #999;
}

.import-message {
  color: #166534;
}

.import-message.failed {
  color: #b91c1c;
}

.import-btn {
  padding: 6px 12px;
  background: #f3f4f6;
  color: #374151;
  border: none;
  border-radius: 4px;
  font-size: 13px;
  cursor: pointer;
  transition: background 0.15s;
  white-space: nowrap;
}

.import-btn:hover:not(:disabled) {
  background: #e5e7eb;
}

.import-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.file-input {
  display: none;
}
</style>
