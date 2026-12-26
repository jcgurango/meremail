/**
 * The DAV server, mounted at /dav: CardDAV (RFC 6352) for contacts and
 * CalDAV (RFC 4791, with RFC 6638 scheduling) for calendars.
 *
 *   /dav/                              where discovery starts
 *   /dav/principal/                    the (single) user
 *   /dav/addressbooks/                 address book home
 *   /dav/addressbooks/<slug>/<name>    an address book and its cards
 *   /dav/calendars/                    calendar home
 *   /dav/calendars/<slug>/<name>       a calendar and its events
 *
 * This file is the WebDAV both share. What is particular to each kind of
 * collection is in ./carddav and ./caldav, behind the interfaces in ./collection.
 */
import { Hono } from 'hono'
import type { Context } from 'hono'
import { createHash, timingSafeEqual } from 'crypto'
import { DAV, CARD, CAL, CS, XMLNS, parseXml, is, elements, children, child, qname, esc, tag, key } from './xml'
import type { XmlElement, QName } from './xml'
import { currentToken } from './store'
import type { Member } from './store'
import { DavFailure } from './collection'
import type { DavCollection, DavHome, PropEntry, PropChange } from './collection'
import { addressBookHome } from './carddav'
import { calendarHome, SCHEDULE_INBOX, SCHEDULE_OUTBOX } from './caldav'
import { identities } from './scheduling'

const ROOT = '/dav/'
const PRINCIPAL = '/dav/principal/'
const HOMES: Record<string, DavHome> = { addressbooks: addressBookHome, calendars: calendarHome }

const MAX_XML_BYTES = 1024 * 1024
const SYNC_TOKEN_PREFIX = 'urn:meremail:sync:'

const DAV_HEADERS = {
  // calendar-auto-schedule: the server sends invitations and replies itself, so clients must not
  DAV: '1, 3, addressbook, calendar-access, calendar-auto-schedule, extended-mkcol',
  Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT, MKCOL, MKCALENDAR',
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

function getCredentials() {
  return {
    username: process.env.AUTH_USERNAME || 'admin',
    // Devices can be given their own password, so the web login isn't stored on them
    password: process.env.DAV_PASSWORD || process.env.AUTH_PASSWORD || '',
  }
}

function sameText(a: string, b: string): boolean {
  const digest = (text: string) => createHash('sha256').update(text).digest()
  return timingSafeEqual(digest(a), digest(b))
}

function checkAuth(header: string | undefined): 'ok' | 'missing' | 'wrong' {
  const { username, password } = getCredentials()
  // Same rule as the API: with no password configured, nothing is protected
  if (!password) return 'ok'

  const match = /^Basic\s+(\S+)$/i.exec(header ?? '')
  if (!match) return 'missing'
  const decoded = Buffer.from(match[1]!, 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  if (colon === -1) return 'wrong'

  const userOk = sameText(decoded.slice(0, colon), username)
  const passwordOk = sameText(decoded.slice(colon + 1), password)
  return userOk && passwordOk ? 'ok' : 'wrong'
}

// ---------------------------------------------------------------------------
// Addressing
// ---------------------------------------------------------------------------

type Target =
  | { kind: 'root' | 'principal' }
  | { kind: 'home'; home: DavHome }
  | { kind: 'collection'; home: DavHome; slug: string; collection: DavCollection | null }
  | { kind: 'member'; home: DavHome; collection: DavCollection | null; resource: string }

function resolve(pathname: string): Target | null {
  if (pathname !== '/dav' && !pathname.startsWith('/dav/')) return null
  let segments: string[]
  try {
    segments = pathname.slice(4).split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return null
  }

  if (segments.length === 0) return { kind: 'root' }
  if (segments[0] === 'principal' && segments.length === 1) return { kind: 'principal' }
  const home = HOMES[segments[0]!]
  if (!home || segments.length > 3) return null
  if (segments.length === 1) return { kind: 'home', home }

  const slug = segments[1]!
  const collection = home.find(slug)
  if (segments.length === 2) return { kind: 'collection', home, slug, collection }
  return { kind: 'member', home, collection, resource: segments[2]! }
}

function memberHref(collection: DavCollection, resource: string): string {
  return collection.href + encodeURIComponent(resource)
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

function xmlResponse(status: number, body: string): Response {
  return new Response(`<?xml version="1.0" encoding="utf-8"?>\n${body}`, {
    status,
    headers: { ...DAV_HEADERS, 'Content-Type': 'application/xml; charset=utf-8' },
  })
}

function multistatus(parts: string[]): Response {
  return xmlResponse(207, `<d:multistatus ${XMLNS}>${parts.join('')}</d:multistatus>`)
}

/** A failure with a precondition element the client can act on */
function davError(status: number, condition: string): Response {
  return xmlResponse(status, `<d:error ${XMLNS}>${condition}</d:error>`)
}

function plain(status: number, text = ''): Response {
  return new Response(status === 204 || status === 304 ? null : text, {
    status,
    headers: { ...DAV_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
  })
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

const q = (ns: string, local: string): QName => ({ ns, local })
const href = (path: string) => `<d:href>${esc(path)}</d:href>`

/** Property name → the content of its element */
type PropMap = Map<string, { name: QName; content: string }>

function props(entries: [QName, string][]): PropMap {
  return new Map(entries.map(([name, content]) => [key(name), { name, content }]))
}

const PRIVILEGES = ['read', 'write', 'write-properties', 'write-content', 'bind', 'unbind']
  .map(p => `<d:privilege><d:${p}/></d:privilege>`).join('')

function commonProps(): PropEntry[] {
  return [
    [q(DAV, 'current-user-principal'), href(PRINCIPAL)],
    [q(DAV, 'owner'), href(PRINCIPAL)],
    [q(DAV, 'current-user-privilege-set'), PRIVILEGES],
  ]
}

function rootProps(): PropMap {
  return props([
    [q(DAV, 'resourcetype'), '<d:collection/>'],
    [q(DAV, 'displayname'), 'MereMail'],
    ...commonProps(),
  ])
}

function principalProps(): PropMap {
  // The default identity first: clients take the first address as the user's own
  const addresses = identities().map(identity => href(`mailto:${identity.email}`)).join('')
  return props([
    [q(DAV, 'resourcetype'), '<d:collection/><d:principal/>'],
    [q(DAV, 'displayname'), esc(getCredentials().username)],
    [q(DAV, 'principal-URL'), href(PRINCIPAL)],
    [q(CARD, 'addressbook-home-set'), href(addressBookHome.href)],
    [q(CAL, 'calendar-home-set'), href(calendarHome.href)],
    [q(CAL, 'calendar-user-address-set'), addresses],
    [q(CAL, 'schedule-inbox-URL'), href(SCHEDULE_INBOX)],
    [q(CAL, 'schedule-outbox-URL'), href(SCHEDULE_OUTBOX)],
    [q(CS, 'email-address-set'), identities().map(identity => `<cs:email-address>${esc(identity.email)}</cs:email-address>`).join('')],
    ...commonProps(),
  ])
}

function homeProps(home: DavHome): PropMap {
  return props([
    [q(DAV, 'resourcetype'), '<d:collection/>'],
    [q(DAV, 'displayname'), home.displayName],
    ...commonProps(),
  ])
}

function collectionProps(collection: DavCollection): PropMap {
  return props([
    ...collection.props(),
    [q(DAV, 'sync-token'), SYNC_TOKEN_PREFIX + currentToken()],
    ...commonProps(),
  ])
}

/** `data` is the request's address-data / calendar-data element, when the content itself was asked for */
function memberProps(collection: DavCollection, member: Member, data?: XmlElement): PropMap {
  const entries: PropEntry[] = [
    [q(DAV, 'resourcetype'), ''],
    [q(DAV, 'getetag'), esc(`"${member.etag}"`)],
    [q(DAV, 'getcontenttype'), esc(collection.contentType(member))],
    [q(DAV, 'getcontentlength'), String(member.size)],
    [q(DAV, 'getlastmodified'), member.lastModified.toUTCString()],
    ...commonProps(),
  ]
  if (data) entries.push([collection.dataProp, esc(collection.select(member.data(), data))])
  return props(entries)
}

/** What a PROPFIND or REPORT asked to be returned */
type PropRequest =
  | { type: 'allprop' | 'propname' }
  | { type: 'prop'; names: QName[]; elements: XmlElement[] }

function readPropRequest(root: XmlElement | null): PropRequest {
  if (!root) return { type: 'allprop' }
  if (child(root, DAV, 'propname')) return { type: 'propname' }

  const prop = child(root, DAV, 'prop')
  if (!prop) return { type: 'allprop' }
  const requested = elements(prop)
  return { type: 'prop', names: requested.map(qname), elements: requested }
}

/** The element asking for a member's content (address-data / calendar-data), if the request has one */
function dataRequest(collection: DavCollection, request: PropRequest): XmlElement | undefined {
  if (request.type !== 'prop') return undefined
  return request.elements.find(el => is(el, collection.dataProp.ns, collection.dataProp.local))
}

function propResponse(path: string, available: PropMap, request: PropRequest): string {
  let found: string
  let missing = ''

  if (request.type === 'prop') {
    found = ''
    for (const name of request.names) {
      const property = available.get(key(name))
      if (property) found += tag(property.name, property.content)
      else missing += tag(name)
    }
  } else if (request.type === 'propname') {
    found = [...available.values()].map(p => tag(p.name)).join('')
  } else {
    found = [...available.values()].map(p => tag(p.name, p.content)).join('')
  }

  let body = href(path)
  if (found || !missing) body += `<d:propstat><d:prop>${found}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`
  if (missing) body += `<d:propstat><d:prop>${missing}</d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>`
  return `<d:response>${body}</d:response>`
}

function statusResponse(path: string, status: string, extra = ''): string {
  return `<d:response>${href(path)}<d:status>HTTP/1.1 ${status}</d:status>${extra}</d:response>`
}

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

/** The XML body: its root element, null if there is no body, or 'invalid' */
async function readXml(c: Context): Promise<XmlElement | null | 'invalid'> {
  const body = await c.req.text()
  if (body.trim() === '') return null
  if (Buffer.byteLength(body) > MAX_XML_BYTES) return 'invalid'
  return parseXml(body) ?? 'invalid'
}

function etagList(header: string): string[] {
  return header.split(',').map(part => part.trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1'))
}

/** If-Match / If-None-Match against the resource as it stands (null: doesn't exist) */
function preconditionFails(c: Context, current: Member | null): boolean {
  const ifMatch = c.req.header('If-Match')
  if (ifMatch !== undefined) {
    if (!current) return true
    const wanted = etagList(ifMatch)
    if (!wanted.includes('*') && !wanted.includes(current.etag)) return true
  }

  const ifNoneMatch = c.req.header('If-None-Match')
  if (ifNoneMatch !== undefined && current) {
    const unwanted = etagList(ifNoneMatch)
    if (unwanted.includes('*') || unwanted.includes(current.etag)) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------

function failureResponse(error: DavFailure): Response {
  return error.condition ? davError(error.status, error.condition) : plain(error.status, error.message)
}

async function propfind(c: Context, target: Target): Promise<Response> {
  const depth = c.req.header('Depth') ?? 'infinity'
  if (depth !== '0' && depth !== '1') return davError(403, '<d:propfind-finite-depth/>')

  const root = await readXml(c)
  if (root === 'invalid' || (root && !is(root, DAV, 'propfind'))) return plain(400, 'Invalid PROPFIND body')
  const request = readPropRequest(root)
  const deep = depth === '1'
  const parts: string[] = []

  switch (target.kind) {
    case 'root':
      parts.push(propResponse(ROOT, rootProps(), request))
      if (deep) {
        parts.push(propResponse(PRINCIPAL, principalProps(), request))
        for (const home of Object.values(HOMES)) parts.push(propResponse(home.href, homeProps(home), request))
      }
      break
    case 'principal':
      parts.push(propResponse(PRINCIPAL, principalProps(), request))
      break
    case 'home':
      parts.push(propResponse(target.home.href, homeProps(target.home), request))
      if (deep) {
        for (const collection of target.home.collections()) parts.push(propResponse(collection.href, collectionProps(collection), request))
      }
      break
    case 'collection': {
      const collection = target.collection
      if (!collection) return plain(404, 'No such collection')
      parts.push(propResponse(collection.href, collectionProps(collection), request))
      if (deep) {
        for (const member of collection.list()) parts.push(propResponse(memberHref(collection, member.resource), memberProps(collection, member), request))
      }
      break
    }
    case 'member': {
      const member = target.collection?.get(target.resource)
      if (!member) return plain(404, 'Not found')
      parts.push(propResponse(memberHref(target.collection!, member.resource), memberProps(target.collection!, member), request))
      break
    }
  }
  return multistatus(parts)
}

const TOO_MANY = '<d:error><d:number-of-matches-within-limits/></d:error>'

async function report(c: Context, target: Target): Promise<Response> {
  const root = await readXml(c)
  if (!root || root === 'invalid') return plain(400, 'Invalid REPORT body')
  if (target.kind !== 'collection') return davError(403, '<d:supported-report/>')
  const collection = target.collection
  if (!collection) return plain(404, 'No such collection')

  const request = readPropRequest(root)
  const data = dataRequest(collection, request)
  const respond = (member: Member) =>
    propResponse(memberHref(collection, member.resource), memberProps(collection, member, data), request)

  if (is(root, DAV, 'sync-collection')) {
    const tokenText = (child(root, DAV, 'sync-token')?.textContent ?? '').trim()
    let since = 0
    if (tokenText !== '') {
      const number = tokenText.startsWith(SYNC_TOKEN_PREFIX) ? tokenText.slice(SYNC_TOKEN_PREFIX.length) : ''
      if (!/^\d+$/.test(number)) return davError(403, '<d:valid-sync-token/>')
      since = parseInt(number, 10)
    }

    const limitEl = child(root, DAV, 'limit')
    const limit = parseInt((limitEl && child(limitEl, DAV, 'nresults')?.textContent) || '', 10)
    const result = collection.sync(since, Number.isFinite(limit) && limit > 0 ? limit : undefined)
    if (!result) return davError(403, '<d:valid-sync-token/>')

    const parts = result.changed.map(respond)
    for (const resource of result.removed) parts.push(statusResponse(memberHref(collection, resource), '404 Not Found'))
    if (result.truncated) parts.push(statusResponse(collection.href, '507 Insufficient Storage', TOO_MANY))
    parts.push(`<d:sync-token>${SYNC_TOKEN_PREFIX}${result.token}</d:sync-token>`)
    return multistatus(parts)
  }

  if (collection.isMultiget(root)) {
    const parts: string[] = []
    for (const el of children(root, DAV, 'href')) {
      const raw = (el.textContent ?? '').trim()
      let pathname: string
      try {
        pathname = new URL(raw, 'http://localhost').pathname
      } catch {
        parts.push(statusResponse(raw, '404 Not Found'))
        continue
      }
      // Only members of the collection the report was sent to
      const wanted = resolve(pathname)
      const member = wanted?.kind === 'member' && wanted.collection?.href === collection.href ? collection.get(wanted.resource) : null
      parts.push(member ? respond(member) : statusResponse(pathname, '404 Not Found'))
    }
    return multistatus(parts)
  }

  const query = collection.query(root)
  if (!query) return davError(403, '<d:supported-report/>')

  const parts: string[] = []
  let truncated = false
  for (const member of collection.list()) {
    if (!query.matches(member)) continue
    if (query.limit !== undefined && parts.length >= query.limit) {
      truncated = true
      break
    }
    parts.push(respond(member))
  }
  if (truncated) parts.push(statusResponse(collection.href, '507 Insufficient Storage', TOO_MANY))
  return multistatus(parts)
}

function get(c: Context, target: Target, head: boolean): Response {
  if (target.kind !== 'member') {
    if (target.kind === 'collection' && !target.collection) return plain(404, 'No such collection')
    return plain(200, head ? '' : 'This is the MereMail DAV server. Point a CardDAV or CalDAV client at this address.\n')
  }

  const collection = target.collection
  const member = collection?.get(target.resource)
  if (!collection || !member) return plain(404, 'Not found')

  const headers = {
    ...DAV_HEADERS,
    'Content-Type': collection.contentType(member),
    ETag: `"${member.etag}"`,
    'Last-Modified': member.lastModified.toUTCString(),
  }
  if (etagList(c.req.header('If-None-Match') ?? '').includes(member.etag)) {
    return new Response(null, { status: 304, headers })
  }
  return new Response(head ? null : member.data(), {
    status: 200,
    headers: { ...headers, 'Content-Length': String(member.size) },
  })
}

async function put(c: Context, target: Target): Promise<Response> {
  if (target.kind !== 'member') return plain(405, 'Things can only be stored inside an address book or calendar')
  const collection = target.collection
  if (!collection) return plain(409, 'No such collection')
  if (target.resource.length > 255) return plain(400, 'Name too long')

  const tooLarge = () => davError(403, tag({ ns: collection.dataProp.ns, local: 'max-resource-size' }))
  if (parseInt(c.req.header('Content-Length') ?? '0', 10) > collection.maxBytes) return tooLarge()
  const body = await c.req.text()
  if (Buffer.byteLength(body) > collection.maxBytes) return tooLarge()

  const current = collection.get(target.resource)
  if (preconditionFails(c, current)) return plain(412, 'Precondition failed')

  try {
    const etag = collection.put(target.resource, body)
    return new Response(null, { status: current ? 204 : 201, headers: { ...DAV_HEADERS, ETag: `"${etag}"` } })
  } catch (error) {
    if (error instanceof DavFailure) return failureResponse(error)
    throw error
  }
}

function remove(c: Context, target: Target): Response {
  try {
    if (target.kind === 'collection') {
      if (!target.collection) return plain(404, 'No such collection')
      return target.collection.destroy() ? plain(204) : plain(403, 'This cannot be deleted')
    }
    if (target.kind !== 'member') return plain(403, 'Cannot be deleted')

    const current = target.collection?.get(target.resource)
    if (!current) return plain(404, 'Not found')
    if (preconditionFails(c, current)) return plain(412, 'Precondition failed')
    target.collection!.remove(target.resource)
    return plain(204)
  } catch (error) {
    if (error instanceof DavFailure) return failureResponse(error)
    throw error
  }
}

/** MKCOL (RFC 5689) and MKCALENDAR: both carry the new collection's properties in <set><prop> */
async function mkcol(c: Context, target: Target): Promise<Response> {
  if (target.kind !== 'collection') return plain(403, 'Collections can only be created in an address book or calendar home')
  if (target.collection) return plain(405, 'Already exists')
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(target.slug)) return plain(403, 'Unsupported name')

  const root = await readXml(c)
  if (root === 'invalid') return plain(400, 'Invalid body')
  const set = root && child(root, DAV, 'set')

  try {
    target.home.create(target.slug, set ? child(set, DAV, 'prop') : null)
    return plain(201)
  } catch (error) {
    if (error instanceof DavFailure) return failureResponse(error)
    throw error
  }
}

async function proppatch(c: Context, target: Target): Promise<Response> {
  if (target.kind === 'collection' && !target.collection) return plain(404, 'No such collection')
  const root = await readXml(c)
  if (!root || root === 'invalid' || !is(root, DAV, 'propertyupdate')) return plain(400, 'Invalid PROPPATCH body')

  const changes: PropChange[] = []
  for (const instruction of elements(root)) {
    const removing = is(instruction, DAV, 'remove')
    if (!removing && !is(instruction, DAV, 'set')) continue
    const prop = child(instruction, DAV, 'prop')
    for (const element of prop ? elements(prop) : []) changes.push({ name: qname(element), element, remove: removing })
  }

  // Only collections have properties that can be changed
  const outcome = target.kind === 'collection'
    ? target.collection!.proppatch(changes)
    : { accepted: [], refused: changes.map(change => change.name), apply: () => {} }

  const path = new URL(c.req.url).pathname
  const propstat = (names: QName[], status: string) =>
    names.length ? `<d:propstat><d:prop>${names.map(n => tag(n)).join('')}</d:prop><d:status>HTTP/1.1 ${status}</d:status></d:propstat>` : ''

  // All or nothing
  if (outcome.refused.length > 0) {
    return multistatus([`<d:response>${href(path)}${propstat(outcome.refused, '403 Forbidden')}${propstat(outcome.accepted, '424 Failed Dependency')}</d:response>`])
  }
  outcome.apply()
  return multistatus([`<d:response>${href(path)}${propstat(outcome.accepted, '200 OK')}</d:response>`])
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

export const davRoutes = new Hono()

davRoutes.all('*', async (c) => {
  const method = c.req.method.toUpperCase()

  // Clients probe with OPTIONS before they have credentials
  if (method === 'OPTIONS') return new Response(null, { status: 200, headers: DAV_HEADERS })

  const auth = checkAuth(c.req.header('Authorization'))
  if (auth !== 'ok') {
    // Slow down guessing, but not the first unauthenticated request every client makes
    if (auth === 'wrong') await new Promise(resolve => setTimeout(resolve, 100 + Math.random() * 100))
    return new Response('Unauthorized', {
      status: 401,
      headers: { ...DAV_HEADERS, 'WWW-Authenticate': 'Basic realm="MereMail", charset="UTF-8"' },
    })
  }

  const target = resolve(new URL(c.req.url).pathname)
  if (!target) return plain(404, 'Not found')

  switch (method) {
    case 'PROPFIND': return propfind(c, target)
    case 'REPORT': return report(c, target)
    case 'GET': return get(c, target, false)
    case 'HEAD': return get(c, target, true)
    case 'PUT': return put(c, target)
    case 'DELETE': return remove(c, target)
    case 'MKCOL':
    case 'MKCALENDAR': return mkcol(c, target)
    case 'PROPPATCH': return proppatch(c, target)
    default: return plain(405, 'Method not allowed')
  }
})

/** /.well-known/carddav and /.well-known/caldav (RFC 6764): where clients given only a host name start */
export function wellKnownRedirect(): Response {
  return new Response(null, { status: 301, headers: { Location: ROOT } })
}
