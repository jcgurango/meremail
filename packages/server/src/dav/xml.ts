import { DOMParser } from '@xmldom/xmldom'

export const DAV = 'DAV:'
export const CARD = 'urn:ietf:params:xml:ns:carddav'
export const CAL = 'urn:ietf:params:xml:ns:caldav'
export const CS = 'http://calendarserver.org/ns/'
/** Apple's calendar extensions (colour, order), which every client uses */
export const APPLE = 'http://apple.com/ns/ical/'

const PREFIXES: Record<string, string> = { [DAV]: 'd', [CARD]: 'card', [CAL]: 'cal', [CS]: 'cs', [APPLE]: 'ical' }

/** Attributes for the root element of every response */
export const XMLNS = Object.entries(PREFIXES).map(([ns, prefix]) => `xmlns:${prefix}="${ns}"`).join(' ')

// The slice of the DOM used here, so the rest of the code doesn't depend on the parser's types
export interface XmlElement {
  namespaceURI: string | null
  localName: string | null
  textContent: string | null
  childNodes: ArrayLike<unknown>
  getAttribute(name: string): string | null
}

export interface QName {
  ns: string
  local: string
}

/** The root element of a request body, or null if it isn't well-formed XML */
export function parseXml(body: string): XmlElement | null {
  // No DTDs: nothing a client sends needs one, and they are how XML bombs are built
  if (/<!DOCTYPE|<!ENTITY/i.test(body)) return null
  try {
    const doc = new DOMParser({ onError: () => {} }).parseFromString(body, 'text/xml')
    return (doc.documentElement as unknown as XmlElement | null) ?? null
  } catch {
    return null
  }
}

export function is(el: XmlElement, ns: string, local: string): boolean {
  return el.namespaceURI === ns && el.localName === local
}

export function elements(el: XmlElement): XmlElement[] {
  const result: XmlElement[] = []
  for (let i = 0; i < el.childNodes.length; i++) {
    const node = el.childNodes[i] as { nodeType?: number }
    if (node.nodeType === 1) result.push(node as unknown as XmlElement)
  }
  return result
}

export function children(el: XmlElement, ns: string, local: string): XmlElement[] {
  return elements(el).filter(child => is(child, ns, local))
}

export function child(el: XmlElement, ns: string, local: string): XmlElement | null {
  return children(el, ns, local)[0] ?? null
}

export function qname(el: XmlElement): QName {
  return { ns: el.namespaceURI ?? '', local: el.localName ?? '' }
}

export function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // Characters XML 1.0 can't carry at all
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
}

/** An element in one of the known namespaces, or with its namespace declared in place */
export function tag({ ns, local }: QName, content = ''): string {
  const prefix = PREFIXES[ns]
  const name = prefix ? `${prefix}:${local}` : local
  const decl = prefix ? '' : ` xmlns="${esc(ns)}"`
  return content === '' ? `<${name}${decl}/>` : `<${name}${decl}>${content}</${name}>`
}

export function key({ ns, local }: QName): string {
  return `${ns} ${local}`
}
