/**
 * CardDAV server (RFC 6352), mounted at /dav.
 *
 *   /dav/                              where discovery starts
 *   /dav/principal/                    the (single) user
 *   /dav/addressbooks/                 address book home
 *   /dav/addressbooks/<slug>/          an address book
 *   /dav/addressbooks/<slug>/<name>    a card
 *
 * Storage and the link to mail contacts are in ./store.
 */
import { Hono } from 'hono'
import type { Context } from 'hono'
import { createHash, timingSafeEqual } from 'crypto'
import {
  DAV, CARD, CS, XMLNS,
  parseXml, is, elements, children, child, qname, esc, tag, key,
} from './xml'
import type { XmlElement, QName } from './xml'
import {
  listBooks, getBook, isFixedBook, createBook, updateBook, deleteBook, collectionTag,
  listMembers, getMember, putCard, deleteMember, syncChanges, currentToken, CardError,
} from './store'
import type { AddressBook, Member } from './store'
import { parseVCard, unescapeText, selectProperties } from './vcard'
import type { VCardProperty } from './vcard'

const ROOT = '/dav/'
const PRINCIPAL = '/dav/principal/'
const HOME = '/dav/addressbooks/'

const MAX_CARD_BYTES = 10 * 1024 * 1024
const MAX_XML_BYTES = 1024 * 1024
const SYNC_TOKEN_PREFIX = 'urn:meremail:sync:'

const DAV_HEADERS = {
  DAV: '1, 3, addressbook, extended-mkcol',
  Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT, MKCOL',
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
  | { kind: 'root' | 'principal' | 'home' }
  | { kind: 'book'; slug: string; book: AddressBook | null }
  | { kind: 'card'; slug: string; book: AddressBook | null; resource: string }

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
  if (segments[0] !== 'addressbooks' || segments.length > 3) return null
  if (segments.length === 1) return { kind: 'home' }

  const slug = segments[1]!
  const book = getBook(slug)
  if (segments.length === 2) return { kind: 'book', slug, book }
  return { kind: 'card', slug, book, resource: segments[2]! }
}

function bookHref(book: AddressBook): string {
  return `${HOME}${encodeURIComponent(book.slug)}/`
}

function cardHref(book: AddressBook, resource: string): string {
  return bookHref(book) + encodeURIComponent(resource)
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

const REPORTS = [q(CARD, 'addressbook-multiget'), q(CARD, 'addressbook-query'), q(DAV, 'sync-collection')]
  .map(report => `<d:supported-report><d:report>${tag(report)}</d:report></d:supported-report>`).join('')

function commonProps(): [QName, string][] {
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
  return props([
    [q(DAV, 'resourcetype'), '<d:collection/><d:principal/>'],
    [q(DAV, 'displayname'), esc(getCredentials().username)],
    [q(DAV, 'principal-URL'), href(PRINCIPAL)],
    [q(CARD, 'addressbook-home-set'), href(HOME)],
    ...commonProps(),
  ])
}

function homeProps(): PropMap {
  return props([
    [q(DAV, 'resourcetype'), '<d:collection/>'],
    [q(DAV, 'displayname'), 'Address Books'],
    ...commonProps(),
  ])
}

function bookProps(book: AddressBook): PropMap {
  const entries: [QName, string][] = [
    [q(DAV, 'resourcetype'), '<d:collection/><card:addressbook/>'],
    [q(DAV, 'displayname'), esc(book.name)],
    [q(DAV, 'supported-report-set'), REPORTS],
    [q(DAV, 'sync-token'), SYNC_TOKEN_PREFIX + currentToken()],
    [q(CS, 'getctag'), esc(collectionTag(book))],
    [q(CARD, 'supported-address-data'), '<card:address-data-type content-type="text/vcard" version="3.0"/>'],
    [q(CARD, 'max-resource-size'), String(MAX_CARD_BYTES)],
    ...commonProps(),
  ]
  if (book.description) entries.push([q(CARD, 'addressbook-description'), esc(book.description)])
  return props(entries)
}

function cardProps(member: Member, addressData?: { only: string[] }): PropMap {
  const entries: [QName, string][] = [
    [q(DAV, 'resourcetype'), ''],
    [q(DAV, 'getetag'), esc(`"${member.etag}"`)],
    [q(DAV, 'getcontenttype'), 'text/vcard; charset=utf-8'],
    [q(DAV, 'getcontentlength'), String(member.size)],
    [q(DAV, 'getlastmodified'), member.lastModified.toUTCString()],
    ...commonProps(),
  ]
  if (addressData) {
    const data = addressData.only.length > 0 ? selectProperties(member.data(), addressData.only) : member.data()
    entries.push([q(CARD, 'address-data'), esc(data)])
  }
  return props(entries)
}

/** What a PROPFIND or REPORT asked to be returned */
type PropRequest =
  | { type: 'allprop' | 'propname' }
  | { type: 'prop'; names: QName[]; addressData?: { only: string[] } }

function readPropRequest(root: XmlElement | null): PropRequest {
  if (!root) return { type: 'allprop' }
  if (child(root, DAV, 'propname')) return { type: 'propname' }

  const prop = child(root, DAV, 'prop')
  if (!prop) return { type: 'allprop' }

  const requested = elements(prop)
  const addressData = requested.find(el => is(el, CARD, 'address-data'))
  return {
    type: 'prop',
    names: requested.map(qname),
    addressData: addressData && {
      only: children(addressData, CARD, 'prop').map(el => el.getAttribute('name') ?? '').filter(Boolean),
    },
  }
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
        parts.push(propResponse(HOME, homeProps(), request))
      }
      break
    case 'principal':
      parts.push(propResponse(PRINCIPAL, principalProps(), request))
      break
    case 'home':
      parts.push(propResponse(HOME, homeProps(), request))
      if (deep) for (const book of listBooks()) parts.push(propResponse(bookHref(book), bookProps(book), request))
      break
    case 'book': {
      const book = target.book
      if (!book) return plain(404, 'No such address book')
      parts.push(propResponse(bookHref(book), bookProps(book), request))
      if (deep) for (const member of listMembers(book)) parts.push(propResponse(cardHref(book, member.resource), cardProps(member), request))
      break
    }
    case 'card': {
      const member = target.book && getMember(target.book, target.resource)
      if (!member) return plain(404, 'No such card')
      parts.push(propResponse(cardHref(target.book!, member.resource), cardProps(member), request))
      break
    }
  }
  return multistatus(parts)
}

function textMatches(condition: XmlElement, value: string): boolean {
  const needle = (condition.textContent ?? '').toLowerCase()
  const haystack = value.toLowerCase()
  let result: boolean
  switch (condition.getAttribute('match-type') ?? 'contains') {
    case 'equals': result = haystack === needle; break
    case 'starts-with': result = haystack.startsWith(needle); break
    case 'ends-with': result = haystack.endsWith(needle); break
    default: result = haystack.includes(needle)
  }
  return condition.getAttribute('negate-condition') === 'yes' ? !result : result
}

function propFilterMatches(filter: XmlElement, properties: VCardProperty[]): boolean {
  const name = (filter.getAttribute('name') ?? '').toUpperCase()
  const instances = properties.filter(p => p.name === name)
  if (child(filter, CARD, 'is-not-defined')) return instances.length === 0

  const conditions = elements(filter).filter(el => is(el, CARD, 'text-match') || is(el, CARD, 'param-filter'))
  if (conditions.length === 0) return instances.length > 0

  const all = filter.getAttribute('test') === 'allof'
  return instances.some(instance => {
    const results = conditions.map(condition => {
      if (is(condition, CARD, 'text-match')) return textMatches(condition, unescapeText(instance.value))

      const values = instance.params[(condition.getAttribute('name') ?? '').toUpperCase()]
      if (child(condition, CARD, 'is-not-defined')) return !values
      const match = child(condition, CARD, 'text-match')
      if (!match) return !!values
      return (values ?? []).some(value => textMatches(match, value))
    })
    return all ? results.every(Boolean) : results.some(Boolean)
  })
}

function filterMatches(filter: XmlElement | null, vcard: string): boolean {
  const propFilters = filter ? children(filter, CARD, 'prop-filter') : []
  if (propFilters.length === 0) return true
  const properties = parseVCard(vcard)
  if (!properties) return false
  const results = propFilters.map(propFilter => propFilterMatches(propFilter, properties))
  return filter!.getAttribute('test') === 'allof' ? results.every(Boolean) : results.some(Boolean)
}

function readLimit(root: XmlElement, ns: string): number | undefined {
  const limit = child(root, ns, 'limit')
  const text = limit && child(limit, ns, 'nresults')?.textContent
  const value = text ? parseInt(text, 10) : NaN
  return Number.isFinite(value) && value > 0 ? value : undefined
}

const TOO_MANY = '<d:error><d:number-of-matches-within-limits/></d:error>'

async function report(c: Context, target: Target): Promise<Response> {
  const root = await readXml(c)
  if (!root || root === 'invalid') return plain(400, 'Invalid REPORT body')
  if (target.kind !== 'book') return davError(403, '<d:supported-report/>')
  const book = target.book
  if (!book) return plain(404, 'No such address book')

  const request = readPropRequest(root)
  const respond = (member: Member) =>
    propResponse(cardHref(book, member.resource), cardProps(member, request.type === 'prop' ? request.addressData : undefined), request)

  if (is(root, DAV, 'sync-collection')) {
    const tokenText = (child(root, DAV, 'sync-token')?.textContent ?? '').trim()
    let since = 0
    if (tokenText !== '') {
      const number = tokenText.startsWith(SYNC_TOKEN_PREFIX) ? tokenText.slice(SYNC_TOKEN_PREFIX.length) : ''
      if (!/^\d+$/.test(number)) return davError(403, '<d:valid-sync-token/>')
      since = parseInt(number, 10)
    }

    const result = syncChanges(book, since, readLimit(root, DAV))
    if (!result) return davError(403, '<d:valid-sync-token/>')

    const parts = result.changed.map(respond)
    for (const resource of result.removed) parts.push(statusResponse(cardHref(book, resource), '404 Not Found'))
    if (result.truncated) parts.push(statusResponse(bookHref(book), '507 Insufficient Storage', TOO_MANY))
    parts.push(`<d:sync-token>${SYNC_TOKEN_PREFIX}${result.token}</d:sync-token>`)
    return multistatus(parts)
  }

  if (is(root, CARD, 'addressbook-multiget')) {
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
      const wanted = resolve(pathname)
      const member = wanted?.kind === 'card' && wanted.book?.id === book.id ? getMember(book, wanted.resource) : null
      parts.push(member ? respond(member) : statusResponse(pathname, '404 Not Found'))
    }
    return multistatus(parts)
  }

  if (is(root, CARD, 'addressbook-query')) {
    const filter = child(root, CARD, 'filter')
    const limit = readLimit(root, CARD)
    const parts: string[] = []
    let truncated = false
    for (const member of listMembers(book)) {
      if (!filterMatches(filter, member.data())) continue
      if (limit !== undefined && parts.length >= limit) {
        truncated = true
        break
      }
      parts.push(respond(member))
    }
    if (truncated) parts.push(statusResponse(bookHref(book), '507 Insufficient Storage', TOO_MANY))
    return multistatus(parts)
  }

  return davError(403, '<d:supported-report/>')
}

function get(c: Context, target: Target, head: boolean): Response {
  if (target.kind !== 'card') {
    if (target.kind === 'book' && !target.book) return plain(404, 'No such address book')
    return plain(200, head ? '' : 'This is the MereMail CardDAV server. Point a CardDAV client at this address.\n')
  }

  const member = target.book && getMember(target.book, target.resource)
  if (!member) return plain(404, 'No such card')

  const headers = {
    ...DAV_HEADERS,
    'Content-Type': 'text/vcard; charset=utf-8',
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
  if (target.kind !== 'card') return plain(405, 'Cards can only be stored inside an address book')
  const book = target.book
  if (!book) return plain(409, 'No such address book')
  if (target.resource.length > 255) return plain(400, 'Name too long')

  const tooLarge = () => davError(403, '<card:max-resource-size/>')
  if (parseInt(c.req.header('Content-Length') ?? '0', 10) > MAX_CARD_BYTES) return tooLarge()
  const body = await c.req.text()
  if (Buffer.byteLength(body) > MAX_CARD_BYTES) return tooLarge()

  const current = getMember(book, target.resource)
  if (preconditionFails(c, current)) return plain(412, 'Precondition failed')

  try {
    const { etag } = putCard(book, target.resource, body)
    return new Response(null, { status: current ? 204 : 201, headers: { ...DAV_HEADERS, ETag: `"${etag}"` } })
  } catch (error) {
    if (!(error instanceof CardError)) throw error
    if (error.code === 'uid-conflict') {
      return davError(409, `<card:no-uid-conflict>${href(cardHref(book, error.conflictingResource!))}</card:no-uid-conflict>`)
    }
    return davError(403, '<card:valid-address-data/>')
  }
}

function remove(c: Context, target: Target): Response {
  if (target.kind === 'book') {
    if (!target.book) return plain(404, 'No such address book')
    if (isFixedBook(target.book)) return plain(403, 'This address book cannot be deleted')
    deleteBook(target.book)
    return plain(204)
  }
  if (target.kind !== 'card') return plain(403, 'Cannot be deleted')

  const current = target.book && getMember(target.book, target.resource)
  if (!current) return plain(404, 'No such card')
  if (preconditionFails(c, current)) return plain(412, 'Precondition failed')
  deleteMember(target.book!, target.resource)
  return plain(204)
}

/** displayname and description out of a <prop> element; `unknown` lists anything else in it */
function readBookProps(prop: XmlElement | null) {
  const result: { name?: string; description?: string; types?: XmlElement; unknown: QName[] } = { unknown: [] }
  for (const el of prop ? elements(prop) : []) {
    if (is(el, DAV, 'displayname')) result.name = (el.textContent ?? '').trim()
    else if (is(el, CARD, 'addressbook-description')) result.description = (el.textContent ?? '').trim()
    else if (is(el, DAV, 'resourcetype')) result.types = el
    else result.unknown.push(qname(el))
  }
  return result
}

async function mkcol(c: Context, target: Target): Promise<Response> {
  if (target.kind !== 'book') return plain(403, 'Address books can only be created in the address book home')
  if (target.book) return plain(405, 'Already exists')
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(target.slug)) return plain(403, 'Unsupported address book name')

  const root = await readXml(c)
  if (root === 'invalid') return plain(400, 'Invalid MKCOL body')
  const set = root && child(root, DAV, 'set')
  const wanted = readBookProps(set ? child(set, DAV, 'prop') : null)
  if (wanted.types && !child(wanted.types, CARD, 'addressbook')) {
    return davError(403, '<d:valid-resourcetype/>')
  }

  createBook(target.slug, wanted.name || target.slug, wanted.description || null)
  return plain(201)
}

async function proppatch(c: Context, target: Target): Promise<Response> {
  if (target.kind === 'book' && !target.book) return plain(404, 'No such address book')
  const root = await readXml(c)
  if (!root || root === 'invalid' || !is(root, DAV, 'propertyupdate')) return plain(400, 'Invalid PROPPATCH body')

  const changes: { name?: string; description?: string | null } = {}
  const accepted: QName[] = []
  const refused: QName[] = []

  for (const instruction of elements(root)) {
    const removing = is(instruction, DAV, 'remove')
    if (!removing && !is(instruction, DAV, 'set')) continue
    const wanted = readBookProps(child(instruction, DAV, 'prop'))
    refused.push(...wanted.unknown)
    if (wanted.types) refused.push(q(DAV, 'resourcetype'))

    if (wanted.name !== undefined) {
      // An address book must keep a name
      if (removing || !wanted.name) refused.push(q(DAV, 'displayname'))
      else {
        changes.name = wanted.name
        accepted.push(q(DAV, 'displayname'))
      }
    }
    if (wanted.description !== undefined) {
      changes.description = removing ? null : wanted.description || null
      accepted.push(q(CARD, 'addressbook-description'))
    }
  }

  const path = new URL(c.req.url).pathname
  const propstat = (names: QName[], status: string) =>
    names.length ? `<d:propstat><d:prop>${names.map(n => tag(n)).join('')}</d:prop><d:status>HTTP/1.1 ${status}</d:status></d:propstat>` : ''

  // All or nothing: only address books take changes, and only if every one is allowed
  if (target.kind !== 'book' || refused.length > 0) {
    return multistatus([`<d:response>${href(path)}${propstat(refused.length ? refused : accepted, '403 Forbidden')}${refused.length ? propstat(accepted, '424 Failed Dependency') : ''}</d:response>`])
  }

  updateBook(target.book!, changes)
  return multistatus([`<d:response>${href(path)}${propstat(accepted, '200 OK')}</d:response>`])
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
    case 'MKCOL': return mkcol(c, target)
    case 'PROPPATCH': return proppatch(c, target)
    default: return plain(405, 'Method not allowed')
  }
})

/** /.well-known/carddav (RFC 6764): where clients given only a host name start */
export function wellKnownRedirect(): Response {
  return new Response(null, { status: 301, headers: { Location: ROOT } })
}
