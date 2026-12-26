/**
 * iCalendar handling for the calendar server, on top of ical.js: reading the
 * few things the server needs from an object (UID, when it happens, who is
 * invited), and reading and writing the scheduling messages (iTIP, RFC 5546)
 * that travel by mail.
 *
 * Everything here is synchronous and works on parsed components; nothing
 * touches the database.
 */
import ICAL from 'ical.js'
import type { EmailInvite, InvitePartstat } from '@meremail/shared'

export type Component = InstanceType<typeof ICAL.Component>
type Property = InstanceType<typeof ICAL.Property>
type Time = InstanceType<typeof ICAL.Time>

const PRODID = '-//MereMail//CalDAV//EN'
const MAIN_COMPONENTS = ['vevent', 'vtodo', 'vjournal']

// How many occurrences of a recurring event are walked before giving up and
// treating it as going on forever
const MAX_OCCURRENCES = 5000

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/** Every VCALENDAR in the text (a file may hold several), or null if it doesn't parse */
export function parseCalendars(text: string): Component[] | null {
  let parsed: unknown
  try {
    parsed = ICAL.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null

  // One component is ['vcalendar', props, subcomponents]; several come as a list of those
  const roots = (typeof parsed[0] === 'string' ? [parsed] : parsed) as unknown[]
  const calendars: Component[] = []
  for (const root of roots) {
    const calendar = new ICAL.Component(root as ConstructorParameters<typeof ICAL.Component>[0])
    if (calendar.name !== 'vcalendar') return null
    // Times are resolved against these definitions, so register them before anything is read
    for (const zone of calendar.getAllSubcomponents('vtimezone')) {
      try {
        ICAL.TimezoneService.register(zone)
      } catch {
        // A broken definition; times in that zone fall back to the system's zone database
      }
    }
    calendars.push(calendar)
  }
  return calendars
}

/** The single VCALENDAR in the text, or null */
export function parseCalendar(text: string): Component | null {
  const calendars = parseCalendars(text)
  return calendars?.length === 1 ? calendars[0]! : null
}

export function serialize(calendar: Component): string {
  return calendar.toString() + '\r\n'
}

function clone(component: Component): Component {
  return new ICAL.Component(JSON.parse(JSON.stringify(component.toJSON())))
}

/** The events (or tasks) of a calendar object: everything except time zone definitions */
export function mainComponents(calendar: Component): Component[] {
  return calendar.getAllSubcomponents().filter(c => MAIN_COMPONENTS.includes(c.name))
}

function events(calendar: Component): Component[] {
  return calendar.getAllSubcomponents('vevent')
}

function text(component: Component, name: string): string | null {
  const value = component.getFirstPropertyValue(name)
  return value === null || value === undefined ? null : String(value).trim() || null
}

function sequence(component: Component): number {
  const value = Number(component.getFirstPropertyValue('sequence') ?? 0)
  return Number.isFinite(value) ? value : 0
}

// ---------------------------------------------------------------------------
// Times
// ---------------------------------------------------------------------------

/** A wall-clock time in a named zone as UTC milliseconds, using the system's zone database */
function wallTimeToMs(time: Time, tzid: string): number | null {
  let format: Intl.DateTimeFormat
  try {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: tzid, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    })
  } catch {
    return null
  }
  const wall = Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second)
  const offsetAt = (at: number) => {
    const parts: Record<string, number> = {}
    for (const part of format.formatToParts(new Date(at))) parts[part.type] = parseInt(part.value, 10)
    return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!) - at
  }
  // Two passes settle on the right offset either side of a clock change
  const first = wall - offsetAt(wall)
  return wall - offsetAt(first)
}

/**
 * A time as UTC milliseconds. `tzid` is the TZID the property carried: if the
 * object didn't define that zone, the system's definition is used. Floating
 * times and dates are read as UTC.
 */
function timeToMs(time: Time, tzid: string | null): number {
  if (!time.isDate && tzid && (!time.zone || time.zone.tzid === 'floating')) {
    const resolved = wallTimeToMs(time, tzid)
    if (resolved !== null) return resolved
  }
  return time.toUnixTime() * 1000
}

function isTime(value: unknown): value is Time {
  return typeof value === 'object' && value !== null && typeof (value as Time).toUnixTime === 'function'
}

function propertyTime(component: Component, name: string): { time: Time; tzid: string | null; ms: number } | null {
  const property = component.getFirstProperty(name)
  const value = property?.getFirstValue()
  if (!property || !isTime(value)) return null
  const tzid = (property.getParameter('tzid') as string | undefined) ?? null
  return { time: value, tzid, ms: timeToMs(value, tzid) }
}

function durationMs(component: Component): number {
  const start = propertyTime(component, 'dtstart')
  if (!start) return 0
  const end = propertyTime(component, 'dtend') ?? propertyTime(component, 'due')
  if (end) return Math.max(0, end.ms - start.ms)
  const duration = component.getFirstPropertyValue('duration') as { toSeconds?: () => number } | null
  if (duration?.toSeconds) return Math.max(0, duration.toSeconds() * 1000)
  // An all-day event with no end lasts the day
  return start.time.isDate ? 24 * 60 * 60 * 1000 : 0
}

/** Identifies one occurrence of a recurring event; '' is the event as a whole */
function recurrenceKey(component: Component): string {
  const id = propertyTime(component, 'recurrence-id')
  return id ? String(id.ms) : ''
}

function isRecurring(component: Component): boolean {
  return component.hasProperty('rrule') || component.hasProperty('rdate')
}

/** Start times of a recurring component's occurrences, in order. Stops when `visit` returns false. */
function eachOccurrence(component: Component, visit: (startMs: number) => boolean): 'done' | 'stopped' | 'too-many' {
  const start = propertyTime(component, 'dtstart')
  if (!start) return 'done'
  const iterator = new ICAL.Event(component).iterator()
  for (let i = 0; i < MAX_OCCURRENCES; i++) {
    const next = iterator.next()
    if (!next) return 'done'
    if (!visit(timeToMs(next, start.tzid))) return 'stopped'
  }
  return 'too-many'
}

export interface ObjectInfo {
  uid: string
  /** VEVENT, VTODO or VJOURNAL */
  component: string
  /** Unix seconds; null if unknown or unbounded */
  firstStart: number | null
  lastEnd: number | null
}

/**
 * Check that a calendar holds one calendar object as CalDAV defines it (one
 * kind of component, one UID) and say what it is and when it happens.
 */
export function describeObject(calendar: Component): ObjectInfo | null {
  const components = mainComponents(calendar)
  if (components.length === 0) return null
  const kind = components[0]!.name
  const uid = text(components[0]!, 'uid')
  if (!uid) return null
  if (components.some(c => c.name !== kind || text(c, 'uid') !== uid)) return null

  let firstStart: number | null = null
  let lastEnd: number | null = null
  let unbounded = false

  if (kind === 'vevent') {
    try {
      for (const component of components) {
        const start = propertyTime(component, 'dtstart')
        if (!start) continue
        const length = durationMs(component)
        firstStart = firstStart === null ? start.ms : Math.min(firstStart, start.ms)
        let end = start.ms + length

        if (isRecurring(component)) {
          const rules = component.getAllProperties('rrule').map(p => p.getFirstValue() as { isFinite?: () => boolean })
          if (rules.some(rule => !rule.isFinite?.())) {
            unbounded = true
          } else if (eachOccurrence(component, ms => { end = Math.max(end, ms + length); return true }) === 'too-many') {
            unbounded = true
          }
        }
        lastEnd = lastEnd === null ? end : Math.max(lastEnd, end)
      }
    } catch {
      // A recurrence rule ical.js can't walk: don't claim to know when it ends
      unbounded = true
    }
  }

  return {
    uid,
    component: kind.toUpperCase(),
    firstStart: firstStart === null ? null : Math.floor(firstStart / 1000),
    lastEnd: unbounded || lastEnd === null ? null : Math.ceil(lastEnd / 1000),
  }
}

/**
 * Whether any occurrence overlaps a time range (either end may be open).
 * Errs on the side of yes when a recurrence can't be walked to the end.
 */
export function occursIn(calendar: Component, startMs: number | null, endMs: number | null): boolean {
  const overlaps = (start: number, length: number) =>
    (endMs === null || start < endMs) && (startMs === null || start + length > startMs || (length === 0 && start >= startMs))

  const components = events(calendar)
  const overridden = new Set(components.map(recurrenceKey).filter(Boolean))

  for (const component of components) {
    const start = propertyTime(component, 'dtstart')
    if (!start) continue
    const length = durationMs(component)

    if (!isRecurring(component)) {
      if (overlaps(start.ms, length)) return true
      continue
    }

    let found = false
    let outcome: string
    try {
      outcome = eachOccurrence(component, ms => {
        if (endMs !== null && ms >= endMs) return false
        if (!overridden.has(String(ms)) && overlaps(ms, length)) {
          found = true
          return false
        }
        return true
      })
    } catch {
      return true
    }
    if (found || outcome === 'too-many') return true
  }
  return false
}

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

export interface Party {
  email: string
  name: string | null
  partstat: string
  /** SERVER unless the client asked to do its own scheduling for this person */
  scheduleAgent: string
  sentBy: string | null
  property: Property
}

function mailAddress(value: unknown): string {
  return String(value ?? '').replace(/^mailto:/i, '').trim().toLowerCase()
}

function party(property: Property): Party {
  const param = (name: string) => (property.getParameter(name) as string | undefined) ?? null
  return {
    email: mailAddress(property.getFirstValue()),
    name: param('cn')?.trim() || null,
    partstat: (param('partstat') ?? 'NEEDS-ACTION').toUpperCase(),
    scheduleAgent: (param('schedule-agent') ?? 'SERVER').toUpperCase(),
    sentBy: param('sent-by') ? mailAddress(param('sent-by')) : null,
    property,
  }
}

export function organizerOf(component: Component): Party | null {
  const property = component.getFirstProperty('organizer')
  const result = property && party(property)
  return result?.email ? result : null
}

export function attendeesOf(component: Component): Party[] {
  return component.getAllProperties('attendee').map(party).filter(p => p.email)
}

/** The component that speaks for the whole object: the master event, else the first occurrence */
export function leadComponent(calendar: Component): Component | null {
  const components = mainComponents(calendar)
  return components.find(c => !c.hasProperty('recurrence-id')) ?? components[0] ?? null
}

export interface Roles {
  organizer: Party | null
  /** Everyone invited, across all occurrences, once each */
  attendees: Party[]
  /** The user's own attendee entry, if they are invited */
  me: Party | null
  iAmOrganizer: boolean
}

export function rolesIn(calendar: Component, myAddresses: Set<string>): Roles {
  const lead = leadComponent(calendar)
  const organizer = lead ? organizerOf(lead) : null
  const attendees = new Map<string, Party>()
  for (const component of mainComponents(calendar)) {
    for (const attendee of attendeesOf(component)) {
      if (!attendees.has(attendee.email)) attendees.set(attendee.email, attendee)
    }
  }
  const all = [...attendees.values()]
  return {
    organizer,
    attendees: all,
    me: all.find(a => myAddresses.has(a.email)) ?? null,
    iAmOrganizer: !!organizer && myAddresses.has(organizer.email),
  }
}

/**
 * Set one attendee's answer, on one occurrence (by key) or on every component
 * that invites them. Returns whether anything changed.
 */
export function setPartstat(calendar: Component, email: string, partstat: string, onlyKey?: string): boolean {
  let changed = false
  for (const component of mainComponents(calendar)) {
    if (onlyKey !== undefined && recurrenceKey(component) !== onlyKey) continue
    for (const attendee of attendeesOf(component)) {
      if (attendee.email !== email) continue
      if (attendee.partstat !== partstat) changed = true
      attendee.property.setParameter('partstat', partstat)
      attendee.property.removeParameter('rsvp')
    }
  }
  return changed
}

/** One attendee's answer on each component that invites them, by occurrence key */
export function partstatsOf(calendar: Component, email: string): Map<string, string> {
  const result = new Map<string, string>()
  for (const component of mainComponents(calendar)) {
    const attendee = attendeesOf(component).find(a => a.email === email)
    if (attendee) result.set(recurrenceKey(component), attendee.partstat)
  }
  return result
}

export function isCancelled(calendar: Component): boolean {
  const lead = leadComponent(calendar)
  return !!lead && text(lead, 'status')?.toUpperCase() === 'CANCELLED'
}

/**
 * Everything about an object that attendees need to hear about when it
 * changes: when, where, what, and who is invited. Answers, alarms and
 * bookkeeping properties are left out.
 *
 * It is built from what the properties mean, not how they are written, so
 * that an app re-saving an event in its own style (an end time instead of a
 * duration, another spelling of the same zone) doesn't look like a change.
 */
export function schedulingSignature(calendar: Component): string {
  const times = (component: Component, name: string) =>
    component.getAllProperties(name).flatMap(property => {
      const tzid = (property.getParameter('tzid') as string | undefined) ?? null
      return property.getValues().filter(isTime).map(time => timeToMs(time, tzid))
    }).sort()
  const words = (component: Component, name: string) => (text(component, name) ?? '').replace(/\s+/g, ' ')

  return JSON.stringify(
    mainComponents(calendar)
      .map(component => {
        const start = propertyTime(component, 'dtstart')
        return {
          key: recurrenceKey(component),
          start: start?.ms ?? null,
          allDay: !!start?.time.isDate,
          length: durationMs(component),
          rules: component.getAllProperties('rrule')
            .map(rule => String(rule.getFirstValue()).toUpperCase().split(';').sort().join(';')).sort(),
          extra: times(component, 'rdate'),
          except: times(component, 'exdate'),
          summary: words(component, 'summary'),
          location: words(component, 'location'),
          description: words(component, 'description'),
          status: words(component, 'status').toUpperCase(),
          attendees: attendeesOf(component).map(a => a.email).sort(),
        }
      })
      .sort((a, b) => a.key.localeCompare(b.key)),
  )
}

// ---------------------------------------------------------------------------
// Scheduling messages
// ---------------------------------------------------------------------------

function newCalendar(method: string, source: Component): Component {
  const calendar = new ICAL.Component(['vcalendar', [], []])
  calendar.addPropertyWithValue('prodid', PRODID)
  calendar.addPropertyWithValue('version', '2.0')
  calendar.addPropertyWithValue('method', method)
  for (const zone of source.getAllSubcomponents('vtimezone')) calendar.addSubcomponent(clone(zone))
  return calendar
}

function stamp(component: Component): void {
  component.updatePropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(), true))
}

function copyProperties(from: Component, to: Component, names: string[]): void {
  for (const name of names) {
    for (const property of from.getAllProperties(name)) {
      to.addProperty(new ICAL.Property(JSON.parse(JSON.stringify(property.toJSON()))))
    }
  }
}

/** A copy of an ORGANIZER or ATTENDEE without the parameters that are only for the server */
function cleanParty(property: Property): Property {
  const copy = new ICAL.Property(JSON.parse(JSON.stringify(property.toJSON())))
  for (const name of ['schedule-agent', 'schedule-status', 'schedule-force-send']) copy.removeParameter(name)
  return copy
}

/** The invitation (or update) sent to attendees: the whole object, minus what is private to the organiser */
export function buildRequest(calendar: Component): string {
  const message = clone(calendar)
  message.removeAllProperties('method')
  message.addPropertyWithValue('method', 'REQUEST')
  for (const component of mainComponents(message)) {
    component.removeAllSubcomponents('valarm')
    stamp(component)
    for (const name of ['organizer', 'attendee']) {
      for (const property of component.getAllProperties(name)) {
        for (const parameter of ['schedule-agent', 'schedule-status', 'schedule-force-send']) property.removeParameter(parameter)
      }
    }
  }
  return serialize(message)
}

/** Tells the given attendees the event is off (or that they are no longer invited) */
export function buildCancel(calendar: Component, attendees: Party[]): string {
  const message = newCalendar('CANCEL', calendar)
  const all = events(calendar)
  const master = all.find(c => !c.hasProperty('recurrence-id'))
  // Cancelling the master cancels every occurrence
  for (const source of master ? [master] : all) {
    const component = new ICAL.Component('vevent')
    copyProperties(source, component, ['uid', 'recurrence-id', 'dtstart', 'dtend', 'duration', 'summary'])
    component.addPropertyWithValue('sequence', sequence(source) + 1)
    component.addPropertyWithValue('status', 'CANCELLED')
    const organizer = source.getFirstProperty('organizer')
    if (organizer) component.addProperty(cleanParty(organizer))
    for (const attendee of attendees) component.addProperty(cleanParty(attendee.property))
    stamp(component)
    message.addSubcomponent(component)
  }
  return serialize(message)
}

/** One attendee's answer to the organiser, for every occurrence that invites them (or one, by key) */
export function buildReply(calendar: Component, email: string, onlyKey?: string): string | null {
  const message = newCalendar('REPLY', calendar)
  for (const source of events(calendar)) {
    if (onlyKey !== undefined && recurrenceKey(source) !== onlyKey) continue
    const me = attendeesOf(source).find(a => a.email === email)
    if (!me) continue

    const component = new ICAL.Component('vevent')
    copyProperties(source, component, ['uid', 'recurrence-id', 'dtstart', 'dtend', 'duration', 'summary', 'sequence'])
    const organizer = source.getFirstProperty('organizer')
    if (organizer) component.addProperty(cleanParty(organizer))
    const attendee = cleanParty(me.property)
    for (const name of ['rsvp', 'role', 'cutype']) attendee.removeParameter(name)
    component.addProperty(attendee)
    stamp(component)
    message.addSubcomponent(component)
  }
  return events(message).length > 0 ? serialize(message) : null
}

/** The scheduling method of a message from mail, if it is one the server handles */
export function messageMethod(calendar: Component): EmailInvite['method'] | null {
  const method = text(calendar, 'method')?.toUpperCase()
  if (events(calendar).length === 0) return null
  return method === 'REQUEST' || method === 'CANCEL' || method === 'REPLY' ? method : null
}

/** The UID a scheduling message is about */
export function messageUid(calendar: Component): string | null {
  const first = events(calendar)[0]
  return first ? text(first, 'uid') : null
}

/**
 * Bring a stored event up to date with an invitation from its organiser.
 * `stored` is null for an event not seen before. Returns the calendar to
 * store, or null if the message is older than what is stored.
 */
export function mergeRequest(stored: Component | null, incoming: Component, myAddresses: Set<string>): Component | null {
  const storedByKey = new Map((stored ? events(stored) : []).map(c => [recurrenceKey(c), c]))
  const storedMaster = storedByKey.get('')

  // An answer already given stands, unless the organiser changed the event (a higher SEQUENCE)
  const keepAnswer = (component: Component) => {
    const before = storedByKey.get(recurrenceKey(component)) ?? storedMaster
    if (!before || sequence(component) !== sequence(before)) return
    for (const attendee of attendeesOf(component)) {
      if (!myAddresses.has(attendee.email) || attendee.partstat !== 'NEEDS-ACTION') continue
      const answered = attendeesOf(before).find(a => a.email === attendee.email)
      if (answered && answered.partstat !== 'NEEDS-ACTION') {
        attendee.property.setParameter('partstat', answered.partstat)
        attendee.property.removeParameter('rsvp')
      }
    }
  }

  const result = clone(incoming)
  result.removeAllProperties('method')
  const incomingEvents = events(result)
  const incomingMaster = incomingEvents.find(c => !c.hasProperty('recurrence-id'))

  if (incomingMaster || !stored) {
    // The whole event: it replaces whatever is stored
    if (incomingMaster && storedMaster && sequence(incomingMaster) < sequence(storedMaster)) return null
    incomingEvents.forEach(keepAnswer)
    return result
  }

  // Only some occurrences: put them into the stored event
  const merged = clone(stored)
  const zones = new Set(merged.getAllSubcomponents('vtimezone').map(z => text(z, 'tzid')))
  for (const zone of result.getAllSubcomponents('vtimezone')) {
    if (!zones.has(text(zone, 'tzid'))) merged.addSubcomponent(zone)
  }
  let changed = false
  for (const component of incomingEvents) {
    const key = recurrenceKey(component)
    const before = events(merged).find(c => recurrenceKey(c) === key)
    if (before && sequence(component) < sequence(before)) continue
    keepAnswer(component)
    if (before) merged.removeSubcomponent(before)
    merged.addSubcomponent(component)
    changed = true
  }
  return changed ? merged : null
}

/**
 * Apply a cancellation from the organiser. Returns 'delete' when the whole
 * event is off, the changed calendar when only some occurrences are, or null
 * if nothing stored matches.
 */
export function applyCancel(stored: Component, incoming: Component): Component | 'delete' | null {
  const result = clone(stored)
  let changed = false

  for (const cancelled of events(incoming)) {
    const key = recurrenceKey(cancelled)
    if (key === '') return 'delete'

    const override = events(result).find(c => recurrenceKey(c) === key)
    if (override) {
      result.removeSubcomponent(override)
      changed = true
    }
    const master = events(result).find(c => !c.hasProperty('recurrence-id'))
    const id = cancelled.getFirstProperty('recurrence-id')
    if (master && id) {
      const exdate = JSON.parse(JSON.stringify(id.toJSON()))
      exdate[0] = 'exdate'
      delete exdate[1].range
      master.addProperty(new ICAL.Property(exdate))
      changed = true
    }
  }

  if (events(result).length === 0) return 'delete'
  return changed ? result : null
}

/**
 * Record an attendee's answer on the organiser's copy of the event. Only the
 * attendee the reply came from is touched. Returns whether anything changed.
 */
export function applyReply(stored: Component, reply: Component, fromEmail: string): boolean {
  let changed = false
  for (const answer of events(reply)) {
    const attendee = attendeesOf(answer)[0]
    if (!attendee) continue
    // The reply must come from the attendee it speaks for
    if (attendee.email !== fromEmail && attendee.sentBy !== fromEmail) continue

    const key = recurrenceKey(answer)
    const target = events(stored).find(c => recurrenceKey(c) === key)
    if (!target) continue

    for (const invited of attendeesOf(target)) {
      if (invited.email !== attendee.email) continue
      if (invited.partstat !== attendee.partstat) changed = true
      invited.property.setParameter('partstat', attendee.partstat)
      invited.property.removeParameter('rsvp')
    }
    // Answering the whole event answers the occurrences that have their own entry too
    if (key === '') {
      for (const other of events(stored)) {
        if (other === target) continue
        for (const invited of attendeesOf(other)) {
          if (invited.email !== attendee.email || invited.partstat === attendee.partstat) continue
          invited.property.setParameter('partstat', attendee.partstat)
          invited.property.removeParameter('rsvp')
          changed = true
        }
      }
    }
  }
  return changed
}

/** Which occurrences a message is about: undefined for the whole event, else the one occurrence's key */
export function messageOccurrence(calendar: Component): string | undefined {
  const all = events(calendar)
  if (all.length !== 1) return undefined
  const key = recurrenceKey(all[0]!)
  return key === '' ? undefined : key
}

// ---------------------------------------------------------------------------
// Describing an event
// ---------------------------------------------------------------------------

const PARTSTATS: InvitePartstat[] = ['NEEDS-ACTION', 'ACCEPTED', 'TENTATIVE', 'DECLINED']

/** What the mail view shows about the invitation an email carries */
export function inviteSummary(calendar: Component, method: EmailInvite['method'], myAddresses: Set<string>): EmailInvite | null {
  const lead = leadComponent(calendar)
  const uid = lead && text(lead, 'uid')
  if (!lead || !uid) return null

  const start = propertyTime(lead, 'dtstart')
  const organizer = organizerOf(lead)
  const attendees = attendeesOf(lead)
  const me = method === 'REQUEST' && !(organizer && myAddresses.has(organizer.email))
    ? attendees.find(a => myAddresses.has(a.email)) ?? null
    : null
  const replier = method === 'REPLY' ? attendees[0] ?? null : null

  return {
    uid,
    method,
    summary: text(lead, 'summary'),
    location: text(lead, 'location'),
    start: start ? start.ms : null,
    end: start ? start.ms + durationMs(lead) : null,
    allDay: !!start?.time.isDate,
    recurring: isRecurring(lead),
    organizer: organizer && { name: organizer.name, email: organizer.email },
    attendee: me?.email ?? null,
    partstat: me ? (PARTSTATS.includes(me.partstat as InvitePartstat) ? (me.partstat as InvitePartstat) : 'NEEDS-ACTION') : null,
    reply: replier && { name: replier.name, email: replier.email, partstat: replier.partstat },
  }
}

/** A few plain-text lines about an event, for the body of a scheduling email */
export function describeEvent(calendar: Component): { summary: string; lines: string[] } {
  const lead = leadComponent(calendar)
  const summary = (lead && text(lead, 'summary')) || 'Untitled event'
  const lines: string[] = []
  const start = lead && propertyTime(lead, 'dtstart')

  if (lead && start) {
    // Shown as written in the event: the wall-clock time and the zone it is in
    const wall = new Date(Date.UTC(start.time.year, start.time.month - 1, start.time.day, start.time.hour, start.time.minute))
    const when = new Intl.DateTimeFormat('en-GB', {
      weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
      ...(start.time.isDate ? {} : { hour: '2-digit', minute: '2-digit' }),
    }).format(wall)
    const zone = start.time.isDate ? '' : ` (${start.tzid ?? (start.time.zone?.tzid === 'UTC' ? 'UTC' : 'local time')})`
    lines.push(`When: ${when}${zone}${isRecurring(lead) ? ', repeating' : ''}`)
  }
  const location = lead && text(lead, 'location')
  if (location) lines.push(`Where: ${location}`)
  const organizer = lead && organizerOf(lead)
  if (organizer) lines.push(`Organiser: ${organizer.name ? `${organizer.name} <${organizer.email}>` : organizer.email}`)
  return { summary, lines }
}

// ---------------------------------------------------------------------------
// Importing .ics files
// ---------------------------------------------------------------------------

export interface ImportedObject {
  uid: string
  component: string
  ical: string
}

/**
 * Split a .ics file into calendar objects, one per UID (an event together
 * with its changed occurrences), each carrying the time zones it uses.
 * Components without a UID get one derived from their content.
 */
export function splitForImport(source: string, hashOf: (text: string) => string): ImportedObject[] | null {
  const calendars = parseCalendars(source)
  if (!calendars) return null
  const objects: ImportedObject[] = []

  for (const calendar of calendars) {
    const zones = new Map(calendar.getAllSubcomponents('vtimezone').map(z => [text(z, 'tzid'), z]))
    const groups = new Map<string, Component[]>()

    for (const component of mainComponents(calendar)) {
      let uid = text(component, 'uid')
      if (!uid) {
        uid = `import-${hashOf(component.toString())}`
        component.addPropertyWithValue('uid', uid)
      }
      groups.set(uid, [...(groups.get(uid) ?? []), component])
    }

    for (const [uid, members] of groups) {
      const kind = members[0]!.name
      const kept = members.filter(c => c.name === kind)
      const object = new ICAL.Component(['vcalendar', [], []])
      object.addPropertyWithValue('version', '2.0')
      object.addPropertyWithValue('prodid', text(calendar, 'prodid') ?? PRODID)

      const used = new Set<string>()
      for (const component of kept) {
        for (const property of component.getAllProperties()) {
          const tzid = property.getParameter('tzid')
          if (typeof tzid === 'string') used.add(tzid)
        }
      }
      for (const tzid of used) {
        const zone = zones.get(tzid)
        if (zone) object.addSubcomponent(clone(zone))
      }
      for (const component of kept) object.addSubcomponent(clone(component))
      objects.push({ uid, component: kind.toUpperCase(), ical: serialize(object) })
    }
  }
  return objects
}
