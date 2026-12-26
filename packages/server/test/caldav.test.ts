import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { Hono } from 'hono'
import { rmSync } from 'fs'
import { randomUUID } from 'crypto'
import { sqlite } from '@meremail/shared'
import type { EmailInvite, ChangesResponse } from '@meremail/shared'
import { setupDatabase, receive, action, ME } from './helpers'
import { davRoutes } from '../src/dav/routes'
import { calendarsRoutes } from '../src/routes/calendars'
import { processInviteEmail, processSchedulingOutbox } from '../src/dav/scheduling'
import { applyActions } from '../src/sync/actions'
import { changes as feedChanges } from '../src/sync/feed'

// The repo's .env may carry real credentials; the tests use their own
process.env.AUTH_USERNAME = 'admin'
delete process.env.AUTH_PASSWORD
delete process.env.DAV_PASSWORD

const app = new Hono()
app.route('/dav', davRoutes)
app.route('/api/calendars', calendarsRoutes)

const CAL = '/dav/calendars/default/'
const NS = 'xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:A="http://apple.com/ns/ical/"'

async function dav(method: string, path: string, options: { body?: string; headers?: Record<string, string> } = {}) {
  const res = await app.request(path, { method, body: options.body, headers: options.headers })
  return { status: res.status, text: await res.text(), headers: res.headers }
}

function propfind(path: string, props: string, depth = '0') {
  return dav('PROPFIND', path, { headers: { Depth: depth }, body: `<propfind ${NS}><prop>${props}</prop></propfind>` })
}

function responses(xml: string): { href: string; status: string; xml: string }[] {
  return [...xml.matchAll(/<d:response>(.*?)<\/d:response>/gs)].map(match => ({
    href: /<d:href>(.*?)<\/d:href>/.exec(match[1]!)![1]!,
    status: /<d:status>HTTP\/1\.1 (\d+)/.exec(match[1]!)![1]!,
    xml: match[1]!,
  }))
}

interface EventOptions {
  uid: string
  summary?: string
  start?: string
  end?: string
  /** Extra VEVENT lines */
  lines?: string[]
  method?: string
  sequence?: number
  /** Extra components, after the event */
  more?: string[]
}

function event({ uid, summary = 'Meeting', start = '20300105T100000Z', end = '20300105T110000Z', lines = [], method, sequence = 0, more = [] }: EventOptions): string {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN',
    ...(method ? [`METHOD:${method}`] : []),
    'BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20261201T000000Z', `DTSTART:${start}`, `DTEND:${end}`,
    `SUMMARY:${summary}`, `SEQUENCE:${sequence}`, ...lines, 'END:VEVENT',
    ...more,
    'END:VCALENDAR', '',
  ].join('\r\n')
}

const organizer = (email: string, name = 'Organiser') => `ORGANIZER;CN=${name}:mailto:${email}`
const attendee = (email: string, partstat = 'NEEDS-ACTION', extra = '') =>
  `ATTENDEE;PARTSTAT=${partstat}${partstat === 'NEEDS-ACTION' ? ';RSVP=TRUE' : ''}${extra}:mailto:${email}`

function put(path: string, body: string, headers: Record<string, string> = {}) {
  return dav('PUT', path, { body, headers: { 'Content-Type': 'text/calendar; charset=utf-8', ...headers } })
}

async function stored(uid: string): Promise<string | null> {
  const row = sqlite.prepare('SELECT ical FROM calendar_objects WHERE uid = ?').get(uid) as { ical: string } | undefined
  return row?.ical ?? null
}

interface OutboxRow { method: string; to: string; from: string; subject: string; ical: string; body: string }

function outbox(): OutboxRow[] {
  return sqlite.prepare(`
    SELECT method, recipient_email AS "to", sender_email AS "from", subject, ical, body FROM scheduling_outbox ORDER BY id
  `).all() as OutboxRow[]
}

function clearOutbox(): void {
  sqlite.prepare('DELETE FROM scheduling_outbox').run()
}

/** Receive an email carrying a scheduling message, as IMAP delivery would */
async function receiveInvite(from: string, ics: string, overrides: Parameters<typeof receive>[0] = {}): Promise<number> {
  const content = Buffer.from(ics)
  const { id } = await receive({
    from: { email: from, name: from.split('@')[0] },
    attachments: [{ filename: `caldav-test-${randomUUID()}.ics`, contentType: 'text/calendar', size: content.length, content }],
    ...overrides,
  })
  processInviteEmail(id)
  return id
}

function inviteOf(emailId: number): EmailInvite | null {
  const row = sqlite.prepare('SELECT invite FROM emails WHERE id = ?').get(emailId) as { invite: string | null }
  return row.invite ? JSON.parse(row.invite) : null
}

async function query(filter: string): Promise<string[]> {
  const res = await dav('REPORT', CAL, {
    body: `<C:calendar-query ${NS}><prop><getetag/></prop><C:filter><C:comp-filter name="VCALENDAR">${filter}</C:comp-filter></C:filter></C:calendar-query>`,
  })
  expect(res.status).toBe(207)
  return responses(res.text).map(r => r.href.replace(CAL, '')).sort()
}

beforeAll(async () => {
  setupDatabase()
  // Makes me@example.com an identity
  await receive({ from: { email: 'someone@example.com', name: 'Someone' } })
})

afterAll(() => {
  // Attachments are written to the real data directory whatever the database
  const files = sqlite.prepare(`SELECT file_path AS path FROM attachments WHERE filename LIKE 'caldav-test-%'`).all() as { path: string }[]
  for (const file of files) rmSync(file.path, { force: true })
})

beforeEach(clearOutbox)

describe('discovery', () => {
  it('points clients at the calendars and names the user', async () => {
    const options = await dav('OPTIONS', '/dav/')
    expect(options.headers.get('DAV')).toContain('calendar-access')
    expect(options.headers.get('DAV')).toContain('calendar-auto-schedule')

    const principal = await propfind('/dav/principal/', '<C:calendar-home-set/><C:calendar-user-address-set/><C:schedule-inbox-URL/><C:schedule-outbox-URL/>')
    expect(principal.text).toContain('<cal:calendar-home-set><d:href>/dav/calendars/</d:href>')
    expect(principal.text).toContain(`<d:href>mailto:${ME.email}</d:href>`)
    expect(principal.text).toContain('<cal:schedule-inbox-URL><d:href>/dav/calendars/inbox/</d:href>')
    expect(principal.text).toContain('<cal:schedule-outbox-URL><d:href>/dav/calendars/outbox/</d:href>')

    const home = await propfind('/dav/calendars/', '<resourcetype/><displayname/><C:supported-calendar-component-set/><sync-token/>', '1')
    const calendars = responses(home.text).filter(r => r.xml.includes('<cal:calendar/>'))
    expect(calendars.map(c => c.href)).toEqual([CAL])
    expect(calendars[0]!.xml).toContain('<d:displayname>Calendar</d:displayname>')
    expect(calendars[0]!.xml).toContain('<cal:comp name="VEVENT"/>')
    expect(home.text).toContain('<cal:schedule-inbox/>')
    expect((await propfind('/dav/calendars/inbox/', '<resourcetype/>', '1')).status).toBe(207)
  })
})

describe('events', () => {
  it('stores, serves and deletes an event', async () => {
    const body = event({ uid: 'plain-1' })
    const created = await put(`${CAL}plain-1.ics`, body, { 'If-None-Match': '*' })
    expect(created.status).toBe(201)
    expect((await put(`${CAL}plain-1.ics`, body, { 'If-None-Match': '*' })).status).toBe(412)

    const got = await dav('GET', `${CAL}plain-1.ics`)
    expect(got.text).toBe(body)
    expect(got.headers.get('Content-Type')).toBe('text/calendar; charset=utf-8; component=VEVENT')
    expect(got.headers.get('ETag')).toBe(created.headers.get('ETag'))

    const multiget = await dav('REPORT', CAL, {
      body: `<C:calendar-multiget ${NS}><prop><getetag/><C:calendar-data/></prop><href>${CAL}plain-1.ics</href><href>${CAL}nope.ics</href></C:calendar-multiget>`,
    })
    const all = responses(multiget.text)
    expect(all.map(r => r.status)).toEqual(['200', '404'])
    expect(all[0]!.xml).toContain('SUMMARY:Meeting')

    expect((await dav('DELETE', `${CAL}plain-1.ics`, { headers: { 'If-Match': '"wrong"' } })).status).toBe(412)
    expect((await dav('DELETE', `${CAL}plain-1.ics`)).status).toBe(204)
    expect((await dav('GET', `${CAL}plain-1.ics`)).status).toBe(404)
    expect(outbox()).toEqual([])
  })

  it('refuses what is not a single calendar object', async () => {
    const invalid = await put(`${CAL}bad.ics`, 'BEGIN:VCALENDAR\r\nnonsense')
    expect(invalid.status).toBe(403)
    expect(invalid.text).toContain('valid-calendar-data')

    const twoUids = event({ uid: 'a', more: ['BEGIN:VEVENT', 'UID:b', 'DTSTART:20300101T000000Z', 'END:VEVENT'] })
    expect((await put(`${CAL}two.ics`, twoUids)).status).toBe(403)

    expect((await put(`${CAL}dup-1.ics`, event({ uid: 'dup' }))).status).toBe(201)
    const clash = await put(`${CAL}dup-2.ics`, event({ uid: 'dup' }))
    expect(clash.status).toBe(409)
    expect(clash.text).toContain(`<d:href>${CAL}dup-1.ics</d:href>`)
    await dav('DELETE', `${CAL}dup-1.ics`)
  })

  it('syncs incrementally', async () => {
    const sync = async (token = '') => {
      const res = await dav('REPORT', CAL, { body: `<sync-collection ${NS}><sync-token>${token}</sync-token><sync-level>1</sync-level><prop><getetag/></prop></sync-collection>` })
      const all = responses(res.text)
      return {
        token: /<d:sync-token>(.*?)<\/d:sync-token>/.exec(res.text)![1]!,
        changed: all.filter(r => r.status === '200').map(r => r.href),
        removed: all.filter(r => r.status === '404').map(r => r.href),
      }
    }
    const start = await sync()
    await put(`${CAL}s1.ics`, event({ uid: 's1' }))
    await put(`${CAL}s2.ics`, event({ uid: 's2' }))
    const added = await sync(start.token)
    expect(added).toMatchObject({ changed: [`${CAL}s1.ics`, `${CAL}s2.ics`], removed: [] })

    await dav('DELETE', `${CAL}s1.ics`)
    await put(`${CAL}s2.ics`, event({ uid: 's2', summary: 'Changed' }))
    expect(await sync(added.token)).toMatchObject({ changed: [`${CAL}s2.ics`], removed: [`${CAL}s1.ics`] })
    await dav('DELETE', `${CAL}s2.ics`)
  })
})

describe('time-range queries', () => {
  const range = (start: string, end?: string) =>
    `<C:comp-filter name="VEVENT"><C:time-range start="${start}"${end ? ` end="${end}"` : ''}/></C:comp-filter>`

  beforeAll(async () => {
    await put(`${CAL}once.ics`, event({ uid: 'once', start: '20300310T090000Z', end: '20300310T100000Z' }))
    await put(`${CAL}weekly.ics`, event({ uid: 'weekly', start: '20300107T090000Z', end: '20300107T100000Z', lines: ['RRULE:FREQ=WEEKLY'] }))
    await put(`${CAL}three.ics`, event({ uid: 'three', start: '20300101T090000Z', end: '20300101T100000Z', lines: ['RRULE:FREQ=DAILY;COUNT=3'] }))
    // A New York afternoon with no VTIMEZONE: 14:00 there is 19:00 UTC in January
    await put(`${CAL}zoned.ics`, event({ uid: 'zoned', start: '20300315T140000', end: '20300315T150000' })
      .replace('DTSTART:', 'DTSTART;TZID=America/New_York:').replace('DTEND:', 'DTEND;TZID=America/New_York:'))
    await put(`${CAL}allday.ics`, event({ uid: 'allday' }).replace(/DTSTART:.*/, 'DTSTART;VALUE=DATE:20300320').replace(/DTEND:.*\r\n/, ''))
    // The second Monday is moved a month later
    await put(`${CAL}moved.ics`, event({
      uid: 'moved', start: '20300603T090000Z', end: '20300603T100000Z', lines: ['RRULE:FREQ=WEEKLY;COUNT=2'],
      more: ['BEGIN:VEVENT', 'UID:moved', 'RECURRENCE-ID:20300610T090000Z', 'DTSTART:20300710T090000Z', 'DTEND:20300710T100000Z', 'SUMMARY:Moved', 'END:VEVENT'],
    }))
  })

  afterAll(async () => {
    for (const name of ['once', 'weekly', 'three', 'zoned', 'allday', 'moved']) await dav('DELETE', `${CAL}${name}.ics`)
  })

  it('finds what happens in a window', async () => {
    expect(await query(range('20300310T000000Z', '20300311T000000Z'))).toEqual(['once.ics'])
    expect(await query(range('20300311T000000Z', '20300312T000000Z'))).toEqual(['weekly.ics'])
    // Daily for three days from 1 Jan: over by the 4th
    expect(await query(range('20300102T000000Z', '20300103T000000Z'))).toEqual(['three.ics'])
    expect(await query(range('20300104T000000Z', '20300105T000000Z'))).toEqual([])
    expect(await query(range('20300320T000000Z', '20300321T000000Z'))).toEqual(['allday.ics'])
  })

  it('resolves a zone the event names but does not define', async () => {
    // 14:00 in New York on 15 March 2030 (daylight time) is 18:00 UTC
    expect(await query(range('20300315T180000Z', '20300315T183000Z'))).toEqual(['zoned.ics'])
    expect(await query(range('20300315T140000Z', '20300315T150000Z'))).toEqual([])
  })

  it('follows an occurrence that was moved', async () => {
    // 10 June is a Monday, so the weekly event is there; the moved occurrence is not
    expect(await query(range('20300610T000000Z', '20300611T000000Z'))).toEqual(['weekly.ics'])
    expect(await query(range('20300710T000000Z', '20300711T000000Z'))).toEqual(['moved.ics'])
  })

  it('returns everything still to come when only a start is given', async () => {
    expect(await query(range('20300601T000000Z'))).toEqual(['moved.ics', 'weekly.ics'])
    expect(await query('<C:comp-filter name="VEVENT"/>')).toHaveLength(6)
    expect(await query('<C:comp-filter name="VTODO"/>')).toEqual([])
    expect(await query('<C:comp-filter name="VEVENT"><C:prop-filter name="SUMMARY"><C:text-match>meet</C:text-match></C:prop-filter><C:time-range start="20300310T000000Z" end="20300311T000000Z"/></C:comp-filter>')).toEqual(['once.ics'])
  })
})

describe('calendars', () => {
  const WORK = '/dav/calendars/work/'

  it('creates one with MKCALENDAR, changes it and deletes it', async () => {
    const created = await dav('MKCALENDAR', WORK, {
      body: `<C:mkcalendar ${NS}><set><prop><displayname>Work</displayname><A:calendar-color>#FF0000FF</A:calendar-color>
        <C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set></prop></set></C:mkcalendar>`,
    })
    expect(created.status).toBe(201)
    expect((await dav('MKCALENDAR', WORK)).status).toBe(405)
    expect((await dav('MKCALENDAR', '/dav/calendars/outbox/')).status).toBe(405)

    const shown = await propfind(WORK, '<displayname/><A:calendar-color/><C:supported-calendar-component-set/>')
    expect(shown.text).toContain('<d:displayname>Work</d:displayname>')
    expect(shown.text).toContain('<ical:calendar-color>#FF0000FF</ical:calendar-color>')
    expect(shown.text).not.toContain('VTODO')

    const todo = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:todo-1\r\nSUMMARY:Task\r\nEND:VTODO\r\nEND:VCALENDAR\r\n'
    const refused = await put(`${WORK}todo.ics`, todo)
    expect(refused.status).toBe(403)
    expect(refused.text).toContain('supported-calendar-component')
    expect((await put(`${CAL}todo.ics`, todo)).status).toBe(201)
    await dav('DELETE', `${CAL}todo.ics`)

    const patched = await dav('PROPPATCH', WORK, {
      body: `<propertyupdate ${NS}><set><prop><A:calendar-color>#00FF00FF</A:calendar-color></prop></set></propertyupdate>`,
    })
    expect(patched.text).toContain('200 OK')
    expect((await propfind(WORK, '<A:calendar-color/>')).text).toContain('#00FF00FF')

    await put(`${WORK}e.ics`, event({ uid: 'work-e' }))
    expect((await dav('DELETE', WORK)).status).toBe(204)
    expect((await propfind(WORK, '<displayname/>')).status).toBe(404)
    expect(await stored('work-e')).toBeNull()
    expect((await dav('DELETE', CAL)).status).toBe(403)
  })
})

describe('organising an event', () => {
  const path = `${CAL}party.ics`
  const base = { uid: 'party', summary: 'Party' }
  const people = [organizer(ME.email, 'Me'), attendee(ME.email, 'ACCEPTED'), attendee('ann@example.com'), attendee('ben@example.com')]

  it('invites the attendees when the event is created', async () => {
    await put(path, event({ ...base, lines: [...people, 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT10M', 'END:VALARM'] }))
    const sent = outbox()
    expect(sent.map(m => [m.method, m.to, m.subject])).toEqual([
      ['REQUEST', 'ann@example.com', 'Invitation: Party'],
      ['REQUEST', 'ben@example.com', 'Invitation: Party'],
    ])
    expect(sent[0]!.from).toBe(ME.email)
    expect(sent[0]!.ical).toContain('METHOD:REQUEST')
    expect(sent[0]!.ical).toContain('mailto:ben@example.com')
    // Reminders are the organiser's own
    expect(sent[0]!.ical).not.toContain('VALARM')
    expect(sent[0]!.body).toContain('When: Sat, 5 Jan 2030, 10:00 (UTC)')
  })

  it('says nothing when only private details change', async () => {
    await put(path, event({ ...base, lines: [...people, 'TRANSP:TRANSPARENT'] }))
    expect(outbox()).toEqual([])
  })

  it('says nothing when an app re-saves the event in its own style', async () => {
    // The same hour written as a duration in a named zone, with the guests in another order
    const restyled = event({ ...base, lines: [people[0]!, people[3]!, people[2]!, people[1]!, 'DESCRIPTION:'] })
      .replace('DTSTART:20300105T100000Z', 'DTSTART;TZID=Europe/London:20300105T100000')
      .replace('DTEND:20300105T110000Z', 'DURATION:PT1H')
    expect((await put(path, restyled)).status).toBe(204)
    expect(outbox()).toEqual([])
  })

  it('sends an update when the time changes', async () => {
    await put(path, event({ ...base, start: '20300106T100000Z', end: '20300106T110000Z', sequence: 1, lines: people }))
    expect(outbox().map(m => [m.method, m.to, m.subject])).toEqual([
      ['REQUEST', 'ann@example.com', 'Updated invitation: Party'],
      ['REQUEST', 'ben@example.com', 'Updated invitation: Party'],
    ])
  })

  it('invites someone added and cancels for someone removed', async () => {
    const changed = [organizer(ME.email, 'Me'), attendee(ME.email, 'ACCEPTED'), attendee('ann@example.com'), attendee('cat@example.com')]
    await put(path, event({ ...base, start: '20300106T100000Z', end: '20300106T110000Z', sequence: 1, lines: changed }))
    const sent = outbox()
    expect(sent.map(m => [m.method, m.to]).sort()).toEqual([
      ['CANCEL', 'ben@example.com'],
      // The guest list is part of the event, so everyone still invited hears of the change
      ['REQUEST', 'ann@example.com'],
      ['REQUEST', 'cat@example.com'],
    ])
    expect(sent.find(m => m.to === 'cat@example.com')!.subject).toBe('Invitation: Party')
    const cancel = sent.find(m => m.method === 'CANCEL')!
    expect(cancel.ical).toContain('METHOD:CANCEL')
    expect(cancel.ical).toContain('STATUS:CANCELLED')
    expect(cancel.ical).toContain('SEQUENCE:2')
    expect(cancel.ical).not.toContain('ann@example.com')
  })

  it('records an answer that arrives by mail', async () => {
    const reply = event({ ...base, method: 'REPLY', sequence: 1, lines: [organizer(ME.email), attendee('ann@example.com', 'ACCEPTED')] })
    // Not from Ann: ignored
    await receiveInvite('mallory@example.com', reply)
    expect(await stored('party')).toContain('ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:ann@example.com')

    const id = await receiveInvite('ann@example.com', reply)
    expect(await stored('party')).toContain('ATTENDEE;PARTSTAT=ACCEPTED:mailto:ann@example.com')
    expect(inviteOf(id)).toMatchObject({ method: 'REPLY', reply: { email: 'ann@example.com', partstat: 'ACCEPTED' }, attendee: null })
    // Recording an answer is not a change to tell anyone about
    expect(outbox()).toEqual([])
  })

  it('cancels for everyone when the event is deleted', async () => {
    await dav('DELETE', path)
    expect(outbox().map(m => [m.method, m.to, m.subject])).toEqual([
      ['CANCEL', 'ann@example.com', 'Cancelled: Party'],
      ['CANCEL', 'cat@example.com', 'Cancelled: Party'],
    ])
  })

  it('does not cancel or re-invite when an event moves to another calendar', async () => {
    const other = '/dav/calendars/other/'
    await dav('MKCALENDAR', other)
    const moving = event({ uid: 'moving', lines: [organizer(ME.email), attendee('fay@example.com')] })
    await put(`${CAL}moving.ics`, moving)
    clearOutbox()

    await put(`${other}moving.ics`, moving)
    await dav('DELETE', `${CAL}moving.ics`)
    expect(outbox()).toEqual([])

    await dav('DELETE', `${other}moving.ics`)
    expect(outbox().map(m => [m.method, m.to])).toEqual([['CANCEL', 'fay@example.com']])
    await dav('DELETE', other)
  })

  it('leaves the past alone, and attendees the client handles itself', async () => {
    const past = { uid: 'old-party', start: '20200105T100000Z', end: '20200105T110000Z', lines: people }
    await put(`${CAL}old.ics`, event(past))
    await dav('DELETE', `${CAL}old.ics`)
    expect(outbox()).toEqual([])

    await put(`${CAL}own.ics`, event({ uid: 'own', lines: [organizer(ME.email), attendee('dan@example.com', 'NEEDS-ACTION', ';SCHEDULE-AGENT=CLIENT')] }))
    await dav('DELETE', `${CAL}own.ics`)
    expect(outbox()).toEqual([])
  })
})

describe('being invited', () => {
  const invite = (options: Partial<EventOptions> = {}, me = 'NEEDS-ACTION') => event({
    uid: 'standup', summary: 'Stand-up', method: 'REQUEST',
    ...options,
    lines: [organizer('boss@example.com', 'Boss'), attendee('boss@example.com', 'ACCEPTED'), attendee(ME.email, me), ...(options.lines ?? [])],
  })
  let emailId: number

  it('puts an invitation from mail into the calendar', async () => {
    emailId = await receiveInvite('boss@example.com', invite())
    const ical = (await stored('standup'))!
    expect(ical).toContain('SUMMARY:Stand-up')
    expect(ical).not.toContain('METHOD')
    expect(inviteOf(emailId)).toEqual({
      uid: 'standup', method: 'REQUEST', summary: 'Stand-up', location: null,
      start: Date.UTC(2030, 0, 5, 10), end: Date.UTC(2030, 0, 5, 11), allDay: false, recurring: false,
      organizer: { name: 'Boss', email: 'boss@example.com' },
      attendee: ME.email, partstat: 'NEEDS-ACTION', reply: null,
    })
    // Arriving is not answering
    expect(outbox()).toEqual([])

    const page = feedChanges(0) as Exclude<ChangesResponse, { reset: true }>
    expect(page.emails.find(e => e.id === emailId)!.invite).toMatchObject({ uid: 'standup', partstat: 'NEEDS-ACTION' })
  })

  it('answers from the mail view', async () => {
    const [result] = applyActions([action('invite.respond', { emailId, partstat: 'ACCEPTED' })])
    expect(result).toMatchObject({ ok: true })

    expect(await stored('standup')).toContain(`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${ME.email}`)
    expect(inviteOf(emailId)!.partstat).toBe('ACCEPTED')
    const sent = outbox()
    expect(sent.map(m => [m.method, m.to, m.from, m.subject])).toEqual([['REPLY', 'boss@example.com', ME.email, 'Accepted: Stand-up']])
    expect(sent[0]!.ical).toContain('METHOD:REPLY')
    expect(sent[0]!.ical).toContain(`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${ME.email}`)
    // Only the person answering is listed
    expect(sent[0]!.ical.match(/ATTENDEE/g)).toHaveLength(1)
  })

  it('answers from a calendar app, and the mail view follows', async () => {
    const resource = (sqlite.prepare('SELECT resource FROM calendar_objects WHERE uid = ?').get('standup') as { resource: string }).resource
    const current = (await stored('standup'))!
    await put(`${CAL}${resource}`, current.replace(`PARTSTAT=ACCEPTED:mailto:${ME.email}`, `PARTSTAT=TENTATIVE:mailto:${ME.email}`))

    expect(outbox().map(m => [m.method, m.to, m.subject])).toEqual([['REPLY', 'boss@example.com', 'Tentatively accepted: Stand-up']])
    expect(inviteOf(emailId)!.partstat).toBe('TENTATIVE')

    // Saving again without changing the answer says nothing
    clearOutbox()
    await put(`${CAL}${resource}`, (await stored('standup'))!.replace('SUMMARY:Stand-up', 'SUMMARY:Stand-up\r\nTRANSP:TRANSPARENT'))
    expect(outbox()).toEqual([])
  })

  it('keeps the answer when the same invitation arrives again, and resets it when the event changes', async () => {
    await receiveInvite('boss@example.com', invite())
    expect(await stored('standup')).toContain(`PARTSTAT=TENTATIVE:mailto:${ME.email}`)

    const updated = await receiveInvite('boss@example.com', invite({ sequence: 1, start: '20300105T120000Z', end: '20300105T130000Z' }))
    const ical = (await stored('standup'))!
    expect(ical).toContain('DTSTART:20300105T120000Z')
    expect(ical).toContain(`ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${ME.email}`)
    expect(inviteOf(updated)!.partstat).toBe('NEEDS-ACTION')
    expect(inviteOf(emailId)!.partstat).toBe('NEEDS-ACTION')

    // An older copy arriving late changes nothing
    await receiveInvite('boss@example.com', invite())
    expect(await stored('standup')).toContain('DTSTART:20300105T120000Z')
  })

  it('takes changes only from the organiser', async () => {
    await receiveInvite('mallory@example.com', invite({ sequence: 5, summary: 'Hijacked' }))
    expect(await stored('standup')).toContain('SUMMARY:Stand-up')

    await receiveInvite('mallory@example.com', event({ uid: 'standup', method: 'CANCEL', sequence: 6, lines: [organizer('boss@example.com')] }))
    expect(await stored('standup')).not.toBeNull()
  })

  it('declines when the event is deleted from a calendar app', async () => {
    const resource = (sqlite.prepare('SELECT resource FROM calendar_objects WHERE uid = ?').get('standup') as { resource: string }).resource
    await dav('DELETE', `${CAL}${resource}`)
    const sent = outbox()
    expect(sent.map(m => [m.method, m.to, m.subject])).toEqual([['REPLY', 'boss@example.com', 'Declined: Stand-up']])
    expect(sent[0]!.ical).toContain(`PARTSTAT=DECLINED:mailto:${ME.email}`)
  })

  it('adds the event back when an invitation is answered after all', async () => {
    const [result] = applyActions([action('invite.respond', { emailId, partstat: 'ACCEPTED' })])
    expect(result).toMatchObject({ ok: true })
    expect(await stored('standup')).toContain(`PARTSTAT=ACCEPTED:mailto:${ME.email}`)
    expect(outbox().map(m => m.subject)).toEqual(['Accepted: Stand-up'])
  })

  it('removes the event when the organiser cancels', async () => {
    const id = await receiveInvite('boss@example.com', event({ uid: 'standup', method: 'CANCEL', sequence: 2, lines: [organizer('boss@example.com'), attendee(ME.email)] }))
    expect(await stored('standup')).toBeNull()
    expect(inviteOf(id)).toMatchObject({ method: 'CANCEL', attendee: null })
    expect(outbox()).toEqual([])
  })

  it('cancels a single occurrence of a repeating event', async () => {
    await receiveInvite('boss@example.com', invite({ uid: 'weekly-sync', lines: ['RRULE:FREQ=WEEKLY;COUNT=4'] }))
    await receiveInvite('boss@example.com', event({
      uid: 'weekly-sync', method: 'CANCEL', sequence: 1,
      lines: [organizer('boss@example.com'), attendee(ME.email), 'RECURRENCE-ID:20300112T100000Z'],
    }))
    const ical = (await stored('weekly-sync'))!
    expect(ical).toContain('RRULE:FREQ=WEEKLY;COUNT=4')
    expect(ical).toContain('EXDATE:20300112T100000Z')
  })

  it('keeps junk out of the calendar until it is answered', async () => {
    const spam = invite({ uid: 'spam-event', summary: 'Free money' }).replace(/boss@example\.com/g, 'spammer@example.net')
    const id = await receiveInvite('spammer@example.net', spam, { isJunk: true })
    expect(await stored('spam-event')).toBeNull()
    expect(inviteOf(id)).toMatchObject({ uid: 'spam-event', attendee: ME.email, partstat: 'NEEDS-ACTION' })

    applyActions([action('invite.respond', { emailId: id, partstat: 'DECLINED' })])
    expect(await stored('spam-event')).toContain(`PARTSTAT=DECLINED:mailto:${ME.email}`)
    expect(outbox().map(m => [m.to, m.subject])).toEqual([['spammer@example.net', 'Declined: Free money']])
  })

  it('refuses to answer what is not an invitation to the user', async () => {
    const forwarded = await receiveInvite('friend@example.com', event({
      uid: 'not-mine', method: 'REQUEST', lines: [organizer('boss@example.com'), attendee('other@example.com')],
    }))
    expect(await stored('not-mine')).toBeNull()
    expect(inviteOf(forwarded)).toMatchObject({ attendee: null, partstat: null })

    const plain = await receive()
    const results = applyActions([
      action('invite.respond', { emailId: forwarded, partstat: 'ACCEPTED' }),
      action('invite.respond', { emailId: plain.id, partstat: 'ACCEPTED' }),
    ])
    expect(results.map(r => r.ok)).toEqual([false, false])
    expect(results.every(r => !r.retry)).toBe(true)
    expect(outbox()).toEqual([])
  })

  it('ignores the user\'s own invitations coming back', async () => {
    await put(`${CAL}mine.ics`, event({ uid: 'mine', lines: [organizer(ME.email), attendee('ann@example.com')] }))
    const before = await stored('mine')
    clearOutbox()
    await receiveInvite('boss@example.com', event({ uid: 'mine', method: 'REQUEST', sequence: 9, summary: 'Taken over', lines: [organizer('boss@example.com'), attendee(ME.email)] }))
    expect(await stored('mine')).toBe(before)
  })
})

describe('the outbox', () => {
  it('holds messages while there is no SMTP server', async () => {
    await put(`${CAL}held.ics`, event({ uid: 'held', lines: [organizer(ME.email), attendee('eve@example.com')] }))
    expect(outbox()).toHaveLength(1)
    expect(await processSchedulingOutbox()).toEqual({ sent: 0, errors: 0 })
    expect(outbox()).toHaveLength(1)
    const row = sqlite.prepare('SELECT attempts FROM scheduling_outbox').get() as { attempts: number }
    expect(row.attempts).toBe(0)
  })
})

describe('importing a .ics file', () => {
  async function importFile(body: string, calendarId = 1) {
    const res = await app.request(`/api/calendars/${calendarId}/import`, { method: 'POST', body, headers: { 'Content-Type': 'text/calendar' } })
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }

  const file = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Old Calendar//EN',
    'BEGIN:VTIMEZONE', 'TZID:Europe/Paris', 'BEGIN:STANDARD', 'DTSTART:19701025T030000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'END:STANDARD', 'END:VTIMEZONE',
    'BEGIN:VEVENT', 'UID:imp-1', 'DTSTART;TZID=Europe/Paris:20300401T090000', 'DTEND;TZID=Europe/Paris:20300401T100000', 'RRULE:FREQ=WEEKLY;COUNT=3',
    'SUMMARY:Imported series', organizer(ME.email), attendee('zed@example.com'), 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:imp-2', 'DTSTART:20300402T090000Z', 'SUMMARY:Imported single', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:imp-1', 'RECURRENCE-ID;TZID=Europe/Paris:20300408T090000', 'DTSTART;TZID=Europe/Paris:20300408T110000', 'SUMMARY:Imported series (moved)', 'END:VEVENT',
    'BEGIN:VEVENT', 'DTSTART:20300403T090000Z', 'SUMMARY:No uid', 'END:VEVENT',
    'END:VCALENDAR', '',
  ].join('\r\n')

  it('adds each event once, keeps a series together, and mails nobody', async () => {
    const first = await importFile(file)
    expect(first).toEqual({ status: 200, body: { total: 3, added: 3, updated: 0, unchanged: 0, skipped: 0 } })

    const series = (await stored('imp-1'))!
    expect(series.match(/BEGIN:VEVENT/g)).toHaveLength(2)
    expect(series).toContain('BEGIN:VTIMEZONE')
    expect(await stored('imp-2')).not.toContain('VTIMEZONE')
    expect(outbox()).toEqual([])

    expect((await importFile(file)).body).toMatchObject({ added: 0, updated: 0, unchanged: 3 })
    expect((await importFile(file.replace('Imported single', 'Imported changed'))).body).toMatchObject({ added: 0, updated: 1, unchanged: 2 })
    expect(await query('<C:comp-filter name="VEVENT"><C:prop-filter name="SUMMARY"><C:text-match>imported</C:text-match></C:prop-filter></C:comp-filter>')).toHaveLength(2)
  })

  it('says so when there is nothing to import', async () => {
    expect((await importFile('hello')).status).toBe(400)
    expect((await importFile('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n')).status).toBe(400)
    expect((await importFile(file, 999)).status).toBe(404)
  })
})
