/**
 * What the DAV engine (./routes) needs from a kind of collection. Address
 * books (./carddav) and calendars (./caldav) each implement these; the
 * engine does the WebDAV that is the same for both.
 */
import type { XmlElement, QName } from './xml'
import type { Member, SyncResult } from './store'

/** A property and the content of its element */
export type PropEntry = [QName, string]

/** One property a client asked to set or remove with PROPPATCH */
export interface PropChange {
  name: QName
  element: XmlElement
  remove: boolean
}

/** A request the collection refuses. `condition` is the precondition element for the client, if there is one. */
export class DavFailure extends Error {
  constructor(public status: number, public condition: string, message = 'Request refused') {
    super(message)
  }
}

export interface DavCollection {
  href: string
  /** The collection's own properties (the engine adds the ones every resource has) */
  props(): PropEntry[]
  /** The property that carries a member's content in reports (address-data, calendar-data) */
  dataProp: QName
  contentType(member: Member): string
  maxBytes: number

  list(): Member[]
  get(resource: string): Member | null
  /** Store a member and return its ETag */
  put(resource: string, body: string): string
  remove(resource: string): void
  sync(since: number, limit?: number): SyncResult | null

  /** Whether a REPORT body is this kind's multiget */
  isMultiget(root: XmlElement): boolean
  /** For this kind's query REPORT, a test for each member and an optional limit; null for any other report */
  query(root: XmlElement): { matches(member: Member): boolean; limit?: number } | null
  /** A member's content cut down as the request's data element asks */
  select(data: string, request: XmlElement): string

  /** Work out which property changes are allowed. `apply` is only called if none is refused. */
  proppatch(changes: PropChange[]): { accepted: QName[]; refused: QName[]; apply(): void }
  /** Delete the collection. False if it can't be deleted. */
  destroy(): boolean
}

export interface DavHome {
  href: string
  displayName: string
  collections(): DavCollection[]
  find(slug: string): DavCollection | null
  /** Create a collection from a MKCOL / MKCALENDAR request's <prop> element (null: none given) */
  create(slug: string, prop: XmlElement | null): void
}
