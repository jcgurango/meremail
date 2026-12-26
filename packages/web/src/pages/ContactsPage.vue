<script setup lang="ts">
import { ref, onMounted, watch, computed } from 'vue'
import { useRouter, useRoute, RouterLink } from 'vue-router'
import { useOffline } from '@/composables/useOffline'
import { setDefaultIdentity, getAddressBooks, importCards } from '@/utils/api'
import type { AddressBooksResponse, AddressBookInfo } from '@/utils/api'
import MustBeOnline from '@/components/MustBeOnline.vue'

const { isOnline } = useOffline()

const router = useRouter()
const route = useRoute()

type TabType = 'contacts' | 'identities' | 'address-books'

interface Contact {
  id: number
  name: string | null
  email: string
  isMe: boolean
  isDefaultIdentity?: boolean
  lastEmailAt: string | null
  emailCount: number
}

interface ApiResponse {
  contacts: Contact[]
  hasMore: boolean
}

// Derive active tab from URL query parameter
const activeTab = computed<TabType>(() => {
  const tab = route.query.tab
  return tab === 'identities' || tab === 'address-books' ? tab : 'contacts'
})

function setActiveTab(tab: TabType) {
  router.replace({
    query: tab === 'contacts' ? {} : { tab }
  })
}

const searchQuery = ref('')
const contacts = ref<Contact[]>([])
const hasMore = ref(false)
const loading = ref(false)
const loadingMore = ref(false)

// CardDAV connection details, shown on the Address Books tab
const addressBooks = ref<AddressBooksResponse | null>(null)
const addressBooksError = ref(false)
const davUrl = computed(() => addressBooks.value ? window.location.origin + addressBooks.value.path : '')

async function loadAddressBooks() {
  addressBooksError.value = false
  try {
    addressBooks.value = await getAddressBooks()
  } catch (e) {
    console.error('Failed to load address books:', e)
    addressBooksError.value = true
  }
}

// Importing a .vcf file into an address book
// Email Contacts fills itself from mail, so it takes no imports
const EMAIL_CONTACTS_ID = 2
const fileInput = ref<HTMLInputElement | null>(null)
const importTarget = ref<AddressBookInfo | null>(null)
const importingId = ref<number | null>(null)
const importMessage = ref<{ bookId: number; text: string; failed: boolean } | null>(null)

function chooseImportFile(book: AddressBookInfo) {
  importTarget.value = book
  fileInput.value?.click()
}

async function handleImportFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  const book = importTarget.value
  // Let the same file be chosen again
  input.value = ''
  if (!file || !book) return

  importingId.value = book.id
  importMessage.value = null
  try {
    const result = await importCards(book.id, file)
    const count = (n: number, what: string) => `${n} ${what}`
    const parts = [count(result.added, 'added')]
    if (result.updated) parts.push(count(result.updated, 'updated'))
    if (result.unchanged) parts.push(count(result.unchanged, 'already there'))
    if (result.skipped) parts.push(count(result.skipped, 'could not be read'))
    importMessage.value = { bookId: book.id, text: parts.join(', '), failed: false }
    await loadAddressBooks()
  } catch (e) {
    importMessage.value = { bookId: book.id, text: e instanceof Error ? e.message : 'Import failed', failed: true }
  } finally {
    importingId.value = null
  }
}

function loadTab() {
  if (activeTab.value === 'address-books') {
    loadAddressBooks()
  } else {
    loadContacts(true)
  }
}

onMounted(() => {
  document.title = 'Contacts - MereMail'
  loadTab()
})

// Reload when tab changes (via URL)
watch(activeTab, () => {
  searchQuery.value = ''
  contacts.value = []
  hasMore.value = false
  loadTab()
})

// Debounce search
let searchTimeout: ReturnType<typeof setTimeout> | null = null

async function loadContacts(reset = false) {
  if (loading.value) return
  loading.value = true

  try {
    const offset = reset ? 0 : contacts.value.length
    const params = new URLSearchParams({
      limit: '50',
      offset: String(offset),
    })
    if (searchQuery.value) {
      params.set('q', searchQuery.value)
    }
    if (activeTab.value === 'identities') {
      params.set('isMe', 'true')
    }

    const response = await fetch(`/api/contacts?${params}`)
    if (response.ok) {
      const data = await response.json() as ApiResponse

      if (reset) {
        contacts.value = data.contacts
      } else {
        contacts.value.push(...data.contacts)
      }
      hasMore.value = data.hasMore
    }
  } finally {
    loading.value = false
  }
}

async function loadMore() {
  if (loadingMore.value || !hasMore.value) return
  loadingMore.value = true
  try {
    const params = new URLSearchParams({
      limit: '50',
      offset: String(contacts.value.length),
    })
    if (searchQuery.value) {
      params.set('q', searchQuery.value)
    }
    if (activeTab.value === 'identities') {
      params.set('isMe', 'true')
    }

    const response = await fetch(`/api/contacts?${params}`)
    if (response.ok) {
      const data = await response.json() as ApiResponse
      contacts.value.push(...data.contacts)
      hasMore.value = data.hasMore
    }
  } finally {
    loadingMore.value = false
  }
}

function handleSearchInput() {
  if (searchTimeout) clearTimeout(searchTimeout)
  searchTimeout = setTimeout(() => {
    loadContacts(true)
  }, 300)
}

function formatDate(dateStr: string | null): string {
  if (!dateStr) return 'No emails'
  const date = new Date(dateStr)
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined,
  })
}

async function handleSetDefault(contact: Contact) {
  try {
    await setDefaultIdentity(contact.id)
    // Update local state
    contacts.value.forEach(c => {
      c.isDefaultIdentity = c.id === contact.id
    })
  } catch (e) {
    console.error('Failed to set default identity:', e)
    alert('Failed to set default identity')
  }
}
</script>

<template>
  <div class="contacts-page">
    <header class="page-header">
      <RouterLink to="/" class="back-link">&larr; Inbox</RouterLink>
      <h1>Contacts</h1>
    </header>

    <div class="tabs">
      <button
        class="tab"
        :class="{ active: activeTab === 'contacts' }"
        @click="setActiveTab('contacts')"
      >
        All Contacts
      </button>
      <button
        class="tab"
        :class="{ active: activeTab === 'identities' }"
        @click="setActiveTab('identities')"
      >
        Identities
      </button>
      <button
        class="tab"
        :class="{ active: activeTab === 'address-books' }"
        @click="setActiveTab('address-books')"
      >
        Address Books
      </button>
    </div>

    <MustBeOnline v-if="!isOnline" message="Contact management requires an internet connection" />

    <div v-else-if="activeTab === 'address-books'" class="address-books">
      <div v-if="addressBooksError" class="empty-state">Could not load address books</div>
      <div v-else-if="!addressBooks" class="loading-state">Loading...</div>
      <template v-else>
        <p class="intro">
          Sync contacts with your phone or computer over CardDAV. Add an account in a CardDAV app
          (DAVx5 on Android, for example) with these details.
        </p>
        <dl class="connection">
          <dt>Server</dt>
          <dd><code>{{ davUrl }}</code></dd>
          <dt>Username</dt>
          <dd><code>{{ addressBooks.username }}</code></dd>
          <dt>Password</dt>
          <dd>{{ addressBooks.separatePassword ? 'The DAV_PASSWORD set on the server' : 'Your MereMail password' }}</dd>
        </dl>

        <div class="contacts-list">
          <div v-for="book in addressBooks.addressBooks" :key="book.id" class="contact-card">
            <div class="contact-info">
              <div class="contact-name">{{ book.name }}</div>
              <div v-if="book.description" class="contact-email">{{ book.description }}</div>
              <div class="contact-meta">
                {{ book.cards }} card{{ book.cards !== 1 ? 's' : '' }}
                <span
                  v-if="importMessage?.bookId === book.id"
                  class="import-message"
                  :class="{ failed: importMessage.failed }"
                  role="status"
                >&middot; {{ importMessage.text }}</span>
              </div>
            </div>
            <button
              v-if="book.id !== EMAIL_CONTACTS_ID"
              class="set-default-btn"
              :disabled="importingId !== null"
              @click="chooseImportFile(book)"
            >
              {{ importingId === book.id ? 'Importing...' : 'Import .vcf' }}
            </button>
          </div>
        </div>
        <input
          ref="fileInput"
          type="file"
          accept=".vcf,.vcard,text/vcard,text/x-vcard"
          class="file-input"
          @change="handleImportFile"
        />

        <p class="note">
          Email Contacts holds every address you have exchanged mail with. When a card in another
          address book lists one of those addresses, it leaves Email Contacts and mail shows the
          name from the card. Address books are created and renamed from the app you sync with.
        </p>
      </template>
    </div>

    <template v-else>
      <div class="search-box">
        <input
          v-model="searchQuery"
          type="text"
          :placeholder="activeTab === 'contacts' ? 'Search contacts...' : 'Search identities...'"
          @input="handleSearchInput"
        />
      </div>

      <div v-if="contacts.length === 0 && !loading" class="empty-state">
        {{ activeTab === 'contacts' ? 'No contacts found' : 'No identities found' }}
      </div>

      <div v-if="loading && contacts.length === 0" class="loading-state">
        Loading...
      </div>

      <div class="contacts-list">
        <div v-for="contact in contacts" :key="contact.id" class="contact-card">
          <RouterLink :to="`/contact/${contact.id}`" class="contact-info">
            <div class="contact-name">
              {{ contact.name || contact.email.split('@')[0] }}
              <span v-if="activeTab === 'identities' && contact.isDefaultIdentity" class="default-badge">Default</span>
            </div>
            <div class="contact-email">{{ contact.email }}</div>
            <div class="contact-meta">
              <span class="email-count">{{ contact.emailCount }} email{{ contact.emailCount !== 1 ? 's' : '' }}</span>
              <span v-if="contact.lastEmailAt" class="last-email"> &middot; Last: {{ formatDate(contact.lastEmailAt) }}</span>
              <span v-if="contact.isMe && activeTab === 'contacts'" class="me-badge">You</span>
            </div>
          </RouterLink>
          <button
            v-if="activeTab === 'identities' && !contact.isDefaultIdentity"
            class="set-default-btn"
            @click="handleSetDefault(contact)"
          >
            Set as Default
          </button>
        </div>
      </div>

      <div v-if="hasMore" class="load-more">
        <button @click="loadMore" :disabled="loadingMore">
          {{ loadingMore ? 'Loading...' : 'Load More' }}
        </button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.contacts-page {
  max-width: 800px;
  margin: 0 auto;
  padding: 20px;
  padding-bottom: 120px;
}

.page-header {
  margin-bottom: 16px;
}

.tabs {
  display: flex;
  gap: 4px;
  margin-bottom: 20px;
  border-bottom: 1px solid #e5e5e5;
}

.tab {
  padding: 10px 20px;
  border: none;
  background: none;
  font-size: 14px;
  font-weight: 500;
  color: #666;
  cursor: pointer;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  transition: all 0.15s;
}

.tab:hover {
  color: #333;
}

.tab.active {
  color: #000;
  border-bottom-color: #000;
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

.search-box {
  margin-bottom: 16px;
}

.search-box input {
  width: 100%;
  padding: 10px 14px;
  font-size: 14px;
  border: 1px solid #e5e5e5;
  border-radius: 8px;
  outline: none;
  transition: border-color 0.15s;
}

.search-box input:focus {
  border-color: #999;
}

.intro,
.note {
  font-size: 14px;
  line-height: 1.5;
  color: #666;
  margin: 0 0 16px 0;
}

.note {
  margin-top: 16px;
}

.connection {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 8px 16px;
  margin: 0 0 20px 0;
  padding: 16px;
  background: #fafafa;
  border: 1px solid #e5e5e5;
  border-radius: 8px;
  font-size: 14px;
}

.connection dt {
  color: #666;
}

.connection dd {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}

.connection code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 13px;
  user-select: all;
}

.empty-state,
.loading-state {
  text-align: center;
  padding: 60px 20px;
  color: #666;
}

.contacts-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.contact-card {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
  padding: 16px;
  background: #fff;
  border: 1px solid #e5e5e5;
  border-radius: 8px;
}

.contact-info {
  flex: 1;
  min-width: 0;
  text-decoration: none;
  color: inherit;
}

.contact-info:hover .contact-name {
  text-decoration: underline;
}

.contact-name {
  font-weight: 500;
  font-size: 15px;
  margin-bottom: 2px;
}

.contact-email {
  font-size: 13px;
  color: #666;
  margin-bottom: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.contact-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: #999;
  flex-wrap: wrap;
}

.me-badge {
  padding: 2px 8px;
  background: #f5f5f5;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 500;
  color: #666;
}

.default-badge {
  display: inline-block;
  padding: 2px 8px;
  background: #dcfce7;
  color: #166534;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 500;
  margin-left: 8px;
  vertical-align: middle;
}

.set-default-btn {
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

.set-default-btn:hover:not(:disabled) {
  background: #e5e7eb;
}

.set-default-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.file-input {
  display: none;
}

.import-message {
  color: #166534;
}

.import-message.failed {
  color: #b91c1c;
}

.load-more {
  text-align: center;
  margin-top: 24px;
}

.load-more button {
  padding: 12px 32px;
  background: #000;
  color: #fff;
  border: none;
  border-radius: 6px;
  font-size: 14px;
  cursor: pointer;
  transition: opacity 0.15s;
}

.load-more button:hover:not(:disabled) {
  opacity: 0.85;
}

.load-more button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
