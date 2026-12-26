/**
 * Address book storage for the CardDAV server.
 *
 * A contacts row is one email address known to mail. A cards row is one
 * vCard saved by a device. The two are tied together by contacts.card_id:
 * when a card lists an address, that contact belongs to the card and takes
 * its name. Contacts that belong to no card make up the "Email Contacts"
 * address book, where each one appears as a generated name + email card at
 * contact-<id>.vcf.
 */
import { createHash, randomUUID } from 'crypto'
import { eq } from 'drizzle-orm'
import {
  db,
  sqlite,
  addressBooks,
  cards,
  contacts,
  ADDRESS_BOOK_DEFAULT,
  ADDRESS_BOOK_EMAIL,
} from '@meremail/shared'
import { parseVCard, cardUid, cardName, cardEmails, contactVCard, splitVCards, prepareImportedCard } from './vcard'

export interface AddressBook {
  id: number
  slug: string
  name: string
  description: string | null
}

/** One card in an address book, stored or generated */
export interface Member {
  resource: string
  etag: string
  size: number
  lastModified: Date
  rev: number
  data(): string
}

export class CardError extends Error {
  constructor(public code: 'invalid' | 'uid-conflict', public conflictingResource?: string) {
    super(code)
  }
}

interface CardRow {
  id: number
  resource: string
  etag: string
  size: number
  updatedAt: number
  rev: number
}

interface ContactRow {
  id: number
  name: string | null
  email: string
  rev: number
  createdAt: number
}

const CARD_COLUMNS = 'id, resource, etag, length(CAST(vcard AS BLOB)) AS size, updated_at AS updatedAt, rev'
const CONTACT_COLUMNS = 'c.id, c.name, c.email, c.rev, c.created_at AS createdAt'

// A contact appears in Email Contacts unless it belongs to a card, is one of
// the user's own addresses, was removed there, or a stored card has taken
// over its place (a device edited the generated card)
const CONTACT_VISIBLE = `
  c.card_id IS NULL AND c.is_me = 0 AND c.hidden_from_address_book = 0
  AND NOT EXISTS (
    SELECT 1 FROM cards k
    WHERE k.address_book_id = ${ADDRESS_BOOK_EMAIL} AND k.resource = 'contact-' || c.id || '.vcf'
  )`

function hash(text: string): string {
  return createHash('sha1').update(text).digest('hex')
}

function cardMember(row: CardRow): Member {
  return {
    resource: row.resource,
    etag: row.etag,
    size: row.size,
    lastModified: new Date(row.updatedAt * 1000),
    rev: row.rev,
    data: () => (sqlite.prepare('SELECT vcard FROM cards WHERE id = ?').get(row.id) as { vcard: string }).vcard,
  }
}

function contactResource(contactId: number): string {
  return `contact-${contactId}.vcf`
}

/** The contact a resource name in Email Contacts stands for, if it has that form */
function contactIdOf(resource: string): number | null {
  const match = /^contact-(\d+)\.vcf$/.exec(resource)
  return match ? parseInt(match[1]!, 10) : null
}

function contactMember(row: ContactRow): Member {
  const vcard = contactVCard(row)
  return {
    resource: contactResource(row.id),
    etag: `c-${hash(vcard).slice(0, 24)}`,
    size: Buffer.byteLength(vcard),
    lastModified: new Date(row.createdAt * 1000),
    rev: row.rev,
    data: () => vcard,
  }
}

// ---------------------------------------------------------------------------
// Address books
// ---------------------------------------------------------------------------

export function listBooks(): AddressBook[] {
  return sqlite.prepare('SELECT id, slug, name, description FROM address_books ORDER BY id').all() as AddressBook[]
}

export function getBook(slug: string): AddressBook | null {
  return (sqlite.prepare('SELECT id, slug, name, description FROM address_books WHERE slug = ?').get(slug) as AddressBook | undefined) ?? null
}

export function isFixedBook(book: AddressBook): boolean {
  return book.id === ADDRESS_BOOK_DEFAULT || book.id === ADDRESS_BOOK_EMAIL
}

export function createBook(slug: string, name: string, description: string | null): AddressBook {
  db.insert(addressBooks).values({ slug, name, description }).run()
  return getBook(slug)!
}

export function updateBook(book: AddressBook, changes: { name?: string; description?: string | null }): void {
  if (Object.keys(changes).length === 0) return
  db.update(addressBooks).set(changes).where(eq(addressBooks.id, book.id)).run()
}

export function deleteBook(book: AddressBook): void {
  sqlite.transaction(() => {
    const rows = sqlite.prepare('SELECT resource FROM cards WHERE address_book_id = ?').all(book.id) as { resource: string }[]
    for (const row of rows) deleteMember(book, row.resource)
    db.delete(addressBooks).where(eq(addressBooks.id, book.id)).run()
  })()
}

export function countMembers(book: AddressBook): number {
  let count = (sqlite.prepare('SELECT COUNT(*) AS n FROM cards WHERE address_book_id = ?').get(book.id) as { n: number }).n
  if (book.id === ADDRESS_BOOK_EMAIL) {
    count += (sqlite.prepare(`SELECT COUNT(*) AS n FROM contacts c WHERE ${CONTACT_VISIBLE}`).get() as { n: number }).n
  }
  return count
}

/**
 * Changes whenever the address book's contents do. Clients that don't use
 * sync tokens compare this to decide whether to look at the cards at all.
 */
export function collectionTag(book: AddressBook): string {
  const parts = [
    sqlite.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(rev), 0) AS rev FROM cards WHERE address_book_id = ?').get(book.id),
  ]
  if (book.id === ADDRESS_BOOK_EMAIL) {
    parts.push(sqlite.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(rev), 0) AS rev FROM contacts').get())
  }
  return (parts as { n: number; rev: number }[]).map(p => `${p.n}-${p.rev}`).join('-')
}

// ---------------------------------------------------------------------------
// Reading cards
// ---------------------------------------------------------------------------

export function listMembers(book: AddressBook): Member[] {
  const rows = sqlite.prepare(`SELECT ${CARD_COLUMNS} FROM cards WHERE address_book_id = ? ORDER BY id`).all(book.id) as CardRow[]
  const members = rows.map(cardMember)
  if (book.id === ADDRESS_BOOK_EMAIL) {
    const contactRows = sqlite.prepare(`SELECT ${CONTACT_COLUMNS} FROM contacts c WHERE ${CONTACT_VISIBLE} ORDER BY c.id`).all() as ContactRow[]
    members.push(...contactRows.map(contactMember))
  }
  return members
}

export function getMember(book: AddressBook, resource: string): Member | null {
  const row = sqlite.prepare(`SELECT ${CARD_COLUMNS} FROM cards WHERE address_book_id = ? AND resource = ?`).get(book.id, resource) as CardRow | undefined
  if (row) return cardMember(row)

  const contactId = book.id === ADDRESS_BOOK_EMAIL ? contactIdOf(resource) : null
  if (contactId === null) return null
  const contact = sqlite.prepare(`SELECT ${CONTACT_COLUMNS} FROM contacts c WHERE c.id = ? AND ${CONTACT_VISIBLE}`).get(contactId) as ContactRow | undefined
  return contact ? contactMember(contact) : null
}

// ---------------------------------------------------------------------------
// Tying cards to mail contacts
// ---------------------------------------------------------------------------

interface LinkContact {
  id: number
  email: string
  name: string | null
  cardId: number | null
  isMe: number
  hidden: number
}

function contactInUse(contactId: number): boolean {
  return !!sqlite.prepare(`
    SELECT 1 WHERE EXISTS (SELECT 1 FROM emails WHERE sender_id = @id)
      OR EXISTS (SELECT 1 FROM email_contacts WHERE contact_id = @id)
      OR EXISTS (SELECT 1 FROM email_thread_contacts WHERE contact_id = @id)
      OR EXISTS (SELECT 1 FROM email_threads WHERE creator_id = @id)
      OR EXISTS (SELECT 1 FROM drafts WHERE sender_id = @id)
  `).get({ id: contactId })
}

/** Another card that lists this address, to take a contact over when its card lets go */
function otherCardListing(email: string, exceptCardId: number): { id: number; fn: string | null } | null {
  const pattern = `%${email.replace(/[\\%_]/g, ch => `\\${ch}`)}%`
  const candidates = sqlite.prepare(`
    SELECT id, fn, vcard FROM cards WHERE id != ? AND vcard LIKE ? ESCAPE '\\' ORDER BY address_book_id, id
  `).all(exceptCardId, pattern) as { id: number; fn: string | null; vcard: string }[]

  for (const candidate of candidates) {
    const properties = parseVCard(candidate.vcard)
    if (properties && cardEmails(properties).includes(email.toLowerCase())) return candidate
  }
  return null
}

/**
 * A contact's card no longer lists it (or is going away). Hand it to another
 * card that lists the address; failing that it goes back to being a plain
 * mail contact, or is dropped if mail never used it.
 */
function releaseContact(contact: LinkContact, hide: boolean): void {
  const other = contact.cardId === null ? null : otherCardListing(contact.email, contact.cardId)
  if (other) {
    db.update(contacts)
      .set({ cardId: other.id, name: other.fn ?? contact.name })
      .where(eq(contacts.id, contact.id))
      .run()
    return
  }

  if (!contact.isMe && !contactInUse(contact.id)) {
    db.delete(contacts).where(eq(contacts.id, contact.id)).run()
    return
  }

  db.update(contacts)
    .set(hide ? { cardId: null, hiddenFromAddressBook: true } : { cardId: null })
    .where(eq(contacts.id, contact.id))
    .run()
}

const LINK_COLUMNS = 'id, email, name, card_id AS cardId, is_me AS isMe, hidden_from_address_book AS hidden'

function linkCard(cardId: number, emails: string[], name: string | null): void {
  const linked = sqlite.prepare(`SELECT ${LINK_COLUMNS} FROM contacts WHERE card_id = ?`).all(cardId) as LinkContact[]
  for (const contact of linked) {
    if (!emails.includes(contact.email.toLowerCase())) releaseContact(contact, false)
  }

  for (const email of emails) {
    const contact = sqlite.prepare(`SELECT ${LINK_COLUMNS} FROM contacts WHERE lower(email) = ?`).get(email) as LinkContact | undefined
    if (!contact) {
      db.insert(contacts).values({ email, name, cardId }).run()
      continue
    }
    // The user's own addresses keep the name they send mail under, and an
    // address already on another card stays with that card
    if (contact.isMe) continue
    if (contact.cardId !== null && contact.cardId !== cardId) continue

    const newName = name ?? contact.name
    if (contact.cardId === cardId && contact.name === newName) continue
    db.update(contacts).set({ cardId, name: newName }).where(eq(contacts.id, contact.id)).run()
  }
}

// ---------------------------------------------------------------------------
// Writing cards
// ---------------------------------------------------------------------------

/** Store a vCard at a resource name, replacing whatever is there */
export function putCard(book: AddressBook, resource: string, vcard: string): { created: boolean; etag: string } {
  const properties = parseVCard(vcard)
  if (!properties) throw new CardError('invalid')

  const uid = cardUid(properties) ?? resource.replace(/\.vcf$/i, '')
  const fn = cardName(properties)
  const etag = hash(vcard)

  return sqlite.transaction(() => {
    const clash = sqlite.prepare('SELECT resource FROM cards WHERE address_book_id = ? AND uid = ? AND resource != ?')
      .get(book.id, uid, resource) as { resource: string } | undefined
    if (clash) throw new CardError('uid-conflict', clash.resource)

    const existing = sqlite.prepare('SELECT id FROM cards WHERE address_book_id = ? AND resource = ?')
      .get(book.id, resource) as { id: number } | undefined

    let cardId: number
    if (existing) {
      cardId = existing.id
      db.update(cards).set({ uid, vcard, etag, fn, updatedAt: new Date() }).where(eq(cards.id, cardId)).run()
    } else {
      cardId = db.insert(cards).values({ addressBookId: book.id, resource, uid, vcard, etag, fn })
        .returning({ id: cards.id }).get().id
    }

    linkCard(cardId, cardEmails(properties), fn)
    return { created: !existing, etag }
  })()
}

export interface ImportResult {
  /** Cards found in the file */
  total: number
  added: number
  updated: number
  unchanged: number
  /** Not valid vCards */
  skipped: number
}

/**
 * Add every card in a .vcf file to an address book. A card whose UID is
 * already in the book replaces that card, so a file can be imported again
 * without making duplicates.
 */
export function importCards(book: AddressBook, text: string): ImportResult {
  const result: ImportResult = { total: 0, added: 0, updated: 0, unchanged: 0, skipped: 0 }
  const byUid = sqlite.prepare('SELECT resource, etag FROM cards WHERE address_book_id = ? AND uid = ?')

  sqlite.transaction(() => {
    for (const raw of splitVCards(text)) {
      result.total++
      const card = prepareImportedCard(raw, hash)
      const uid = card && cardUid(parseVCard(card)!)
      if (!card || !uid) {
        result.skipped++
        continue
      }

      const existing = byUid.get(book.id, uid) as { resource: string; etag: string } | undefined
      if (existing?.etag === hash(card)) {
        result.unchanged++
        continue
      }
      putCard(book, existing?.resource ?? `${randomUUID()}.vcf`, card)
      if (existing) result.updated++
      else result.added++
    }
  })()
  return result
}

/** Remove a card. In Email Contacts this is remembered, so the contact doesn't reappear. */
export function deleteMember(book: AddressBook, resource: string): boolean {
  return sqlite.transaction(() => {
    const inEmailBook = book.id === ADDRESS_BOOK_EMAIL
    const card = sqlite.prepare('SELECT id FROM cards WHERE address_book_id = ? AND resource = ?')
      .get(book.id, resource) as { id: number } | undefined
    const contactId = inEmailBook ? contactIdOf(resource) : null

    if (!card && (contactId === null || !getMember(book, resource))) return false

    if (card) {
      const linked = sqlite.prepare(`SELECT ${LINK_COLUMNS} FROM contacts WHERE card_id = ?`).all(card.id) as LinkContact[]
      for (const contact of linked) releaseContact(contact, inEmailBook)
      db.delete(cards).where(eq(cards.id, card.id)).run()
    }

    // The contact this resource name stands for would otherwise show up
    // again under the same name
    if (contactId !== null) {
      const contact = sqlite.prepare(`SELECT ${LINK_COLUMNS} FROM contacts WHERE id = ?`).get(contactId) as LinkContact | undefined
      if (contact && contact.cardId === null && !contact.isMe && !contact.hidden) {
        if (contactInUse(contact.id)) {
          db.update(contacts).set({ hiddenFromAddressBook: true }).where(eq(contacts.id, contact.id)).run()
        } else {
          db.delete(contacts).where(eq(contacts.id, contact.id)).run()
        }
      }
    }
    return true
  })()
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

export interface SyncResult {
  changed: Member[]
  removed: string[]
  /** Where the next sync starts */
  token: number
  truncated: boolean
}

/** The current point in the change sequence */
export function currentToken(): number {
  return (sqlite.prepare('SELECT seq FROM sync_state WHERE id = 1').get() as { seq: number }).seq
}

/**
 * What changed in an address book after `since` (0: everything in it), oldest
 * change first. Returns null when `since` can't be resumed from: deletions
 * older than it have been pruned, or it comes from another database.
 */
export function syncChanges(book: AddressBook, since: number, limit?: number): SyncResult | null {
  return sqlite.transaction((): SyncResult | null => {
    const state = sqlite.prepare('SELECT seq, tombstone_floor AS floor FROM sync_state WHERE id = 1').get() as { seq: number; floor: number }
    if (since > state.seq || (since > 0 && since < state.floor)) return null

    const inEmailBook = book.id === ADDRESS_BOOK_EMAIL
    const cardExists = sqlite.prepare('SELECT 1 FROM cards WHERE address_book_id = ? AND resource = ?')
    const changes: { rev: number; member?: Member; removed?: string }[] = []

    const cardRows = sqlite.prepare(`SELECT ${CARD_COLUMNS} FROM cards WHERE address_book_id = ? AND rev > ?`).all(book.id, since) as CardRow[]
    for (const row of cardRows) changes.push({ rev: row.rev, member: cardMember(row) })

    if (inEmailBook) {
      const visible = sqlite.prepare(`SELECT ${CONTACT_COLUMNS} FROM contacts c WHERE c.rev > ? AND ${CONTACT_VISIBLE}`).all(since) as ContactRow[]
      for (const row of visible) changes.push({ rev: row.rev, member: contactMember(row) })
    }

    // Nothing has been removed from a client that has nothing yet
    if (since > 0) {
      const present = new Set(changes.map(change => change.member!.resource))
      const addRemoved = (rev: number, resource: string) => {
        if (present.has(resource) || cardExists.get(book.id, resource)) return
        present.add(resource)
        changes.push({ rev, removed: resource })
      }

      const prefix = `${book.id}/`
      const deletedCards = sqlite.prepare(`
        SELECT entity_id AS entityId, rev FROM tombstones
        WHERE entity = 'cards' AND rev > ? AND substr(entity_id, 1, ?) = ? ORDER BY rev DESC
      `).all(since, prefix.length, prefix) as { entityId: string; rev: number }[]
      for (const row of deletedCards) addRemoved(row.rev, row.entityId.slice(prefix.length))

      if (inEmailBook) {
        // Contacts that changed and are no longer shown: taken by a card, hidden, or now an identity
        const gone = sqlite.prepare(`SELECT c.id, c.rev FROM contacts c WHERE c.rev > ? AND NOT (${CONTACT_VISIBLE})`).all(since) as { id: number; rev: number }[]
        for (const row of gone) addRemoved(row.rev, contactResource(row.id))

        const deletedContacts = sqlite.prepare(`
          SELECT entity_id AS entityId, rev FROM tombstones WHERE entity = 'contacts' AND rev > ? ORDER BY rev DESC
        `).all(since) as { entityId: string; rev: number }[]
        for (const row of deletedContacts) addRemoved(row.rev, contactResource(parseInt(row.entityId, 10)))
      }
    }

    changes.sort((a, b) => a.rev - b.rev)
    const pageSize = limit === undefined ? changes.length : Math.max(1, limit)
    const truncated = changes.length > pageSize
    const page = truncated ? changes.slice(0, pageSize) : changes

    return {
      changed: page.filter(change => change.member).map(change => change.member!),
      removed: page.filter(change => change.removed).map(change => change.removed!),
      token: truncated ? page[page.length - 1]!.rev : state.seq,
      truncated,
    }
  })()
}
