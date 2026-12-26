/**
 * Calendar scheduling: keeping organisers and attendees in step by mail
 * (iTIP over email, RFC 6047), so nobody has to send invitations by hand.
 *
 * Outgoing, when a device changes an event (onClientChange):
 *   - the user organises it  -> attendees get the invitation, update or cancellation
 *   - the user is invited    -> the organiser gets the user's answer
 * Incoming, when mail arrives (processInviteEmail):
 *   - an invitation or update -> the event is put in the default calendar
 *   - a cancellation          -> the event is removed
 *   - an attendee's answer    -> it is recorded on the user's event
 * From the mail view (respondToInvite): the user answers an invitation.
 *
 * Messages go into scheduling_outbox and are mailed by the send queue.
 * Everything except the mailing itself is synchronous, so it can run inside
 * a database transaction with the change that caused it.
 */
import { readFileSync } from 'fs'
import { and, eq, lte, lt } from 'drizzle-orm'
import { db, sqlite, emails, schedulingOutbox, config, resolveAttachmentPath } from '@meremail/shared'
import { sendEmail } from '@meremail/shared/services'
import type { EmailInvite, SchedulingMethod } from '@meremail/shared'
import {
  parseCalendar, serialize, describeObject, describeEvent, leadComponent, rolesIn, organizerOf,
  partstatsOf, setPartstat, schedulingSignature, isCancelled,
  buildRequest, buildCancel, buildReply,
  messageMethod, messageUid, messageOccurrence, mergeRequest, applyCancel, applyReply, inviteSummary,
} from './ical'
import type { Component, Party } from './ical'
import { defaultCalendar, findByUid, resourceFor, storeObject, deleteObject } from './calendar-store'

const JUNK_FOLDER_ID = 2
const TRASH_FOLDER_ID = 3

// Retry intervals: 1m, 5m, 15m, 1h, 4h (as for ordinary mail)
const RETRY_INTERVALS = [1, 5, 15, 60, 240].map(minutes => minutes * 60 * 1000)

/** Why an answer to an invitation can't be given. The action is dropped, not retried. */
export class InviteError extends Error {}

// ---------------------------------------------------------------------------
// Who the user is
// ---------------------------------------------------------------------------

export interface Identity {
  email: string
  name: string | null
  isDefault: boolean
}

/** The user's own addresses, the default one first */
export function identities(): Identity[] {
  const rows = sqlite.prepare(`
    SELECT email, name, is_default_identity AS isDefault FROM contacts WHERE is_me = 1
    ORDER BY is_default_identity DESC, id
  `).all() as { email: string; name: string | null; isDefault: number }[]
  return rows.map(row => ({ email: row.email.toLowerCase(), name: row.name, isDefault: !!row.isDefault }))
}

function myAddresses(): Set<string> {
  return new Set(identities().map(identity => identity.email))
}

// ---------------------------------------------------------------------------
// The outbox
// ---------------------------------------------------------------------------

const REPLY_WORDS: Record<string, string> = { ACCEPTED: 'Accepted', TENTATIVE: 'Tentatively accepted', DECLINED: 'Declined' }

function enqueue(method: SchedulingMethod, fromEmail: string, to: Party, ical: string, subject: string, intro: string, about: Component): void {
  const sender = identities().find(identity => identity.email === fromEmail)
  const { lines } = describeEvent(about)
  db.insert(schedulingOutbox).values({
    method,
    senderEmail: fromEmail,
    senderName: sender?.name ?? null,
    recipientEmail: to.email,
    recipientName: to.name,
    subject,
    body: [intro, '', ...lines, ''].join('\n'),
    ical,
  }).run()
}

/** Mail what is waiting. Called by the send queue; failures are retried later. */
export async function processSchedulingOutbox(): Promise<{ sent: number; errors: number }> {
  let sent = 0
  let errors = 0
  // Nothing can be sent without SMTP; messages wait rather than use up their attempts
  if (!config.smtp.host) return { sent, errors }

  const due = db.select().from(schedulingOutbox)
    .where(and(lte(schedulingOutbox.nextAttemptAt, new Date()), lt(schedulingOutbox.attempts, RETRY_INTERVALS.length)))
    .all()

  for (const message of due) {
    try {
      await sendEmail({
        from: { email: message.senderEmail, name: message.senderName ?? undefined },
        to: [{ email: message.recipientEmail, name: message.recipientName ?? undefined }],
        cc: [],
        bcc: [],
        subject: message.subject,
        text: message.body,
        icalEvent: { method: message.method, content: message.ical },
      })
      db.delete(schedulingOutbox).where(eq(schedulingOutbox.id, message.id)).run()
      sent++
    } catch (error) {
      errors++
      const text = error instanceof Error ? error.message : String(error)
      console.error(`[Scheduling] Could not send ${message.method} to ${message.recipientEmail}: ${text}`)
      db.update(schedulingOutbox).set({
        attempts: message.attempts + 1,
        lastError: text,
        nextAttemptAt: new Date(Date.now() + RETRY_INTERVALS[message.attempts]!),
      }).where(eq(schedulingOutbox.id, message.id)).run()
    }
  }
  return { sent, errors }
}

// ---------------------------------------------------------------------------
// Outgoing: a device changed an event
// ---------------------------------------------------------------------------

function isOver(calendar: Component): boolean {
  const info = describeObject(calendar)
  return !!info && info.lastEnd !== null && info.lastEnd * 1000 < Date.now()
}

/**
 * Tell whoever needs to know that a device created, changed or deleted an
 * event. `before` and `after` are the stored iCalendar text either side of
 * the change (null: didn't exist / deleted).
 *
 * Events that are already over are left alone: tidying up old events must
 * not send mail to the people who were at them.
 */
export function onClientChange(before: string | null, after: string | null): void {
  const old = before ? parseCalendar(before) : null
  const now = after ? parseCalendar(after) : null
  const subject = now ?? old
  if (!subject || leadComponent(subject)?.name !== 'vevent') return

  const mine = myAddresses()
  const roles = rolesIn(subject, mine)
  if (!roles.organizer) return
  const uid = describeObject(subject)?.uid
  const { summary } = describeEvent(subject)

  if (roles.iAmOrganizer) {
    if (isOver(subject)) return
    const from = roles.organizer.email
    // People the server is asked to keep informed: not the user, not anyone the client handles itself
    const others = (calendar: Component | null) =>
      calendar ? rolesIn(calendar, mine).attendees.filter(a => !mine.has(a.email) && a.scheduleAgent === 'SERVER') : []
    const was = others(old)
    const is = others(now)
    const cancel = (to: Party[], about: Component) => {
      for (const attendee of to) {
        enqueue('CANCEL', from, attendee, buildCancel(about, [attendee]), `Cancelled: ${summary}`, `${summary} has been cancelled.`, about)
      }
    }

    if (!now) {
      if (old && !isCancelled(old)) cancel(was, old)
      return
    }
    if (isCancelled(now)) {
      if (!old || !isCancelled(old)) cancel(is, now)
      return
    }

    if (old) cancel(was.filter(a => !is.some(b => b.email === a.email)), old)

    const added = is.filter(a => !was.some(b => b.email === a.email))
    const changed = !old || schedulingSignature(old) !== schedulingSignature(now)
    const request = buildRequest(now)
    for (const attendee of changed ? is : added) {
      const isNew = !old || added.includes(attendee)
      enqueue(
        'REQUEST', from, attendee, request,
        `${isNew ? 'Invitation' : 'Updated invitation'}: ${summary}`,
        isNew ? `You are invited to ${summary}.` : `${summary} has been changed.`,
        now,
      )
    }
    return
  }

  // The user is an attendee: the organiser hears about their answer
  const me = roles.me
  if (!me || !old || roles.organizer.scheduleAgent !== 'SERVER') return

  if (!now) {
    // Deleting an invitation declines it
    if (me.partstat !== 'DECLINED' && !isOver(old)) {
      setPartstat(old, me.email, 'DECLINED')
      const reply = buildReply(old, me.email)
      if (reply) enqueue('REPLY', me.email, roles.organizer, reply, `Declined: ${summary}`, `${me.name ?? me.email} has declined ${summary}.`, old)
    }
    return
  }

  const previous = partstatsOf(old, me.email)
  const current = partstatsOf(now, me.email)
  const answered = [...current].some(([key, partstat]) => partstat !== (previous.get(key) ?? previous.get('')))
  if (answered) sendReply(now, me, roles.organizer)
  if (uid) refreshInviteEmails(uid)
}

function sendReply(calendar: Component, me: Party, organizer: Party, onlyKey?: string): void {
  const reply = buildReply(calendar, me.email, onlyKey)
  const partstat = partstatsOf(calendar, me.email).get(onlyKey ?? '') ?? [...partstatsOf(calendar, me.email).values()][0]
  const word = partstat && REPLY_WORDS[partstat]
  // "Needs action" is not an answer
  if (!reply || !word) return
  const { summary } = describeEvent(calendar)
  enqueue('REPLY', me.email, organizer, reply, `${word}: ${summary}`, `${me.name ?? me.email} has ${word.toLowerCase()} ${summary}.`, calendar)
}

// ---------------------------------------------------------------------------
// Incoming: mail that carries a scheduling message
// ---------------------------------------------------------------------------

interface InviteEmailRow {
  id: number
  senderEmail: string
  senderIsMe: number
  folderId: number | null
}

/** The scheduling message attached to an email, if it has one */
function attachedMessage(emailId: number): Component | null {
  const rows = sqlite.prepare(`
    SELECT file_path AS filePath FROM attachments
    WHERE email_id = ? AND (mime_type LIKE 'text/calendar%' OR mime_type LIKE 'application/ics%' OR lower(filename) LIKE '%.ics')
    ORDER BY id
  `).all(emailId) as { filePath: string }[]

  for (const row of rows) {
    let calendar: Component | null
    try {
      calendar = parseCalendar(readFileSync(resolveAttachmentPath(row.filePath), 'utf8'))
    } catch {
      continue
    }
    if (calendar && messageMethod(calendar)) return calendar
  }
  return null
}

/**
 * Updates and cancellations are only taken from whoever organises the event:
 * the organiser's own address, someone sending on their behalf, or the
 * address the first invitation for it came from (calendar services send
 * for their users).
 */
function fromOrganizer(sender: string, organizer: Party | null, uid: string, emailId: number): boolean {
  if (!organizer) return false
  if (sender === organizer.email || sender === organizer.sentBy) return true
  const first = sqlite.prepare(`
    SELECT lower(c.email) AS email FROM emails e JOIN contacts c ON c.id = e.sender_id
    WHERE e.invite_uid = ? AND e.id != ? AND json_extract(e.invite, '$.method') = 'REQUEST'
    ORDER BY e.id LIMIT 1
  `).get(uid, emailId) as { email: string } | undefined
  return first?.email === sender
}

/** Put an invitation (or an update to one) into the calendar. Returns whether it is there afterwards. */
function takeRequest(message: Component, sender: string, emailId: number, mine: Set<string>): boolean {
  const uid = messageUid(message)
  if (!uid) return false
  const found = findByUid(uid)
  const stored = found ? parseCalendar(found.ical) : null

  if (found && stored) {
    const roles = rolesIn(stored, mine)
    // The user's own event can't be rewritten by mail, and an event belongs to one organiser
    if (roles.iAmOrganizer) return true
    const claimed = leadComponent(message) && organizerOf(leadComponent(message)!)
    if (roles.organizer && claimed?.email !== roles.organizer.email) return true
    if (!fromOrganizer(sender, roles.organizer, uid, emailId)) return true
  }

  const merged = mergeRequest(stored, message, mine)
  if (!merged) return !!found
  const calendar = found?.calendar ?? defaultCalendar()
  storeObject(calendar, found?.resource ?? resourceFor(calendar, uid), serialize(merged))
  return true
}

function takeCancel(message: Component, sender: string, emailId: number, mine: Set<string>): void {
  const uid = messageUid(message)
  const found = uid ? findByUid(uid) : null
  const stored = found ? parseCalendar(found.ical) : null
  if (!uid || !found || !stored) return

  const roles = rolesIn(stored, mine)
  if (roles.iAmOrganizer || !fromOrganizer(sender, roles.organizer, uid, emailId)) return

  const result = applyCancel(stored, message)
  if (result === 'delete') deleteObject(found.calendar, found.resource)
  else if (result) storeObject(found.calendar, found.resource, serialize(result))
}

function takeReply(message: Component, sender: string, mine: Set<string>): void {
  const uid = messageUid(message)
  const found = uid ? findByUid(uid) : null
  const stored = found ? parseCalendar(found.ical) : null
  if (!found || !stored || !rolesIn(stored, mine).iAmOrganizer) return
  if (applyReply(stored, message, sender)) storeObject(found.calendar, found.resource, serialize(stored))
}

/**
 * Look at a newly arrived email for a scheduling message and act on it.
 * Never sends anything. Mail in Junk or Trash is noted (so the mail view can
 * show the invitation) but doesn't touch the calendar: answering it does.
 */
export function processInviteEmail(emailId: number): void {
  const email = sqlite.prepare(`
    SELECT e.id, lower(c.email) AS senderEmail, c.is_me AS senderIsMe, t.folder_id AS folderId
    FROM emails e JOIN contacts c ON c.id = e.sender_id LEFT JOIN email_threads t ON t.id = e.thread_id
    WHERE e.id = ?
  `).get(emailId) as InviteEmailRow | undefined
  if (!email) return

  const message = attachedMessage(emailId)
  const method = message && messageMethod(message)
  if (!message || !method) return

  const mine = myAddresses()
  const invite = inviteSummary(message, method, mine)
  if (!invite) return

  sqlite.transaction(() => {
    db.update(emails).set({ inviteUid: invite.uid, invite }).where(eq(emails.id, emailId)).run()

    // The user's own scheduling mail, seen in Sent or copied to themselves
    if (email.senderIsMe) return
    if (email.folderId === JUNK_FOLDER_ID || email.folderId === TRASH_FOLDER_ID) return

    if (method === 'REQUEST' && invite.attendee) takeRequest(message, email.senderEmail, emailId, mine)
    else if (method === 'CANCEL') takeCancel(message, email.senderEmail, emailId, mine)
    else if (method === 'REPLY') takeReply(message, email.senderEmail, mine)

    refreshInviteEmails(invite.uid)
  })()
}

/**
 * Make the invitation emails for an event show the user's current answer,
 * wherever it was given (the mail view or a calendar app).
 */
export function refreshInviteEmails(uid: string): void {
  const found = findByUid(uid)
  const stored = found ? parseCalendar(found.ical) : null
  const me = stored ? rolesIn(stored, myAddresses()).me : null
  if (!me) return

  const rows = db.select({ id: emails.id, invite: emails.invite }).from(emails).where(eq(emails.inviteUid, uid)).all()
  for (const row of rows) {
    const invite = row.invite
    if (!invite || invite.method !== 'REQUEST' || !invite.attendee || invite.partstat === me.partstat) continue
    db.update(emails)
      .set({ invite: { ...invite, partstat: me.partstat as EmailInvite['partstat'] } })
      .where(eq(emails.id, row.id))
      .run()
  }
}

// ---------------------------------------------------------------------------
// Answering from the mail view
// ---------------------------------------------------------------------------

/**
 * Answer the invitation an email carries: record it on the event (adding the
 * event to the calendar if it isn't there) and tell the organiser.
 */
export function respondToInvite(emailId: number, partstat: 'ACCEPTED' | 'TENTATIVE' | 'DECLINED'): void {
  if (!(partstat in REPLY_WORDS)) throw new InviteError('Unknown answer')

  const email = sqlite.prepare(`
    SELECT e.invite, lower(c.email) AS senderEmail FROM emails e JOIN contacts c ON c.id = e.sender_id WHERE e.id = ?
  `).get(emailId) as { invite: string | null; senderEmail: string } | undefined
  const invite = email?.invite ? (JSON.parse(email.invite) as EmailInvite) : null
  if (!email || !invite) throw new InviteError('This email has no invitation')
  if (invite.method !== 'REQUEST' || !invite.attendee) throw new InviteError('This invitation is not addressed to you')

  const mine = myAddresses()
  const message = attachedMessage(emailId)

  // Not in the calendar (it arrived in Junk, or the event was deleted): answering adds it
  if (!findByUid(invite.uid)) {
    if (!message || !takeRequest(message, email.senderEmail, emailId, mine)) {
      throw new InviteError('The invitation could not be read')
    }
  }

  const found = findByUid(invite.uid)
  const stored = found ? parseCalendar(found.ical) : null
  const roles = stored ? rolesIn(stored, mine) : null
  const me = roles?.attendees.find(a => a.email === invite.attendee) ?? roles?.me
  if (!found || !stored || !roles?.organizer || !me) throw new InviteError('You are no longer invited to this event')

  // An email about one occurrence answers that occurrence, if the event still has it
  const occurrence = message ? messageOccurrence(message) : undefined
  const onlyKey = occurrence !== undefined && partstatsOf(stored, me.email).has(occurrence) ? occurrence : undefined

  if (setPartstat(stored, me.email, partstat, onlyKey)) {
    storeObject(found.calendar, found.resource, serialize(stored))
  }
  sendReply(stored, me, roles.organizer, onlyKey)
  refreshInviteEmails(invite.uid)
}
