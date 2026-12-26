import { sqliteTable, text, integer, uniqueIndex, index } from 'drizzle-orm/sqlite-core'

// Fixed address books, referenced by number (like the system folders)
export const ADDRESS_BOOK_DEFAULT = 1
/**
 * "Email Contacts": every address seen in mail. A contacts row with no card
 * appears here as a generated name + email card; cards saved into this book
 * by a device are stored like any other.
 */
export const ADDRESS_BOOK_EMAIL = 2

export const addressBooks = sqliteTable('address_books', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  // URL segment under /dav/addressbooks/
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
})

// One vCard, stored exactly as the device sent it
export const cards = sqliteTable('cards', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  addressBookId: integer('address_book_id').notNull().references(() => addressBooks.id),
  // Last URL segment, chosen by the client (e.g. "<uuid>.vcf")
  resource: text('resource').notNull(),
  uid: text('uid').notNull(),
  vcard: text('vcard').notNull(),
  etag: text('etag').notNull(),
  // Formatted name, copied out of the vCard
  fn: text('fn'),
  // Change revision from the global sequence - bumped by triggers
  rev: integer('rev').notNull().default(0),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex('idx_cards_book_resource').on(table.addressBookId, table.resource),
  index('idx_cards_book_uid').on(table.addressBookId, table.uid),
  index('idx_cards_rev').on(table.rev),
])
