import { sqliteTable, text, integer, uniqueIndex, index } from 'drizzle-orm/sqlite-core'

// The calendar that invitations from mail are added to. Fixed, like the system folders.
export const CALENDAR_DEFAULT = 1

export const calendars = sqliteTable('calendars', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  // URL segment under /dav/calendars/
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description'),
  // As set by a client, e.g. "#3366CCFF"
  color: text('color'),
  position: integer('position').notNull().default(0),
  // A VCALENDAR holding the VTIMEZONE a client chose for the calendar
  timezone: text('timezone'),
  // Component types the calendar holds, comma separated (VEVENT,VTODO)
  components: text('components').notNull().default('VEVENT,VTODO'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
})

// One iCalendar object: an event (with any overridden occurrences) or a task
export const calendarObjects = sqliteTable('calendar_objects', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  calendarId: integer('calendar_id').notNull().references(() => calendars.id),
  // Last URL segment, chosen by the client (e.g. "<uuid>.ics")
  resource: text('resource').notNull(),
  uid: text('uid').notNull(),
  ical: text('ical').notNull(),
  etag: text('etag').notNull(),
  component: text('component').notNull(),
  // When the first occurrence starts and the last one ends, for time-range
  // queries. Unix seconds; null means unknown or unbounded on that side.
  firstStart: integer('first_start'),
  lastEnd: integer('last_end'),
  // Change revision from the global sequence - bumped by triggers
  rev: integer('rev').notNull().default(0),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex('idx_calendar_objects_resource').on(table.calendarId, table.resource),
  index('idx_calendar_objects_uid').on(table.uid),
  index('idx_calendar_objects_rev').on(table.rev),
])

export type SchedulingMethod = 'REQUEST' | 'REPLY' | 'CANCEL'

// Invitations, replies and cancellations waiting to be mailed (iMIP).
// Rows are removed once sent.
export const schedulingOutbox = sqliteTable('scheduling_outbox', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  method: text('method').$type<SchedulingMethod>().notNull(),
  // The identity it is sent from
  senderEmail: text('sender_email').notNull(),
  senderName: text('sender_name'),
  recipientEmail: text('recipient_email').notNull(),
  recipientName: text('recipient_name'),
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  ical: text('ical').notNull(),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  nextAttemptAt: integer('next_attempt_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
})
