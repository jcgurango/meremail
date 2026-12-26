import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { Hono } from 'hono'
import { sqlite } from '@meremail/shared'
import { setupDatabase, receive, ME } from './helpers'
import { davRoutes } from '../src/dav/routes'
import { addressBooksRoutes } from '../src/routes/address-books'
import { changes as feedChanges } from '../src/sync/feed'
import { parseVCard, cardEmails, cardName, contactVCard } from '../src/dav/vcard'

const app = new Hono()
app.route('/dav', davRoutes)
app.route('/api/address-books', addressBooksRoutes)

const DEFAULT = '/dav/addressbooks/default/'
const EMAIL = '/dav/addressbooks/email-contacts/'

interface DavResponse {
  status: number
  text: string
  headers: Headers
}

async function dav(method: string, path: string, options: { body?: string; headers?: Record<string, string> } = {}): Promise<DavResponse> {
  const res = await app.request(path, { method, body: options.body, headers: options.headers })
  return { status: res.status, text: await res.text(), headers: res.headers }
}

function propfind(path: string, props: string, depth = '0') {
  return dav('PROPFIND', path, {
    headers: { Depth: depth },
    body: `<propfind xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav" xmlns:CS="http://calendarserver.org/ns/"><prop>${props}</prop></propfind>`,
  })
}

function report(path: string, body: string) {
  return dav('REPORT', path, { body })
}

/** Each <response> of a multistatus: href, status (of the response or its first propstat) and raw XML */
function responses(xml: string): { href: string; status: string; xml: string }[] {
  return [...xml.matchAll(/<d:response>(.*?)<\/d:response>/gs)].map(match => ({
    href: /<d:href>(.*?)<\/d:href>/.exec(match[1]!)![1]!,
    status: /<d:status>HTTP\/1\.1 (\d+)/.exec(match[1]!)![1]!,
    xml: match[1]!,
  }))
}

function vcard(uid: string, name: string, emails: string[], extra: string[] = []): string {
  return [
    'BEGIN:VCARD', 'VERSION:3.0', `UID:${uid}`, `FN:${name}`, `N:;${name};;;`,
    ...emails.map(email => `EMAIL;TYPE=INTERNET:${email}`),
    ...extra,
    'END:VCARD', '',
  ].join('\r\n')
}

function putCard(path: string, body: string, headers: Record<string, string> = {}) {
  return dav('PUT', path, { body, headers: { 'Content-Type': 'text/vcard; charset=utf-8', ...headers } })
}

function contact(email: string) {
  return sqlite.prepare(`
    SELECT id, name, card_id AS cardId, hidden_from_address_book AS hidden FROM contacts WHERE email = ?
  `).get(email) as { id: number; name: string | null; cardId: number | null; hidden: number } | undefined
}

async function sync(path: string, token = '', limit?: number) {
  const res = await report(path, `<sync-collection xmlns="DAV:"><sync-token>${token}</sync-token><sync-level>1</sync-level>${
    limit ? `<limit><nresults>${limit}</nresults></limit>` : ''
  }<prop><getetag/></prop></sync-collection>`)
  const all = res.status === 207 ? responses(res.text) : []
  return {
    status: res.status,
    text: res.text,
    token: /<d:sync-token>(.*?)<\/d:sync-token>/.exec(res.text)?.[1] ?? '',
    changed: all.filter(r => r.status === '200').map(r => r.href),
    removed: all.filter(r => r.status === '404').map(r => r.href),
    truncated: all.some(r => r.status === '507'),
  }
}

async function emailBookHrefs(): Promise<string[]> {
  const res = await propfind(EMAIL, '<getetag/>', '1')
  return responses(res.text).map(r => r.href).filter(href => href !== EMAIL)
}

let alice: number
let bob: number

beforeAll(async () => {
  setupDatabase()
  await receive({ from: { email: 'alice@example.com', name: 'Alice Archer' } })
  await receive({ from: { email: 'bob@example.com', name: 'Bob' } })
  alice = contact('alice@example.com')!.id
  bob = contact('bob@example.com')!.id
})

// The repo's .env may carry real credentials; the tests use their own
process.env.AUTH_USERNAME = 'admin'
delete process.env.AUTH_PASSWORD
delete process.env.DAV_PASSWORD

afterEach(() => {
  delete process.env.AUTH_PASSWORD
  delete process.env.DAV_PASSWORD
})

describe('vCard handling', () => {
  it('reads folded lines, groups, parameters and escapes', () => {
    const properties = parseVCard([
      'BEGIN:VCARD', 'VERSION:3.0',
      'FN:Smith\\, Jo',
      'item1.EMAIL;TYPE="INTERNET,HOME";PREF:Jo.Smith@Exam',
      ' ple.com',
      'EMAIL:jo.smith@example.com',
      'EMAIL:not an address',
      'END:VCARD',
    ].join('\r\n'))!
    expect(cardName(properties)).toBe('Smith, Jo')
    expect(cardEmails(properties)).toEqual(['jo.smith@example.com'])
    const email = properties.find(p => p.name === 'EMAIL')!
    expect(email.group).toBe('item1')
    expect(email.params.TYPE).toEqual(['INTERNET', 'HOME', 'PREF'])
  })

  it('rejects text that is not a single vCard', () => {
    expect(parseVCard('hello')).toBeNull()
    expect(parseVCard('BEGIN:VCARD\r\nFN:A\r\nEND:VCARD\r\nBEGIN:VCARD\r\nFN:B\r\nEND:VCARD')).toBeNull()
  })

  it('generates a card that parses back', () => {
    const properties = parseVCard(contactVCard({ id: 7, name: 'Ana; María, "the" López', email: 'ana@example.com' }))!
    expect(cardName(properties)).toBe('Ana; María, "the" López')
    expect(cardEmails(properties)).toEqual(['ana@example.com'])
  })
})

describe('authentication', () => {
  it('asks for credentials when a password is configured', async () => {
    process.env.AUTH_PASSWORD = 'secret'
    const res = await dav('PROPFIND', '/dav/', { headers: { Depth: '0' } })
    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toContain('Basic')

    const basic = (user: string, password: string) => ({ Depth: '0', Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` })
    expect((await dav('PROPFIND', '/dav/', { headers: basic('admin', 'wrong') })).status).toBe(401)
    expect((await dav('PROPFIND', '/dav/', { headers: basic('admin', 'secret') })).status).toBe(207)
  })

  it('uses DAV_PASSWORD instead of the web password when set', async () => {
    process.env.AUTH_PASSWORD = 'secret'
    process.env.DAV_PASSWORD = 'device:pass'
    const basic = (password: string) => ({ Depth: '0', Authorization: `Basic ${Buffer.from(`admin:${password}`).toString('base64')}` })
    expect((await dav('PROPFIND', '/dav/', { headers: basic('secret') })).status).toBe(401)
    expect((await dav('PROPFIND', '/dav/', { headers: basic('device:pass') })).status).toBe(207)
  })

  it('answers OPTIONS without credentials', async () => {
    process.env.AUTH_PASSWORD = 'secret'
    const res = await dav('OPTIONS', '/dav/')
    expect(res.status).toBe(200)
    expect(res.headers.get('DAV')).toContain('addressbook')
  })
})

describe('discovery', () => {
  it('leads from the root to the address books', async () => {
    const root = await propfind('/dav/', '<current-user-principal/>')
    expect(root.status).toBe(207)
    expect(root.text).toContain('<d:current-user-principal><d:href>/dav/principal/</d:href>')

    const principal = await propfind('/dav/principal/', '<C:addressbook-home-set/>')
    expect(principal.text).toContain('<card:addressbook-home-set><d:href>/dav/addressbooks/</d:href>')

    const home = await propfind('/dav/addressbooks/', '<resourcetype/><displayname/><CS:getctag/><sync-token/><supported-report-set/>', '1')
    const books = responses(home.text).filter(r => r.xml.includes('<card:addressbook/>'))
    expect(books.map(b => b.href)).toEqual([DEFAULT, EMAIL])
    expect(books[0]!.xml).toContain('<d:displayname>Default</d:displayname>')
    expect(books[1]!.xml).toContain('<d:displayname>Email Contacts</d:displayname>')
    expect(books[1]!.xml).toContain('<d:sync-collection/>')
  })

  it('reports unknown properties as not found, in the namespace asked for', async () => {
    const res = await propfind(DEFAULT, '<displayname/><x:colour xmlns:x="http://example.com/ns"/>')
    expect(res.text).toContain('<colour xmlns="http://example.com/ns"/>')
    expect(res.text).toContain('404 Not Found')
    expect(res.text).toContain('<d:displayname>Default</d:displayname>')
  })

  it('refuses unbounded listings and malformed bodies', async () => {
    expect((await dav('PROPFIND', '/dav/')).status).toBe(403)
    expect((await dav('PROPFIND', '/dav/', { headers: { Depth: '0' }, body: '<propfind' })).status).toBe(400)
    expect((await dav('PROPFIND', '/dav/', { headers: { Depth: '0' }, body: '<!DOCTYPE x [<!ENTITY a "b">]><propfind xmlns="DAV:"/>' })).status).toBe(400)
    expect((await dav('PROPFIND', '/dav/nowhere/', { headers: { Depth: '0' } })).status).toBe(404)
  })
})

describe('Email Contacts', () => {
  it('shows mail contacts as generated cards, leaving out identities', async () => {
    const hrefs = await emailBookHrefs()
    expect(hrefs).toContain(`${EMAIL}contact-${alice}.vcf`)
    expect(hrefs).toContain(`${EMAIL}contact-${bob}.vcf`)
    expect(hrefs).not.toContain(`${EMAIL}contact-${contact(ME.email)!.id}.vcf`)

    const res = await dav('GET', `${EMAIL}contact-${alice}.vcf`)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toContain('text/vcard')
    expect(res.text).toContain('FN:Alice Archer')
    expect(res.text).toContain('N:Archer;Alice;;;')
    expect(res.text).toContain('EMAIL;TYPE=INTERNET:alice@example.com')
  })

  it('changes the ETag when the contact is renamed', async () => {
    await receive({ from: { email: 'carol@example.com' } })
    const carol = contact('carol@example.com')!.id
    const before = (await dav('GET', `${EMAIL}contact-${carol}.vcf`)).headers.get('ETag')
    sqlite.prepare('UPDATE contacts SET name = ? WHERE id = ?').run('Carol', carol)
    const after = await dav('GET', `${EMAIL}contact-${carol}.vcf`)
    expect(after.headers.get('ETag')).not.toBe(before)
    expect(after.text).toContain('FN:Carol')
  })

  it('keeps a card a device edits at the same address', async () => {
    await receive({ from: { email: 'dave@example.com', name: 'Dave' } })
    const dave = contact('dave@example.com')!.id
    const path = `${EMAIL}contact-${dave}.vcf`
    const generated = await dav('GET', path)

    const stale = await putCard(path, vcard(`meremail-contact-${dave}`, 'Dave D', ['dave@example.com']), { 'If-Match': '"something-else"' })
    expect(stale.status).toBe(412)

    const edited = await putCard(path, vcard(`meremail-contact-${dave}`, 'Dave Dunn', ['dave@example.com'], ['TEL:+1 555 0100']), { 'If-Match': generated.headers.get('ETag')! })
    expect(edited.status).toBe(204)

    const stored = await dav('GET', path)
    expect(stored.text).toContain('TEL:+1 555 0100')
    expect(stored.headers.get('ETag')).toBe(edited.headers.get('ETag'))
    expect(contact('dave@example.com')!.name).toBe('Dave Dunn')
    expect((await emailBookHrefs()).filter(href => href === path)).toHaveLength(1)
  })

  it('does not bring back a contact a device deleted', async () => {
    await receive({ from: { email: 'noreply@example.com', name: 'Robot' } })
    const robot = contact('noreply@example.com')!.id
    const path = `${EMAIL}contact-${robot}.vcf`
    const start = await sync(EMAIL)

    expect((await dav('DELETE', path)).status).toBe(204)
    expect((await dav('GET', path)).status).toBe(404)
    expect(contact('noreply@example.com')!.hidden).toBe(1)

    await receive({ from: { email: 'noreply@example.com', name: 'Robot' } })
    expect(await emailBookHrefs()).not.toContain(path)
    expect((await sync(EMAIL, start.token)).removed).toEqual([path])
  })

  it('does not bring back an edited card that was deleted', async () => {
    const dave = contact('dave@example.com')!.id
    const path = `${EMAIL}contact-${dave}.vcf`
    expect((await dav('DELETE', path)).status).toBe(204)
    expect((await dav('GET', path)).status).toBe(404)
    expect(contact('dave@example.com')).toMatchObject({ cardId: null, hidden: 1 })
  })
})

describe('cards and mail contacts', () => {
  const path = `${DEFAULT}alice.vcf`

  it('moves a contact out of Email Contacts when a card lists its address', async () => {
    const res = await putCard(path, vcard('uid-alice', 'Alice A. Archer', ['Alice@Example.com', 'alice@work.example']), { 'If-None-Match': '*' })
    expect(res.status).toBe(201)
    expect(res.headers.get('ETag')).toMatch(/^"[0-9a-f]{40}"$/)

    expect(await emailBookHrefs()).not.toContain(`${EMAIL}contact-${alice}.vcf`)
    expect(contact('alice@example.com')).toMatchObject({ id: alice, name: 'Alice A. Archer' })
    expect(contact('alice@example.com')!.cardId).not.toBeNull()

    // An address mail has never seen becomes a contact, so it can be picked when composing
    const work = contact('alice@work.example')!
    expect(work).toMatchObject({ name: 'Alice A. Archer', cardId: contact('alice@example.com')!.cardId })
    expect(await emailBookHrefs()).not.toContain(`${EMAIL}contact-${work.id}.vcf`)
  })

  it('sends the new name to the web client', () => {
    const page = feedChanges(0)
    if ('reset' in page) throw new Error('unexpected reset')
    expect(page.contacts.find(c => c.id === alice)!.name).toBe('Alice A. Archer')
  })

  it('refuses to create over an existing card, or update a changed one', async () => {
    expect((await putCard(path, vcard('uid-alice', 'X', []), { 'If-None-Match': '*' })).status).toBe(412)
    expect((await putCard(path, vcard('uid-alice', 'X', []), { 'If-Match': '"0000"' })).status).toBe(412)
  })

  it('lets go of an address removed from the card', async () => {
    const etag = (await dav('GET', path)).headers.get('ETag')!
    const res = await putCard(path, vcard('uid-alice', 'Alice A. Archer', ['alice@example.com']), { 'If-Match': etag })
    expect(res.status).toBe(204)
    // Never used by mail, so nothing is left behind
    expect(contact('alice@work.example')).toBeUndefined()
    expect(contact('alice@example.com')!.cardId).not.toBeNull()
  })

  it('leaves identities alone', async () => {
    const before = contact(ME.email)!
    await putCard(`${DEFAULT}me.vcf`, vcard('uid-me', 'Somebody Else', [ME.email]))
    expect(contact(ME.email)).toEqual(before)
    await dav('DELETE', `${DEFAULT}me.vcf`)
    expect(contact(ME.email)).toEqual(before)
  })

  it('hands the contact to another card that lists it, then back to Email Contacts', async () => {
    await putCard(`${DEFAULT}alice-2.vcf`, vcard('uid-alice-2', 'Alice Duplicate', ['alice@example.com']))
    expect(contact('alice@example.com')!.name).toBe('Alice A. Archer')

    expect((await dav('DELETE', path)).status).toBe(204)
    expect(contact('alice@example.com')!.name).toBe('Alice Duplicate')
    expect(await emailBookHrefs()).not.toContain(`${EMAIL}contact-${alice}.vcf`)

    expect((await dav('DELETE', `${DEFAULT}alice-2.vcf`)).status).toBe(204)
    expect(contact('alice@example.com')).toMatchObject({ cardId: null, hidden: 0 })
    expect(await emailBookHrefs()).toContain(`${EMAIL}contact-${alice}.vcf`)
    expect((await dav('DELETE', path)).status).toBe(404)
  })

  it('rejects bad cards and duplicate UIDs', async () => {
    const invalid = await putCard(`${DEFAULT}bad.vcf`, 'not a vcard')
    expect(invalid.status).toBe(403)
    expect(invalid.text).toContain('valid-address-data')

    expect((await putCard(`${DEFAULT}one.vcf`, vcard('same-uid', 'One', []))).status).toBe(201)
    const conflict = await putCard(`${DEFAULT}two.vcf`, vcard('same-uid', 'Two', []))
    expect(conflict.status).toBe(409)
    expect(conflict.text).toContain(`<d:href>${DEFAULT}one.vcf</d:href>`)
    await dav('DELETE', `${DEFAULT}one.vcf`)

    expect((await putCard('/dav/addressbooks/missing/x.vcf', vcard('x', 'X', []))).status).toBe(409)
  })

  it('handles names that need escaping in URLs and XML', async () => {
    const name = 'a b&c<d>.vcf'
    const encoded = `${DEFAULT}${encodeURIComponent(name)}`
    expect((await putCard(encoded, vcard('odd', 'Tom & <Jerry>', []))).status).toBe(201)
    const listing = await propfind(DEFAULT, '<getetag/>', '1')
    expect(responses(listing.text).map(r => r.href)).toContain(encoded)
    const got = await report(DEFAULT, `<C:addressbook-multiget xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><prop><C:address-data/></prop><href>${encoded}</href></C:addressbook-multiget>`)
    expect(got.text).toContain('FN:Tom &amp; &lt;Jerry&gt;')
    expect((await dav('DELETE', encoded)).status).toBe(204)
  })
})

describe('reports', () => {
  beforeAll(async () => {
    await putCard(`${DEFAULT}eve.vcf`, vcard('uid-eve', 'Eve Evans', ['eve@example.org'], ['TEL;TYPE=CELL:+44 20 7946 0000']))
    await putCard(`${DEFAULT}frank.vcf`, vcard('uid-frank', 'Frank', []))
  })

  it('fetches several cards at once', async () => {
    const res = await report(DEFAULT, `<C:addressbook-multiget xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">
      <prop><getetag/><C:address-data/></prop>
      <href>${DEFAULT}eve.vcf</href><href>http://mail.example${DEFAULT}frank.vcf</href><href>${DEFAULT}gone.vcf</href><href>${EMAIL}contact-${bob}.vcf</href>
    </C:addressbook-multiget>`)
    const all = responses(res.text)
    expect(all.map(r => [r.href, r.status])).toEqual([
      [`${DEFAULT}eve.vcf`, '200'], [`${DEFAULT}frank.vcf`, '200'], [`${DEFAULT}gone.vcf`, '404'],
      // A card in a different address book is not this one's to give
      [`${EMAIL}contact-${bob}.vcf`, '404'],
    ])
    expect(all[0]!.xml).toContain('FN:Eve Evans')
  })

  it('returns only the properties asked for', async () => {
    const res = await report(DEFAULT, `<C:addressbook-multiget xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">
      <prop><C:address-data><C:prop name="FN"/></C:address-data></prop><href>${DEFAULT}eve.vcf</href>
    </C:addressbook-multiget>`)
    expect(res.text).toContain('FN:Eve Evans')
    expect(res.text).not.toContain('TEL')
  })

  it('filters by property text', async () => {
    const query = (filter: string, extra = '') => report(DEFAULT, `<C:addressbook-query xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">
      <prop><getetag/></prop><C:filter>${filter}</C:filter>${extra}</C:addressbook-query>`)
    const hrefs = async (filter: string) => responses((await query(filter)).text).map(r => r.href)

    expect(await hrefs('<C:prop-filter name="FN"><C:text-match match-type="starts-with">eve</C:text-match></C:prop-filter>')).toEqual([`${DEFAULT}eve.vcf`])
    expect(await hrefs('<C:prop-filter name="EMAIL"><C:is-not-defined/></C:prop-filter>')).toEqual([`${DEFAULT}frank.vcf`])
    expect(await hrefs('<C:prop-filter name="TEL"><C:param-filter name="TYPE"><C:text-match>cell</C:text-match></C:param-filter></C:prop-filter>')).toEqual([`${DEFAULT}eve.vcf`])
    expect(await hrefs('<C:prop-filter name="FN"><C:text-match negate-condition="yes">eve</C:text-match></C:prop-filter>')).toEqual([`${DEFAULT}frank.vcf`])
    expect(await hrefs('')).toHaveLength(2)

    const limited = responses((await query('', '<C:limit><C:nresults>1</C:nresults></C:limit>')).text)
    expect(limited.map(r => r.status)).toEqual(['200', '507'])
  })

  it('searches the generated cards too', async () => {
    const res = await report(EMAIL, `<C:addressbook-query xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">
      <prop><C:address-data/></prop><C:filter><C:prop-filter name="EMAIL"><C:text-match match-type="equals">bob@example.com</C:text-match></C:prop-filter></C:filter>
    </C:addressbook-query>`)
    expect(responses(res.text).map(r => r.href)).toEqual([`${EMAIL}contact-${bob}.vcf`])
  })
})

describe('sync-collection', () => {
  it('lists everything first, then only what changed', async () => {
    const first = await sync(DEFAULT)
    expect(first.status).toBe(207)
    expect(first.changed.sort()).toEqual([`${DEFAULT}eve.vcf`, `${DEFAULT}frank.vcf`])
    expect(first.removed).toEqual([])
    expect(first.token).toMatch(/^urn:meremail:sync:\d+$/)

    expect(await sync(DEFAULT, first.token)).toMatchObject({ changed: [], removed: [] })

    await putCard(`${DEFAULT}grace.vcf`, vcard('uid-grace', 'Grace', []))
    await putCard(`${DEFAULT}frank.vcf`, vcard('uid-frank', 'Frank F', []))
    await dav('DELETE', `${DEFAULT}eve.vcf`)

    const second = await sync(DEFAULT, first.token)
    expect(second.changed).toEqual([`${DEFAULT}grace.vcf`, `${DEFAULT}frank.vcf`])
    expect(second.removed).toEqual([`${DEFAULT}eve.vcf`])
    expect(await sync(DEFAULT, second.token)).toMatchObject({ changed: [], removed: [] })
  })

  it('reports a card deleted and created again as changed, not removed', async () => {
    const start = await sync(DEFAULT)
    await dav('DELETE', `${DEFAULT}grace.vcf`)
    await putCard(`${DEFAULT}grace.vcf`, vcard('uid-grace', 'Grace Again', []))
    expect(await sync(DEFAULT, start.token)).toMatchObject({ changed: [`${DEFAULT}grace.vcf`], removed: [] })
  })

  it('follows contacts in and out of Email Contacts', async () => {
    const start = await sync(EMAIL)
    expect(start.changed).toContain(`${EMAIL}contact-${bob}.vcf`)

    await receive({ from: { email: 'heidi@example.com', name: 'Heidi' } })
    const heidi = contact('heidi@example.com')!.id
    const arrived = await sync(EMAIL, start.token)
    expect(arrived).toMatchObject({ changed: [`${EMAIL}contact-${heidi}.vcf`], removed: [] })

    await putCard(`${DEFAULT}heidi.vcf`, vcard('uid-heidi', 'Heidi H', ['heidi@example.com']))
    const taken = await sync(EMAIL, arrived.token)
    expect(taken).toMatchObject({ changed: [], removed: [`${EMAIL}contact-${heidi}.vcf`] })

    await dav('DELETE', `${DEFAULT}heidi.vcf`)
    const back = await sync(EMAIL, taken.token)
    expect(back).toMatchObject({ changed: [`${EMAIL}contact-${heidi}.vcf`], removed: [] })
  })

  it('never reports an edited card as removed when its contact changes', async () => {
    const path = `${EMAIL}contact-${bob}.vcf`
    await putCard(path, vcard(`meremail-contact-${bob}`, 'Bob B', ['bob@example.com'], ['NOTE:hello']))
    const start = await sync(EMAIL)
    sqlite.prepare('UPDATE contacts SET is_default_identity = is_default_identity WHERE id = ?').run(bob)
    expect(await sync(EMAIL, start.token)).toMatchObject({ changed: [], removed: [] })
  })

  it('pages through a large change set', async () => {
    const seen: string[] = []
    let token = ''
    let pages = 0
    for (;;) {
      const page = await sync(EMAIL, token, 2)
      seen.push(...page.changed)
      token = page.token
      pages++
      if (!page.truncated) break
      expect(page.changed.length + page.removed.length).toBe(2)
    }
    expect(pages).toBeGreaterThan(1)
    expect(seen.sort()).toEqual((await emailBookHrefs()).sort())
    expect(new Set(seen).size).toBe(seen.length)
  })

  it('rejects tokens it cannot resume from', async () => {
    expect((await sync(DEFAULT, 'garbage')).status).toBe(403)
    const future = await sync(DEFAULT, 'urn:meremail:sync:999999999')
    expect(future.status).toBe(403)
    expect(future.text).toContain('valid-sync-token')

    const current = await sync(DEFAULT)
    sqlite.prepare('UPDATE sync_state SET tombstone_floor = seq WHERE id = 1').run()
    await putCard(`${DEFAULT}ivan.vcf`, vcard('uid-ivan', 'Ivan', []))
    expect((await sync(DEFAULT, 'urn:meremail:sync:1')).status).toBe(403)
    expect((await sync(DEFAULT, current.token)).changed).toEqual([`${DEFAULT}ivan.vcf`])
    sqlite.prepare('UPDATE sync_state SET tombstone_floor = 0 WHERE id = 1').run()
  })
})

describe('address books', () => {
  const FRIENDS = '/dav/addressbooks/friends/'

  it('creates, renames and deletes one', async () => {
    const created = await dav('MKCOL', FRIENDS, {
      body: `<mkcol xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><set><prop>
        <resourcetype><collection/><C:addressbook/></resourcetype><displayname>Friends</displayname>
        <C:addressbook-description>People I like</C:addressbook-description></prop></set></mkcol>`,
    })
    expect(created.status).toBe(201)
    expect((await dav('MKCOL', FRIENDS)).status).toBe(405)

    const renamed = await dav('PROPPATCH', FRIENDS, {
      body: '<propertyupdate xmlns="DAV:"><set><prop><displayname>Good Friends</displayname></prop></set></propertyupdate>',
    })
    expect(renamed.status).toBe(207)
    expect(renamed.text).toContain('200 OK')
    const shown = await propfind(FRIENDS, '<displayname/><C:addressbook-description/>')
    expect(shown.text).toContain('<d:displayname>Good Friends</d:displayname>')
    expect(shown.text).toContain('People I like')

    const refused = await dav('PROPPATCH', FRIENDS, {
      body: '<propertyupdate xmlns="DAV:"><set><prop><displayname>Nope</displayname><x:colour xmlns:x="urn:x">red</x:colour></prop></set></propertyupdate>',
    })
    expect(refused.text).toContain('403 Forbidden')
    expect(refused.text).toContain('424 Failed Dependency')
    expect((await propfind(FRIENDS, '<displayname/>')).text).toContain('Good Friends')

    // Deleting the address book releases the contacts its cards held
    await putCard(`${FRIENDS}bob.vcf`, vcard('uid-judy', 'Judy', ['judy@example.com']))
    expect(contact('judy@example.com')).toBeDefined()
    expect((await dav('DELETE', FRIENDS)).status).toBe(204)
    expect((await propfind(FRIENDS, '<displayname/>')).status).toBe(404)
    expect(contact('judy@example.com')).toBeUndefined()
  })

  it('keeps the two built-in address books', async () => {
    expect((await dav('DELETE', DEFAULT)).status).toBe(403)
    expect((await dav('DELETE', EMAIL)).status).toBe(403)
    expect((await dav('MKCOL', '/dav/addressbooks/bad%20name/')).status).toBe(403)
  })
})

describe('importing a .vcf file', () => {
  async function importFile(bookId: number, body: string) {
    const res = await app.request(`/api/address-books/${bookId}/import`, { method: 'POST', body, headers: { 'Content-Type': 'text/vcard' } })
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }

  async function defaultCards(): Promise<string[]> {
    const res = await report(DEFAULT, `<C:addressbook-query xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><prop><C:address-data/></prop></C:addressbook-query>`)
    return responses(res.text).map(r => r.xml)
  }

  const file = [
    vcard('import-1', 'Imported One', ['kim@example.com']).replace(/\r\n/g, '\n'),
    'BEGIN:VCARD\nVERSION:3.0\nFN:No Uid\nTEL:+1 555 0199\nEND:VCARD',
    'BEGIN:VCARD\nthis is not a card\nEND:VCARD',
  ].join('\n\n')

  it('adds each card, and finds them again on a second import', async () => {
    await receive({ from: { email: 'kim@example.com', name: 'Kim' } })
    const before = (await defaultCards()).length

    const first = await importFile(1, file)
    expect(first).toEqual({ status: 200, body: { total: 3, added: 2, updated: 0, unchanged: 0, skipped: 1 } })
    expect(await defaultCards()).toHaveLength(before + 2)
    expect(contact('kim@example.com')!.name).toBe('Imported One')
    expect(await emailBookHrefs()).not.toContain(`${EMAIL}contact-${contact('kim@example.com')!.id}.vcf`)

    const again = await importFile(1, file)
    expect(again.body).toMatchObject({ added: 0, updated: 0, unchanged: 2 })

    const changed = await importFile(1, file.replace('Imported One', 'Imported Won'))
    expect(changed.body).toMatchObject({ added: 0, updated: 1, unchanged: 1 })
    expect(await defaultCards()).toHaveLength(before + 2)

    // Served with CRLF line endings and a UID, whatever the file had
    const noUid = (await defaultCards()).find(xml => xml.includes('FN:No Uid'))!
    expect(noUid).toMatch(/VERSION:3\.0\r\nUID:import-[0-9a-f]{40}\r\nFN:No Uid\r\n/)
  })

  it('upgrades vCard 2.1 as exported by Android', async () => {
    const res = await importFile(1, [
      'BEGIN:VCARD', 'VERSION:2.1',
      'N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=4C=C3=B3=70=65=7A;=4D=61=72=C3=AD=61;;;',
      'FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=4D=61=72=C3=AD=61=20=4C=C3=B3=70=65=7A=2C=20=\r\n=4A=72',
      'TEL;CELL;PREF:+34 600 000 000',
      'EMAIL;HOME:maria@example.es',
      'NOTE;ENCODING=QUOTED-PRINTABLE:line one=0D=0Aline two',
      'PHOTO;ENCODING=BASE64;JPEG:/9j/4AAQSkZJRgABAQ',
      ' AAAQABAAD/2wBD', '',
      'END:VCARD',
    ].join('\r\n'))
    expect(res.body).toMatchObject({ added: 1, skipped: 0 })

    const card = (await defaultCards()).find(xml => xml.includes('maria@example.es'))!
    expect(card).toContain('VERSION:3.0')
    expect(card).toContain('N:López;María;;;')
    expect(card).toContain('FN:María López\\, Jr')
    expect(card).toContain('TEL;TYPE=CELL,PREF:+34 600 000 000')
    expect(card).toContain('EMAIL;TYPE=HOME:maria@example.es')
    expect(card).toContain('NOTE:line one\\nline two')
    expect(card).toContain('PHOTO;TYPE=JPEG;ENCODING=b:/9j/4AAQSkZJRgABAQAAAQABAAD/2wBD')
    expect(contact('maria@example.es')!.name).toBe('María López, Jr')
  })

  it('says so when there is nothing to import', async () => {
    expect((await importFile(1, 'name,email\nA,a@example.com')).status).toBe(400)
    expect((await importFile(999, file)).status).toBe(404)
  })
})
