/**
 * Calendars as DAV collections (CalDAV, RFC 4791), with the scheduling
 * collections RFC 6638 asks for. Storage is in ./calendar-store; what gets
 * mailed when an event changes is in ./scheduling.
 */
import { sqlite } from '@meremail/shared'
import { DAV, CAL, CS, APPLE, is, elements, children, child, esc, tag } from './xml'
import type { XmlElement, QName } from './xml'
import {
  listCalendars, getCalendar, isFixedCalendar, createCalendar, updateCalendar, deleteCalendar, calendarTag,
  listObjects, getObject, storeObject, deleteObject, syncObjects, findInOtherCalendar, CalendarError,
} from './calendar-store'
import type { Calendar, CalendarMember, CalendarChanges } from './calendar-store'
import { parseCalendar, describeObject, mainComponents, occursIn } from './ical'
import { onClientChange } from './scheduling'
import { currentToken } from './store'
import { readLimit } from './carddav'
import { DavFailure } from './collection'
import type { DavCollection, DavHome, PropEntry, PropChange } from './collection'

const HOME = '/dav/calendars/'
export const SCHEDULE_INBOX = `${HOME}inbox/`
export const SCHEDULE_OUTBOX = `${HOME}outbox/`
const RESERVED = ['inbox', 'outbox']
const MAX_OBJECT_BYTES = 10 * 1024 * 1024

const q = (ns: string, local: string): QName => ({ ns, local })

const REPORTS = [q(CAL, 'calendar-multiget'), q(CAL, 'calendar-query'), q(DAV, 'sync-collection')]
  .map(report => `<d:supported-report><d:report>${tag(report)}</d:report></d:supported-report>`).join('')

// ---------------------------------------------------------------------------
// calendar-query filters
// ---------------------------------------------------------------------------

/** "20270105T090000Z" as milliseconds */
function parseUtc(value: string | null): number | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value ?? '')
  if (!match) return null
  const [, year, month, day, hour, minute, second] = match.map(Number)
  return Date.UTC(year!, month! - 1, day!, hour!, minute!, second!)
}

function textMatches(condition: XmlElement, value: string): boolean {
  const result = value.toLowerCase().includes((condition.textContent ?? '').toLowerCase())
  return condition.getAttribute('negate-condition') === 'yes' ? !result : result
}

/** One <comp-filter name="VEVENT"> (or VTODO) against a calendar object */
function componentMatches(filter: XmlElement, member: CalendarMember): boolean {
  const absent = !!child(filter, CAL, 'is-not-defined')
  if (member.component !== (filter.getAttribute('name') ?? '').toUpperCase()) return absent
  if (absent) return false

  const range = child(filter, CAL, 'time-range')
  const propFilters = children(filter, CAL, 'prop-filter')
  if (!range && propFilters.length === 0) return true

  const start = range ? parseUtc(range.getAttribute('start')) : null
  const end = range ? parseUtc(range.getAttribute('end')) : null
  if (range && member.component === 'VEVENT') {
    // The stored bounds rule most objects out without parsing them
    if (end !== null && member.firstStart !== null && member.firstStart * 1000 >= end) return false
    if (start !== null && member.lastEnd !== null && member.lastEnd * 1000 < start) return false
  }

  const calendar = parseCalendar(member.data())
  if (!calendar) return false
  if (range && member.component === 'VEVENT' && !occursIn(calendar, start, end)) return false

  return propFilters.every(propFilter => {
    const name = (propFilter.getAttribute('name') ?? '').toLowerCase()
    const values = mainComponents(calendar).flatMap(c => c.getAllProperties(name)).map(p => String(p.getFirstValue() ?? ''))
    if (child(propFilter, CAL, 'is-not-defined')) return values.length === 0
    const match = child(propFilter, CAL, 'text-match')
    return match ? values.some(value => textMatches(match, value)) : values.length > 0
  })
}

function filterMatches(filter: XmlElement | null, member: CalendarMember): boolean {
  // The outer comp-filter is always VCALENDAR; the ones inside it say what is wanted
  const outer = filter && child(filter, CAL, 'comp-filter')
  const inner = outer ? children(outer, CAL, 'comp-filter') : []
  return inner.every(componentFilter => componentMatches(componentFilter, member))
}

// ---------------------------------------------------------------------------
// Calendar properties
// ---------------------------------------------------------------------------

function componentSet(components: string[]): string {
  return components.map(name => `<cal:comp name="${esc(name)}"/>`).join('')
}

/** Calendar settings out of the properties of a MKCALENDAR, MKCOL or PROPPATCH */
function readCalendarProps(changes: PropChange[], creating: boolean) {
  const values: CalendarChanges = {}
  const accepted: QName[] = []
  const refused: QName[] = []
  let types: XmlElement | null = null

  for (const { name, element, remove } of changes) {
    const text = (element.textContent ?? '').trim()
    if (is(element, DAV, 'displayname')) {
      // A calendar must keep a name
      if (remove || !text) { refused.push(name); continue }
      values.name = text
    } else if (is(element, CAL, 'calendar-description')) {
      values.description = remove ? null : text || null
    } else if (is(element, APPLE, 'calendar-color')) {
      values.color = remove ? null : text || null
    } else if (is(element, APPLE, 'calendar-order')) {
      const position = parseInt(text, 10)
      values.position = remove || !Number.isFinite(position) ? 0 : position
    } else if (is(element, CAL, 'calendar-timezone')) {
      values.timezone = remove ? null : text || null
    } else if (is(element, CAL, 'schedule-calendar-transp')) {
      // Accepted and ignored: every calendar counts towards being busy
    } else if (creating && is(element, CAL, 'supported-calendar-component-set')) {
      const components = children(element, CAL, 'comp').map(c => (c.getAttribute('name') ?? '').toUpperCase())
        .filter(c => ['VEVENT', 'VTODO', 'VJOURNAL'].includes(c))
      if (components.length > 0) values.components = components
    } else if (creating && is(element, DAV, 'resourcetype')) {
      types = element
      continue
    } else {
      refused.push(name)
      continue
    }
    accepted.push(name)
  }
  return { values, accepted, refused, types }
}

// ---------------------------------------------------------------------------
// The collections
// ---------------------------------------------------------------------------

function eventUid(ical: string): string | null {
  const parsed = parseCalendar(ical)
  return (parsed && describeObject(parsed)?.uid) || null
}

function calendarCollection(calendar: Calendar): DavCollection {
  const href = `${HOME}${encodeURIComponent(calendar.slug)}/`

  const failure = (error: unknown): never => {
    if (!(error instanceof CalendarError)) throw error
    if (error.code === 'uid-conflict') {
      const other = href + encodeURIComponent(error.conflictingResource!)
      throw new DavFailure(409, `<cal:no-uid-conflict><d:href>${esc(other)}</d:href></cal:no-uid-conflict>`)
    }
    if (error.code === 'unsupported-component') throw new DavFailure(403, '<cal:supported-calendar-component/>')
    throw new DavFailure(403, '<cal:valid-calendar-data/>')
  }

  // Scheduling mail is best effort: the event is saved even if working out
  // who to tell goes wrong
  const notify = (before: string | null, after: string | null) => {
    try {
      onClientChange(before, after)
    } catch (error) {
      console.error('[CalDAV] Scheduling failed:', error)
    }
  }

  return {
    href,
    dataProp: q(CAL, 'calendar-data'),
    contentType: member => `text/calendar; charset=utf-8; component=${(member as CalendarMember).component}`,
    maxBytes: MAX_OBJECT_BYTES,

    props() {
      const entries: PropEntry[] = [
        [q(DAV, 'resourcetype'), '<d:collection/><cal:calendar/>'],
        [q(DAV, 'displayname'), esc(calendar.name)],
        [q(DAV, 'supported-report-set'), REPORTS],
        [q(CS, 'getctag'), esc(calendarTag(calendar))],
        [q(CAL, 'supported-calendar-component-set'), componentSet(calendar.components)],
        [q(CAL, 'supported-calendar-data'), '<cal:calendar-data content-type="text/calendar" version="2.0"/>'],
        [q(CAL, 'max-resource-size'), String(MAX_OBJECT_BYTES)],
        [q(CAL, 'schedule-calendar-transp'), '<cal:opaque/>'],
        [q(APPLE, 'calendar-order'), String(calendar.position)],
      ]
      if (calendar.description) entries.push([q(CAL, 'calendar-description'), esc(calendar.description)])
      if (calendar.color) entries.push([q(APPLE, 'calendar-color'), esc(calendar.color)])
      if (calendar.timezone) entries.push([q(CAL, 'calendar-timezone'), esc(calendar.timezone)])
      return entries
    },

    list: () => listObjects(calendar),
    get: resource => getObject(calendar, resource),
    // An event moved between calendars is created in one and deleted from the
    // other. Its copy elsewhere stands in for "before" or "after", so that
    // attendees aren't invited again or told it is cancelled.
    put(resource, body) {
      return sqlite.transaction(() => {
        let before = getObject(calendar, resource)?.data() ?? null
        let etag: string
        try {
          etag = storeObject(calendar, resource, body).etag
        } catch (error) {
          return failure(error)
        }
        const uid = eventUid(body)
        if (before === null && uid) before = findInOtherCalendar(uid, calendar)
        notify(before, body)
        return etag
      })()
    },
    remove(resource) {
      sqlite.transaction(() => {
        const before = getObject(calendar, resource)?.data() ?? null
        if (!deleteObject(calendar, resource)) return
        const uid = before && eventUid(before)
        notify(before, uid ? findInOtherCalendar(uid, calendar) : null)
      })()
    },
    sync: (since, limit) => syncObjects(calendar, since, limit),

    isMultiget: root => is(root, CAL, 'calendar-multiget'),
    query(root) {
      if (!is(root, CAL, 'calendar-query')) return null
      const filter = child(root, CAL, 'filter')
      return { matches: member => filterMatches(filter, member as CalendarMember), limit: readLimit(root, CAL) }
    },
    // Objects are always returned whole; clients cope, and it keeps recurring events intact
    select: data => data,

    proppatch(changes) {
      const { values, accepted, refused } = readCalendarProps(changes, false)
      return { accepted, refused, apply: () => updateCalendar(calendar, values) }
    },

    destroy() {
      if (isFixedCalendar(calendar)) return false
      deleteCalendar(calendar)
      return true
    },
  }
}

/**
 * The scheduling inbox and outbox. Clients expect them to exist, but with
 * the server doing the scheduling nothing is ever put in them.
 */
function schedulingCollection(href: string, type: string, name: string): DavCollection {
  const refuse = (): never => { throw new DavFailure(403, '', 'Nothing can be stored here') }
  return {
    href,
    dataProp: q(CAL, 'calendar-data'),
    contentType: () => 'text/calendar; charset=utf-8',
    maxBytes: MAX_OBJECT_BYTES,
    props: () => [
      [q(DAV, 'resourcetype'), `<d:collection/><cal:${type}/>`],
      [q(DAV, 'displayname'), name],
    ],
    list: () => [],
    get: () => null,
    put: refuse,
    remove: refuse,
    sync: () => ({ changed: [], removed: [], token: currentToken(), truncated: false }),
    isMultiget: root => is(root, CAL, 'calendar-multiget'),
    query: root => (is(root, CAL, 'calendar-query') ? { matches: () => false } : null),
    select: data => data,
    proppatch: changes => ({ accepted: [], refused: changes.map(change => change.name), apply: () => {} }),
    destroy: () => false,
  }
}

const inbox = () => schedulingCollection(SCHEDULE_INBOX, 'schedule-inbox', 'Inbox')
const outbox = () => schedulingCollection(SCHEDULE_OUTBOX, 'schedule-outbox', 'Outbox')

export const calendarHome: DavHome = {
  href: HOME,
  displayName: 'Calendars',
  collections: () => [...listCalendars().map(calendarCollection), inbox(), outbox()],
  find(slug) {
    if (slug === 'inbox') return inbox()
    if (slug === 'outbox') return outbox()
    const calendar = getCalendar(slug)
    return calendar ? calendarCollection(calendar) : null
  },
  create(slug, prop) {
    if (RESERVED.includes(slug)) throw new DavFailure(403, '', 'That name is reserved')
    const changes = (prop ? elements(prop) : []).map(element => ({
      name: { ns: element.namespaceURI ?? '', local: element.localName ?? '' },
      element,
      remove: false,
    }))
    const { values, types } = readCalendarProps(changes, true)
    if (types && !child(types, CAL, 'calendar')) throw new DavFailure(403, '<d:valid-resourcetype/>')
    createCalendar(slug, values)
  },
}
