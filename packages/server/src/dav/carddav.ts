/**
 * Address books as DAV collections (CardDAV, RFC 6352). Storage and the link
 * to mail contacts are in ./store.
 */
import { DAV, CARD, CS, is, elements, children, child, qname, esc, tag } from './xml'
import type { XmlElement, QName } from './xml'
import {
  listBooks, getBook, isFixedBook, createBook, updateBook, deleteBook, collectionTag,
  listMembers, getMember, putCard, deleteMember, syncChanges, CardError,
} from './store'
import type { AddressBook } from './store'
import { parseVCard, unescapeText, selectProperties } from './vcard'
import type { VCardProperty } from './vcard'
import { DavFailure } from './collection'
import type { DavCollection, DavHome, PropEntry } from './collection'

const HOME = '/dav/addressbooks/'
const MAX_CARD_BYTES = 10 * 1024 * 1024

const q = (ns: string, local: string): QName => ({ ns, local })

const REPORTS = [q(CARD, 'addressbook-multiget'), q(CARD, 'addressbook-query'), q(DAV, 'sync-collection')]
  .map(report => `<d:supported-report><d:report>${tag(report)}</d:report></d:supported-report>`).join('')

// ---------------------------------------------------------------------------
// addressbook-query filters
// ---------------------------------------------------------------------------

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

/** <limit><nresults> of a query report */
export function readLimit(root: XmlElement, ns: string): number | undefined {
  const limit = child(root, ns, 'limit')
  const text = limit && child(limit, ns, 'nresults')?.textContent
  const value = text ? parseInt(text, 10) : NaN
  return Number.isFinite(value) && value > 0 ? value : undefined
}

// ---------------------------------------------------------------------------
// The collection
// ---------------------------------------------------------------------------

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

function addressBook(book: AddressBook): DavCollection {
  const href = `${HOME}${encodeURIComponent(book.slug)}/`
  return {
    href,
    dataProp: q(CARD, 'address-data'),
    contentType: () => 'text/vcard; charset=utf-8',
    maxBytes: MAX_CARD_BYTES,

    props() {
      const entries: PropEntry[] = [
        [q(DAV, 'resourcetype'), '<d:collection/><card:addressbook/>'],
        [q(DAV, 'displayname'), esc(book.name)],
        [q(DAV, 'supported-report-set'), REPORTS],
        [q(CS, 'getctag'), esc(collectionTag(book))],
        [q(CARD, 'supported-address-data'), '<card:address-data-type content-type="text/vcard" version="3.0"/>'],
        [q(CARD, 'max-resource-size'), String(MAX_CARD_BYTES)],
      ]
      if (book.description) entries.push([q(CARD, 'addressbook-description'), esc(book.description)])
      return entries
    },

    list: () => listMembers(book),
    get: resource => getMember(book, resource),
    put(resource, body) {
      try {
        return putCard(book, resource, body).etag
      } catch (error) {
        if (!(error instanceof CardError)) throw error
        if (error.code === 'uid-conflict') {
          const other = href + encodeURIComponent(error.conflictingResource!)
          throw new DavFailure(409, `<card:no-uid-conflict><d:href>${esc(other)}</d:href></card:no-uid-conflict>`)
        }
        throw new DavFailure(403, '<card:valid-address-data/>')
      }
    },
    remove: resource => { deleteMember(book, resource) },
    sync: (since, limit) => syncChanges(book, since, limit),

    isMultiget: root => is(root, CARD, 'addressbook-multiget'),
    query(root) {
      if (!is(root, CARD, 'addressbook-query')) return null
      const filter = child(root, CARD, 'filter')
      return { matches: member => filterMatches(filter, member.data()), limit: readLimit(root, CARD) }
    },
    select(data, request) {
      const only = children(request, CARD, 'prop').map(el => el.getAttribute('name') ?? '').filter(Boolean)
      return only.length > 0 ? selectProperties(data, only) : data
    },

    proppatch(changes) {
      const values: { name?: string; description?: string | null } = {}
      const accepted: QName[] = []
      const refused: QName[] = []
      for (const change of changes) {
        const text = (change.element.textContent ?? '').trim()
        if (is(change.element, DAV, 'displayname') && !change.remove && text) {
          // An address book must keep a name
          values.name = text
          accepted.push(change.name)
        } else if (is(change.element, CARD, 'addressbook-description')) {
          values.description = change.remove ? null : text || null
          accepted.push(change.name)
        } else {
          refused.push(change.name)
        }
      }
      return { accepted, refused, apply: () => updateBook(book, values) }
    },

    destroy() {
      if (isFixedBook(book)) return false
      deleteBook(book)
      return true
    },
  }
}

export const addressBookHome: DavHome = {
  href: HOME,
  displayName: 'Address Books',
  collections: () => listBooks().map(addressBook),
  find(slug) {
    const book = getBook(slug)
    return book ? addressBook(book) : null
  },
  create(slug, prop) {
    const wanted = readBookProps(prop)
    if (wanted.types && !child(wanted.types, CARD, 'addressbook')) throw new DavFailure(403, '<d:valid-resourcetype/>')
    createBook(slug, wanted.name || slug, wanted.description || null)
  },
}
