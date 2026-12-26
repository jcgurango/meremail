/**
 * Calendar storage for the CalDAV server: calendars and the iCalendar
 * objects in them. Scheduling (who gets told about a change) is in
 * ./scheduling; nothing here sends anything.
 */
import { createHash, randomUUID } from 'crypto'
import { eq } from 'drizzle-orm'
import { db, sqlite, calendars, calendarObjects, CALENDAR_DEFAULT } from '@meremail/shared'
import { parseCalendar, describeObject, splitForImport } from './ical'
import type { Member, SyncResult } from './store'

export interface Calendar {
  id: number
  slug: string
  name: string
  description: string | null
  color: string | null
  position: number
  timezone: string | null
  /** Component types it holds, e.g. ['VEVENT', 'VTODO'] */
  components: string[]
}

/** A calendar object as listed in a calendar */
export interface CalendarMember extends Member {
  component: string
  /** Unix seconds; null if unknown or unbounded */
  firstStart: number | null
  lastEnd: number | null
}

export class CalendarError extends Error {
  constructor(public code: 'invalid' | 'unsupported-component' | 'uid-conflict', public conflictingResource?: string) {
    super(code)
  }
}

interface CalendarRow extends Omit<Calendar, 'components'> {
  components: string
}

interface ObjectRow {
  id: number
  resource: string
  etag: string
  size: number
  updatedAt: number
  rev: number
  component: string
  firstStart: number | null
  lastEnd: number | null
}

const CALENDAR_COLUMNS = 'id, slug, name, description, color, position, timezone, components'
const OBJECT_COLUMNS = `id, resource, etag, length(CAST(ical AS BLOB)) AS size, updated_at AS updatedAt, rev,
  component, first_start AS firstStart, last_end AS lastEnd`

export function hash(text: string): string {
  return createHash('sha1').update(text).digest('hex')
}

function toCalendar(row: CalendarRow): Calendar {
  return { ...row, components: row.components.split(',').filter(Boolean) }
}

function toMember(row: ObjectRow): CalendarMember {
  return {
    resource: row.resource,
    etag: row.etag,
    size: row.size,
    lastModified: new Date(row.updatedAt * 1000),
    rev: row.rev,
    component: row.component,
    firstStart: row.firstStart,
    lastEnd: row.lastEnd,
    data: () => (sqlite.prepare('SELECT ical FROM calendar_objects WHERE id = ?').get(row.id) as { ical: string }).ical,
  }
}

// ---------------------------------------------------------------------------
// Calendars
// ---------------------------------------------------------------------------

export function listCalendars(): Calendar[] {
  return (sqlite.prepare(`SELECT ${CALENDAR_COLUMNS} FROM calendars ORDER BY position, id`).all() as CalendarRow[]).map(toCalendar)
}

export function getCalendar(slug: string): Calendar | null {
  const row = sqlite.prepare(`SELECT ${CALENDAR_COLUMNS} FROM calendars WHERE slug = ?`).get(slug) as CalendarRow | undefined
  return row ? toCalendar(row) : null
}

export function defaultCalendar(): Calendar {
  const row = sqlite.prepare(`SELECT ${CALENDAR_COLUMNS} FROM calendars WHERE id = ?`).get(CALENDAR_DEFAULT) as CalendarRow
  return toCalendar(row)
}

export function isFixedCalendar(calendar: Calendar): boolean {
  return calendar.id === CALENDAR_DEFAULT
}

export interface CalendarChanges {
  name?: string
  description?: string | null
  color?: string | null
  position?: number
  timezone?: string | null
  components?: string[]
}

export function createCalendar(slug: string, values: CalendarChanges): Calendar {
  db.insert(calendars).values({
    slug,
    name: values.name || slug,
    description: values.description ?? null,
    color: values.color ?? null,
    position: values.position ?? 0,
    timezone: values.timezone ?? null,
    ...(values.components?.length ? { components: values.components.join(',') } : {}),
  }).run()
  return getCalendar(slug)!
}

export function updateCalendar(calendar: Calendar, changes: CalendarChanges): void {
  const { components, ...rest } = changes
  const values = { ...rest, ...(components ? { components: components.join(',') } : {}) }
  if (Object.keys(values).length === 0) return
  db.update(calendars).set(values).where(eq(calendars.id, calendar.id)).run()
}

/** Remove a calendar and everything in it. Tells nobody: see scheduling for deletions that do. */
export function deleteCalendar(calendar: Calendar): void {
  sqlite.transaction(() => {
    db.delete(calendarObjects).where(eq(calendarObjects.calendarId, calendar.id)).run()
    db.delete(calendars).where(eq(calendars.id, calendar.id)).run()
  })()
}

export function countObjects(calendar: Calendar): number {
  return (sqlite.prepare('SELECT COUNT(*) AS n FROM calendar_objects WHERE calendar_id = ?').get(calendar.id) as { n: number }).n
}

/** Changes whenever the calendar's contents do */
export function calendarTag(calendar: Calendar): string {
  const row = sqlite.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(rev), 0) AS rev FROM calendar_objects WHERE calendar_id = ?')
    .get(calendar.id) as { n: number; rev: number }
  return `${row.n}-${row.rev}`
}

// ---------------------------------------------------------------------------
// Objects
// ---------------------------------------------------------------------------

export function listObjects(calendar: Calendar): CalendarMember[] {
  const rows = sqlite.prepare(`SELECT ${OBJECT_COLUMNS} FROM calendar_objects WHERE calendar_id = ? ORDER BY id`).all(calendar.id) as ObjectRow[]
  return rows.map(toMember)
}

export function getObject(calendar: Calendar, resource: string): CalendarMember | null {
  const row = sqlite.prepare(`SELECT ${OBJECT_COLUMNS} FROM calendar_objects WHERE calendar_id = ? AND resource = ?`)
    .get(calendar.id, resource) as ObjectRow | undefined
  return row ? toMember(row) : null
}

export interface StoredObject {
  calendar: Calendar
  resource: string
  ical: string
}

/** The object for an event UID, wherever it is; the default calendar is looked in first */
export function findByUid(uid: string): StoredObject | null {
  const row = sqlite.prepare(`
    SELECT o.resource, o.ical, c.slug FROM calendar_objects o JOIN calendars c ON c.id = o.calendar_id
    WHERE o.uid = ? ORDER BY o.calendar_id = ${CALENDAR_DEFAULT} DESC, o.id LIMIT 1
  `).get(uid) as { resource: string; ical: string; slug: string } | undefined
  return row ? { calendar: getCalendar(row.slug)!, resource: row.resource, ical: row.ical } : null
}

/** The same event held in another calendar, if there is one (an event being moved exists in both for a moment) */
export function findInOtherCalendar(uid: string, calendar: Calendar): string | null {
  const row = sqlite.prepare('SELECT ical FROM calendar_objects WHERE uid = ? AND calendar_id != ? LIMIT 1')
    .get(uid, calendar.id) as { ical: string } | undefined
  return row?.ical ?? null
}

/** A resource name for a new object with this UID */
export function resourceFor(calendar: Calendar, uid: string): string {
  const safe = uid.replace(/[^A-Za-z0-9._@-]/g, '_').slice(0, 200)
  const name = `${safe || randomUUID()}.ics`
  return getObject(calendar, name) ? `${randomUUID()}.ics` : name
}

/** Store an iCalendar object at a resource name, replacing whatever is there */
export function storeObject(calendar: Calendar, resource: string, ical: string): { created: boolean; etag: string } {
  const parsed = parseCalendar(ical)
  const info = parsed && describeObject(parsed)
  if (!info) throw new CalendarError('invalid')
  if (!calendar.components.includes(info.component)) throw new CalendarError('unsupported-component')
  const etag = hash(ical)

  return sqlite.transaction(() => {
    const clash = sqlite.prepare('SELECT resource FROM calendar_objects WHERE calendar_id = ? AND uid = ? AND resource != ?')
      .get(calendar.id, info.uid, resource) as { resource: string } | undefined
    if (clash) throw new CalendarError('uid-conflict', clash.resource)

    const existing = sqlite.prepare('SELECT id FROM calendar_objects WHERE calendar_id = ? AND resource = ?')
      .get(calendar.id, resource) as { id: number } | undefined
    const values = { uid: info.uid, ical, etag, component: info.component, firstStart: info.firstStart, lastEnd: info.lastEnd }

    if (existing) {
      db.update(calendarObjects).set({ ...values, updatedAt: new Date() }).where(eq(calendarObjects.id, existing.id)).run()
    } else {
      db.insert(calendarObjects).values({ calendarId: calendar.id, resource, ...values }).run()
    }
    return { created: !existing, etag }
  })()
}

export function deleteObject(calendar: Calendar, resource: string): boolean {
  const result = sqlite.prepare('DELETE FROM calendar_objects WHERE calendar_id = ? AND resource = ?').run(calendar.id, resource)
  return result.changes > 0
}

/**
 * What changed in a calendar after `since` (0: everything in it), oldest
 * change first. Null when `since` can't be resumed from. Tokens are points
 * in the global change sequence, as for address books.
 */
export function syncObjects(calendar: Calendar, since: number, limit?: number): SyncResult | null {
  return sqlite.transaction((): SyncResult | null => {
    const state = sqlite.prepare('SELECT seq, tombstone_floor AS floor FROM sync_state WHERE id = 1').get() as { seq: number; floor: number }
    if (since > state.seq || (since > 0 && since < state.floor)) return null

    const changes: { rev: number; member?: Member; removed?: string }[] = []
    const rows = sqlite.prepare(`SELECT ${OBJECT_COLUMNS} FROM calendar_objects WHERE calendar_id = ? AND rev > ?`).all(calendar.id, since) as ObjectRow[]
    for (const row of rows) changes.push({ rev: row.rev, member: toMember(row) })

    if (since > 0) {
      const present = new Set(rows.map(row => row.resource))
      const exists = sqlite.prepare('SELECT 1 FROM calendar_objects WHERE calendar_id = ? AND resource = ?')
      const prefix = `${calendar.id}/`
      const deleted = sqlite.prepare(`
        SELECT entity_id AS entityId, rev FROM tombstones
        WHERE entity = 'calendar_objects' AND rev > ? AND substr(entity_id, 1, ?) = ? ORDER BY rev DESC
      `).all(since, prefix.length, prefix) as { entityId: string; rev: number }[]
      for (const row of deleted) {
        const resource = row.entityId.slice(prefix.length)
        // Deleted and created again since: it is reported as changed, or was never gone
        if (present.has(resource) || exists.get(calendar.id, resource)) continue
        present.add(resource)
        changes.push({ rev: row.rev, removed: resource })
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

// ---------------------------------------------------------------------------
// Importing .ics files
// ---------------------------------------------------------------------------

export interface CalendarImportResult {
  /** Events and tasks found in the file */
  total: number
  added: number
  updated: number
  unchanged: number
  /** Of a kind the calendar doesn't hold, or not readable */
  skipped: number
}

/**
 * Add every event in a .ics file to a calendar. An event whose UID is already
 * in the calendar replaces it, so a file can be imported again. Nothing is
 * sent to anyone: imported events are history being moved, not new invitations.
 * Returns null if the file isn't iCalendar.
 */
export function importCalendar(calendar: Calendar, source: string): CalendarImportResult | null {
  const objects = splitForImport(source, hash)
  if (!objects) return null

  const result: CalendarImportResult = { total: objects.length, added: 0, updated: 0, unchanged: 0, skipped: 0 }
  const byUid = sqlite.prepare('SELECT resource, etag FROM calendar_objects WHERE calendar_id = ? AND uid = ?')

  sqlite.transaction(() => {
    for (const object of objects) {
      const existing = byUid.get(calendar.id, object.uid) as { resource: string; etag: string } | undefined
      if (existing?.etag === hash(object.ical)) {
        result.unchanged++
        continue
      }
      try {
        storeObject(calendar, existing?.resource ?? `${randomUUID()}.ics`, object.ical)
      } catch (error) {
        if (!(error instanceof CalendarError)) throw error
        result.skipped++
        continue
      }
      if (existing) result.updated++
      else result.added++
    }
  })()
  return result
}
