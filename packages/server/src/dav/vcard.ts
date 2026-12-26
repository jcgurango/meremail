/**
 * Just enough vCard to run an address book: read the properties the server
 * cares about (UID, FN, EMAIL), answer CardDAV filters, and write the simple
 * cards generated for mail contacts. Stored cards are never rewritten.
 */

export interface VCardProperty {
  group: string | null
  /** Upper case, without the group */
  name: string
  /** Parameter names upper case; bare vCard 2.1 parameters are filed under TYPE */
  params: Record<string, string[]>
  /** As written, still escaped */
  value: string
  /** The whole unfolded line */
  line: string
}

function splitOutsideQuotes(text: string, separator: string): string[] {
  const parts: string[] = []
  let current = ''
  let quoted = false
  for (const ch of text) {
    if (ch === '"') quoted = !quoted
    if (ch === separator && !quoted) {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  parts.push(current)
  return parts
}

function parseLine(line: string): VCardProperty | null {
  let quoted = false
  let colon = -1
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') quoted = !quoted
    else if (ch === ':' && !quoted) {
      colon = i
      break
    }
  }
  if (colon <= 0) return null

  const [head, ...paramParts] = splitOutsideQuotes(line.slice(0, colon), ';')
  const dot = head!.lastIndexOf('.')
  const name = head!.slice(dot + 1).trim().toUpperCase()
  if (!name) return null

  const params: Record<string, string[]> = {}
  for (const part of paramParts) {
    const eq = part.indexOf('=')
    const key = eq === -1 ? 'TYPE' : part.slice(0, eq).trim().toUpperCase()
    const raw = eq === -1 ? part : part.slice(eq + 1)
    // vCard 4 writes several values as one quoted list (TYPE="work,voice"), so quotes don't protect commas here
    const values = raw.split(',').map(v => v.trim().replace(/^"|"$/g, '')).filter(Boolean)
    params[key] = [...(params[key] ?? []), ...values]
  }

  return {
    group: dot === -1 ? null : head!.slice(0, dot).trim(),
    name,
    params,
    value: line.slice(colon + 1),
    line,
  }
}

/**
 * The properties of a single vCard, or null if the text isn't one.
 * A resource holding several cards is rejected, as CardDAV requires.
 */
export function parseVCard(text: string): VCardProperty[] | null {
  const lines = text
    .replace(/^\uFEFF/, '')
    .replace(/\r?\n[ \t]/g, '')
    .split(/\r?\n/)
    .filter(line => line.trim() !== '')

  if (lines.length < 2) return null
  if (!/^BEGIN:VCARD\s*$/i.test(lines[0]!)) return null
  if (!/^END:VCARD\s*$/i.test(lines[lines.length - 1]!)) return null

  const properties: VCardProperty[] = []
  for (const line of lines.slice(1, -1)) {
    const property = parseLine(line)
    if (!property) return null
    if (property.name === 'BEGIN' || property.name === 'END') return null
    properties.push(property)
  }
  return properties
}

/** A text value with its escapes removed */
export function unescapeText(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_, ch: string) => (ch === 'n' || ch === 'N' ? '\n' : ch))
}

function escapeText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
}

function firstValue(properties: VCardProperty[], name: string): string | null {
  const property = properties.find(p => p.name === name)
  const value = property ? unescapeText(property.value).trim() : ''
  return value || null
}

export function cardUid(properties: VCardProperty[]): string | null {
  return firstValue(properties, 'UID')
}

/** The name to show: FN, else the parts of N, else the organisation */
export function cardName(properties: VCardProperty[]): string | null {
  const fn = firstValue(properties, 'FN')
  if (fn) return fn

  const n = properties.find(p => p.name === 'N')
  if (n) {
    const [family, given, additional, prefix, suffix] = splitOnUnescaped(n.value, ';').map(part => unescapeText(part).trim())
    const joined = [prefix, given, additional, family, suffix].filter(Boolean).join(' ')
    if (joined) return joined
  }

  const org = properties.find(p => p.name === 'ORG')
  if (org) {
    const first = unescapeText(splitOnUnescaped(org.value, ';')[0] ?? '').trim()
    if (first) return first
  }
  return null
}

function splitOnUnescaped(value: string, separator: string): string[] {
  const parts: string[] = []
  let current = ''
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!
    if (ch === '\\' && i + 1 < value.length) {
      current += ch + value[++i]
    } else if (ch === separator) {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  parts.push(current)
  return parts
}

/** Every email address on the card, lower case, in order, without repeats */
export function cardEmails(properties: VCardProperty[]): string[] {
  const emails: string[] = []
  for (const property of properties) {
    if (property.name !== 'EMAIL') continue
    const email = unescapeText(property.value).trim().toLowerCase()
    if (/^[^\s@<>]+@[^\s@<>]+$/.test(email) && !emails.includes(email)) emails.push(email)
  }
  return emails
}

function fold(line: string): string {
  // 75 octets a line; counting characters at 60 leaves room for multi-byte text
  if (Buffer.byteLength(line) <= 75) return line
  const chars = [...line]
  const chunks: string[] = []
  for (let i = 0; i < chars.length; i += 60) chunks.push(chars.slice(i, i + 60).join(''))
  return chunks.join('\r\n ')
}

export function contactCardUid(contactId: number): string {
  return `meremail-contact-${contactId}`
}

/** The card shown for a mail contact that has no card of its own */
export function contactVCard(contact: { id: number; name: string | null; email: string }): string {
  const name = contact.name?.trim() || contact.email
  // A guess at the structured name, which vCard 3.0 requires: last word is the family name
  const words = contact.name?.trim().split(/\s+/).filter(Boolean) ?? []
  const family = words.length > 1 ? words[words.length - 1]! : ''
  const given = words.length > 1 ? words.slice(0, -1).join(' ') : (words[0] ?? '')

  return [
    'BEGIN:VCARD',
    'VERSION:3.0',
    'PRODID:-//MereMail//CardDAV//EN',
    `UID:${contactCardUid(contact.id)}`,
    `FN:${escapeText(name)}`,
    `N:${escapeText(family)};${escapeText(given)};;;`,
    `EMAIL;TYPE=INTERNET:${escapeText(contact.email)}`,
    'END:VCARD',
  ].map(fold).join('\r\n') + '\r\n'
}

/**
 * Cut a card down to the named properties (a CardDAV partial retrieval).
 * BEGIN, VERSION and END are always kept.
 */
export function selectProperties(text: string, names: string[]): string {
  const properties = parseVCard(text)
  if (!properties) return text
  const wanted = new Set(names.map(n => n.toUpperCase()))
  wanted.add('VERSION')
  const kept = properties.filter(p => wanted.has(p.name)).map(p => fold(p.line))
  return ['BEGIN:VCARD', ...kept, 'END:VCARD'].join('\r\n') + '\r\n'
}

// ---------------------------------------------------------------------------
// Importing .vcf files
// ---------------------------------------------------------------------------

/** The cards in a .vcf file, which may hold any number of them */
export function splitVCards(text: string): string[] {
  return text.match(/^[ \t]*BEGIN:VCARD[\s\S]*?^[ \t]*END:VCARD[ \t]*$/gim) ?? []
}

function decodeQuotedPrintable(value: string, charset: string): string {
  const bytes: number[] = []
  for (let i = 0; i < value.length; i++) {
    const hex = value[i] === '=' ? value.slice(i + 1, i + 3) : ''
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(parseInt(hex, 16))
      i += 2
    } else {
      bytes.push(...Buffer.from(value[i]!, 'utf8'))
    }
  }
  try {
    return new TextDecoder(charset).decode(Uint8Array.from(bytes))
  } catch {
    return Buffer.from(bytes).toString('utf8')
  }
}

// Properties whose value is not free text, so commas in it are left alone
const NOT_TEXT = new Set(['CATEGORIES', 'NICKNAME', 'PHOTO', 'LOGO', 'SOUND', 'KEY', 'URL', 'GEO', 'TEL', 'EMAIL', 'REV', 'BDAY', 'TZ', 'UID'])

/**
 * A vCard 2.1 card (what Android's contacts app exports) as 3.0: quoted-printable
 * text decoded, bare parameters named, commas escaped.
 */
function upgradeV21(physicalLines: string[]): string | null {
  // Join continuation lines. 2.1 folds at existing whitespace, which is kept;
  // quoted-printable values continue after a trailing "="
  const lines: string[] = []
  for (let i = 0; i < physicalLines.length; i++) {
    let line = physicalLines[i]!
    if (/^[ \t]/.test(line) && lines.length > 0) {
      lines[lines.length - 1] += line
      continue
    }
    const head = line.slice(0, line.indexOf(':') + 1).toUpperCase()
    if (head.includes('QUOTED-PRINTABLE')) {
      while (line.endsWith('=') && i + 1 < physicalLines.length) line = line.slice(0, -1) + physicalLines[++i]!
    }
    lines.push(line)
  }

  const output: string[] = []
  for (const line of lines) {
    const property = parseLine(line)
    if (!property) return null
    if (property.name === 'BEGIN' || property.name === 'END') {
      output.push(`${property.name}:VCARD`)
      continue
    }
    if (property.name === 'VERSION') {
      output.push('VERSION:3.0')
      continue
    }

    const encoding = [...(property.params.ENCODING ?? []), ...(property.params.TYPE ?? [])].map(v => v.toUpperCase())
    const quotedPrintable = encoding.includes('QUOTED-PRINTABLE')
    const base64 = encoding.includes('BASE64') || encoding.includes('B')

    let value = property.value
    if (quotedPrintable) {
      value = decodeQuotedPrintable(value, property.params.CHARSET?.[0] ?? 'utf-8').replace(/\r?\n/g, '\\n')
    }
    if (base64) {
      value = value.replace(/\s+/g, '')
    } else if (!NOT_TEXT.has(property.name)) {
      value = value.replace(/(^|[^\\]),/g, '$1\\,')
    }

    const params: string[] = []
    for (const [name, values] of Object.entries(property.params)) {
      if (name === 'ENCODING' || name === 'CHARSET') continue
      const kept = values.filter(v => !['QUOTED-PRINTABLE', 'BASE64', '8BIT', '7BIT'].includes(v.toUpperCase()))
      if (kept.length > 0) params.push(`${name}=${kept.map(v => (/[:;]/.test(v) ? `"${v}"` : v)).join(',')}`)
    }
    if (base64) params.push('ENCODING=b')

    const name = (property.group ? `${property.group}.` : '') + property.name
    output.push(fold([name, ...params].join(';') + ':' + value))
  }
  return output.join('\r\n') + '\r\n'
}

/**
 * One card from an imported file, made fit to serve: CRLF line endings, 2.1
 * upgraded to 3.0, and a UID if it had none (derived from the content, so
 * importing the same file again finds the same card). Null if it isn't a vCard.
 */
export function prepareImportedCard(text: string, hashOf: (text: string) => string): string | null {
  const physicalLines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim() !== '')
  const isV21 = physicalLines.some(line => /^VERSION:\s*2\.1\s*$/i.test(line))
  const card = isV21
    ? upgradeV21(physicalLines.map(line => line.replace(/^[ \t]+(?=(BEGIN|END):VCARD)/i, '')))
    : physicalLines.map(line => line.replace(/^[ \t]+(?=(BEGIN|END):VCARD)/i, '')).join('\r\n') + '\r\n'
  if (!card) return null

  const properties = parseVCard(card)
  if (!properties) return null
  if (cardUid(properties)) return card

  const lines = card.split('\r\n')
  const version = lines.findIndex(line => /^VERSION:/i.test(line))
  lines.splice(version === -1 ? 1 : version + 1, 0, `UID:import-${hashOf(card)}`)
  return lines.join('\r\n')
}
