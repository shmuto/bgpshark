import { BinaryReader } from '../pcap/reader'
import { getAfiName, getSafiName } from './constants'
import { DEFAULT_DECODING, afiSafiKey, type UpdateDecoding } from './session'
import { parseEvpnPrefixes } from './evpn'
import { parseExtendedCommunities } from './extended-communities'
import {
  NO_PREFIXES,
  bytesKey,
  fitted,
  isShareableAttribute,
  type SharedDecodedValues,
} from './shared-decode'
import type {
  BgpUpdateMessage,
  BgpPrefix,
  BgpPathAttribute,
  ParsedPathAttribute,
  AsPathSegment,
} from './types'

const AS_PATH_TYPE_CODE = 2
const AS4_PATH_TYPE_CODE = 17

const ORIGIN_NAMES = ['IGP', 'EGP', 'INCOMPLETE'] as const
const AS_PATH_SEGMENT_NAMES: Record<number, AsPathSegment['type']> = {
  1: 'AS_SET',
  2: 'AS_SEQUENCE',
  3: 'AS_CONFED_SEQUENCE',
  4: 'AS_CONFED_SET',
}

// Path Attribute Type Codes
const PATH_ATTR_TYPES: Record<number, string> = {
  1: 'ORIGIN',
  2: 'AS_PATH',
  3: 'NEXT_HOP',
  4: 'MULTI_EXIT_DISC',
  5: 'LOCAL_PREF',
  6: 'ATOMIC_AGGREGATE',
  7: 'AGGREGATOR',
  8: 'COMMUNITIES',
  9: 'ORIGINATOR_ID',
  10: 'CLUSTER_LIST',
  14: 'MP_REACH_NLRI',
  15: 'MP_UNREACH_NLRI',
  16: 'EXTENDED_COMMUNITIES',
  17: 'AS4_PATH',
  18: 'AS4_AGGREGATOR',
  32: 'LARGE_COMMUNITIES',
}

/**
 * `shared`, when given, is the capture's table of decoded values to reuse —
 * see `shared-decode.ts`. Without it every value is decoded afresh, which is
 * what callers decoding a lone message (a test, the builder) want.
 */
export function parseUpdateMessage(
  data: Uint8Array,
  warnings: string[],
  decoding: UpdateDecoding = DEFAULT_DECODING,
  shared?: SharedDecodedValues
): BgpUpdateMessage {
  return parseUpdateMessageReader(new BinaryReader(data, false), warnings, decoding, shared)
}

/** Internal reader-based entry point so `bgp/parser.ts` avoids copying/re-wrapping bytes per UPDATE. */
export function parseUpdateMessageReader(
  reader: BinaryReader,
  warnings: string[],
  decoding: UpdateDecoding = DEFAULT_DECODING,
  shared?: SharedDecodedValues
): BgpUpdateMessage {
  // The classic fields carry IPv4 unicast only; anything else travels in
  // MP_REACH/MP_UNREACH, which name their own address family.
  const addPath = addPathFor(decoding, 1, 1)

  // Withdrawn Routes Length (2 bytes)
  const withdrawnRoutesLength = reader.readUint16()

  // Parse withdrawn routes
  const withdrawnRoutes =
    withdrawnRoutesLength === 0
      ? NO_PREFIXES
      : parsePrefixes(reader, withdrawnRoutesLength, warnings, 1, addPath, shared)

  // Total Path Attribute Length (2 bytes)
  const totalPathAttrLength = reader.readUint16()

  const pathAttributes = parsePathAttributeBlock(reader, totalPathAttrLength, warnings, decoding, shared)

  // Parse NLRI (remaining bytes)
  const nlriLength = reader.remaining()
  const nlri =
    nlriLength === 0 ? NO_PREFIXES : parsePrefixes(reader, nlriLength, warnings, 1, addPath, shared)

  return {
    type: 'UPDATE',
    withdrawnRoutesLength,
    withdrawnRoutes,
    totalPathAttrLength,
    pathAttributes,
    nlri,
  }
}

/**
 * An UPDATE's path attributes, reconciled with AS4_PATH, leaving `reader` at
 * the end of what they used.
 *
 * With `shared`, a block whose bytes, read under the same AS width, decoded
 * cleanly before is not decoded again: the earlier list is the answer. A
 * block is only remembered when it decoded without a warning, ended exactly
 * where its length said it would, and carries no routes of its own.
 */
function parsePathAttributeBlock(
  reader: BinaryReader,
  length: number,
  warnings: string[],
  decoding: UpdateDecoding,
  shared: SharedDecodedValues | undefined
): BgpPathAttribute[] {
  const start = reader.getPosition()
  const pathAttrEnd = start + length
  let key: string | undefined
  if (shared && pathAttrEnd <= reader.length && shared.attributeBlocks.active()) {
    key = bytesKey(`${decoding.fourByteAs}|`, reader.peek(length))
    const known = shared.attributeBlocks.get(key)
    if (known) {
      reader.seek(pathAttrEnd)
      return known
    }
  }

  const warningsBefore = warnings.length
  const pathAttributes: BgpPathAttribute[] = []
  while (reader.getPosition() < pathAttrEnd) {
    try {
      const attr = parsePathAttribute(reader, warnings, decoding, shared)
      pathAttributes.push(attr)
    } catch (e) {
      warnings.push(`Failed to parse path attribute: ${e instanceof Error ? e.message : 'Unknown error'}`)
      break
    }
  }
  const reconciled = reconcileAs4Path(fitted(pathAttributes))

  if (
    key !== undefined &&
    shared &&
    warnings.length === warningsBefore &&
    reader.getPosition() === pathAttrEnd &&
    reconciled.every(isShareableAttribute)
  ) {
    shared.attributeBlocks.set(key, reconciled)
  }
  return reconciled
}

/** Longest prefix each family can have; anything above it is corruption. */
const MAX_PREFIX_LENGTH: Record<number, number> = { 1: 32, 2: 128 }

/**
 * An unknown family is read as IPv4, so it takes IPv4's limit — a longer
 * "prefix" would be more bytes than an IPv4 address can hold, and formatting
 * it as one throws rather than warning.
 */
function maxPrefixLength(afi: number): number {
  return MAX_PREFIX_LENGTH[afi] ?? 32
}

/** SAFI 70: EVPN, whose NLRI is a tagged union rather than a list of prefixes. */
const SAFI_EVPN = 70

/**
 * Read a run of NLRI entries.
 *
 * `addPath` says each entry is preceded by a 4-byte Path Identifier
 * (RFC 7911), which is negotiated in the OPEN and invisible in the UPDATE —
 * read the wrong way, a Path Identifier's leading bytes look like prefix
 * lengths and the run decodes into routes nobody announced.
 *
 * Both the prefix length and the run's own bounds are checked, because a run
 * that has gone wrong should say so rather than keep manufacturing prefixes:
 * without the length check, a mis-decoded run happily yields 0.0.0.0/0.
 */
function parsePrefixes(
  reader: BinaryReader,
  length: number,
  warnings: string[],
  afi = 1,
  addPathInfo: AddPathInfo = UNKNOWN_ADD_PATH,
  shared?: SharedDecodedValues
): BgpPrefix[] {
  if (length === 0) return NO_PREFIXES
  const addPath = resolveAddPath(reader, length, warnings, afi, addPathInfo)
  const prefixes: BgpPrefix[] = []
  const endPos = reader.getPosition() + length
  const limit = maxPrefixLength(afi)

  while (reader.getPosition() < endPos) {
    // Reset per entry: each NLRI carries its own identifier, and a leftover
    // from the previous prefix would attach the wrong path to this one.
    let pathId: number | undefined
    if (addPath) {
      if (endPos - reader.getPosition() < 4) {
        warnings.push(
          `NLRI ends mid Path Identifier (${endPos - reader.getPosition()} byte(s) left); ` +
            `${prefixes.length} prefix(es) read before this`
        )
        reader.seek(endPos)
        break
      }
      pathId = reader.readUint32()
    }

    const prefixLength = reader.readUint8()
    if (prefixLength > limit) {
      warnings.push(
        `NLRI prefix length ${prefixLength} exceeds the maximum ${limit} for this address family` +
          (addPath ? '' : ' (a session using ADD-PATH would decode this way if its OPEN was not captured)') +
          `; skipping the rest of this NLRI block`
      )
      reader.seek(endPos)
      break
    }

    const prefixBytes = Math.ceil(prefixLength / 8)
    if (reader.getPosition() + prefixBytes > endPos) {
      warnings.push(
        `NLRI prefix of length ${prefixLength} runs past the end of its block; ` +
          `skipping the rest of this NLRI block`
      )
      reader.seek(endPos)
      break
    }

    // The common case — an IPv4 prefix — is read without a byte view:
    // it was an allocation per route, and most routes are repeats the table
    // already holds.
    if (afi !== 2 && prefixBytes <= 4) {
      const address = reader.readAddressBits(prefixBytes)
      if (shared) {
        prefixes.push(
          pathId === undefined
            ? sharedIpv4Prefix(shared, address, prefixLength)
            : sharedAddPathIpv4Prefix(shared, address, prefixLength, pathId)
        )
      } else {
        const prefix = formatIpv4AddressBits(address)
        prefixes.push(pathId !== undefined ? { prefix, length: prefixLength, pathId } : { prefix, length: prefixLength })
      }
      continue
    }

    const octets = reader.readBytes(prefixBytes)
    prefixes.push(
      pathId === undefined && shared && shared.otherPrefixes.active()
        ? sharedPrefix(shared, afi, octets, prefixLength)
        : decodePrefix(afi, octets, prefixLength, pathId)
    )
  }

  return prefixes.length > 0 ? fitted(prefixes) : NO_PREFIXES
}

function formatIpv4AddressBits(address: number): string {
  return `${address >>> 24}.${(address >>> 16) & 255}.${(address >>> 8) & 255}.${address & 255}`
}

function decodePrefix(afi: number, octets: Uint8Array, prefixLength: number, pathId: number | undefined): BgpPrefix {
  const prefix = afi === 2 ? formatIpv6Prefix(octets, prefixLength) : formatIpv4Prefix(octets, prefixLength)
  // Two literals rather than a conditional spread, which goes through the
  // engine's generic property copy for every prefix. Same keys, same order.
  return pathId !== undefined ? { prefix, length: prefixLength, pathId } : { prefix, length: prefixLength }
}

/** The shared IPv4 prefix for `address` (four octets as an int32) and `prefixLength`. */
function sharedIpv4Prefix(shared: SharedDecodedValues, address: number, prefixLength: number): BgpPrefix {
  return (
    shared.ipv4Prefixes.get(address, prefixLength) ??
    shared.ipv4Prefixes.set(address, prefixLength, {
      prefix: formatIpv4AddressBits(address),
      length: prefixLength,
    })
  )
}

/** The shared ADD-PATH IPv4 prefix for `(address, prefixLength, pathId)`, reusing the address text. */
function sharedAddPathIpv4Prefix(
  shared: SharedDecodedValues,
  address: number,
  prefixLength: number,
  pathId: number
): BgpPrefix {
  const known = shared.addPathIpv4Prefixes.get(address, prefixLength, pathId)
  if (known) return known
  // Reuse the text from the plain IPv4 prefix cache so multiple paths for one
  // prefix share a single dotted-quad string.
  const base = sharedIpv4Prefix(shared, address, prefixLength)
  return shared.addPathIpv4Prefixes.set(address, prefixLength, pathId, {
    prefix: base.prefix,
    length: prefixLength,
    pathId,
  })
}

function sharedPrefix(shared: SharedDecodedValues, afi: number, octets: Uint8Array, prefixLength: number): BgpPrefix {
  if (afi !== 2) {
    let address = 0
    for (let i = 0; i < 4; i++) address = (address << 8) | (octets[i] ?? 0)
    return (
      shared.ipv4Prefixes.get(address, prefixLength) ??
      shared.ipv4Prefixes.set(address, prefixLength, decodePrefix(afi, octets, prefixLength, undefined))
    )
  }
  const key = bytesKey(`${prefixLength}|`, octets)
  return shared.otherPrefixes.get(key) ?? shared.otherPrefixes.set(key, decodePrefix(afi, octets, prefixLength, undefined))
}

/** What is known about ADD-PATH for one family of one direction of a session. */
interface AddPathInfo {
  /** What the two OPENs said, or null when they were not both captured. */
  negotiated: boolean | null
  /** Where the structural answer for this family is remembered, when there is somewhere. */
  inferred?: Map<string, boolean>
  key: string
}

const UNKNOWN_ADD_PATH: AddPathInfo = { negotiated: null, key: '1/1' }

function addPathFor(decoding: UpdateDecoding, afi: number, safi: number): AddPathInfo {
  const key = afiSafiKey(afi, safi)
  return {
    negotiated: decoding.addPath === null ? null : decoding.addPath.has(key),
    inferred: decoding.inferredAddPath,
    key,
  }
}

/**
 * Does this NLRI block decode cleanly with — or without — Path Identifiers?
 *
 * The same question `asPathFits` asks about AS number width, for the same
 * reason: every entry well-formed, prefix lengths within the family, and the
 * block consumed exactly.
 */
function prefixesFit(
  block: Uint8Array,
  afi: number,
  addPath: boolean
): { fits: boolean; defaultRoutes: number; hostBits: number } {
  const limit = maxPrefixLength(afi)
  let offset = 0
  let defaultRoutes = 0
  // Prefixes with bits set past their length. RFC 4271 calls those bits
  // irrelevant, so this is not grounds to reject a reading, only to prefer the
  // other one (Wireshark's detect_add_path_prefix46 uses the same tell).
  let hostBits = 0

  while (offset < block.length) {
    if (addPath) {
      if (offset + 4 > block.length) return { fits: false, defaultRoutes, hostBits }
      offset += 4
    }
    if (offset >= block.length) return { fits: false, defaultRoutes, hostBits }
    const prefixLength = block[offset]
    if (prefixLength > limit) return { fits: false, defaultRoutes, hostBits }
    if (prefixLength === 0) defaultRoutes++
    offset += 1 + Math.ceil(prefixLength / 8)
    if (prefixLength % 8 !== 0 && offset <= block.length && (block[offset - 1] & (0xff >> (prefixLength % 8))) !== 0) {
      hostBits++
    }
  }

  return { fits: offset === block.length, defaultRoutes, hostBits }
}

/**
 * Decide whether this block carries Path Identifiers when the session was never
 * observed.
 *
 * Reading an ADD-PATH block as a plain one is not a near miss — the four
 * identifier bytes become a prefix length and an address, so three announced
 * routes can come back as fourteen, several of them 0.0.0.0/0, and the lengths
 * are all legal so nothing complains. That is measured, not supposed.
 *
 * Often the structure decides it: only one reading consumes the block exactly.
 * When both do, the tell is those default routes — a real UPDATE carrying
 * several 0.0.0.0/0 in one block does not happen, while a misread ADD-PATH
 * block produces them by construction, since a small Path Identifier is mostly
 * zero bytes. Even then the reading is announced rather than presented as fact.
 */
function resolveAddPath(
  reader: BinaryReader,
  length: number,
  warnings: string[],
  afi: number,
  info: AddPathInfo
): boolean {
  if (info.negotiated !== null) return info.negotiated
  // A block that claims more bytes than are there is already broken; the read
  // loop reports that, and guessing at its framing first would only add noise.
  if (length === 0 || !reader.hasBytes(length)) return false

  const block = reader.peek(length)
  const plain = prefixesFit(block, afi, false)
  const tagged = prefixesFit(block, afi, true)
  const remembered = info.inferred?.get(info.key)

  if (plain.fits && !tagged.fits) {
    if (remembered === true) {
      warnings.push(
        'This NLRI only decodes without ADD-PATH Path Identifiers, although earlier NLRI in this ' +
          'direction only decoded with them, and no OPEN was captured for the session'
      )
    }
    info.inferred?.set(info.key, false)
    return false
  }
  if (tagged.fits && !plain.fits) {
    // Said once per direction and family, not on every UPDATE of a session
    // that is plainly using ADD-PATH.
    if (remembered !== true) {
      warnings.push(
        'This NLRI only decodes as ADD-PATH, and no OPEN was captured for the session — ' +
          'reading it, and NLRI in this direction that decodes either way, with Path Identifiers'
      )
    }
    info.inferred?.set(info.key, true)
    return true
  }
  if (!plain.fits && !tagged.fits) return false

  // Both readings consume the block. An earlier block that fitted only one way
  // has already answered for this direction.
  if (remembered !== undefined) return remembered

  // Otherwise prefer the reading that does not invent default routes or set
  // bits past a prefix's length; failing that, say the answer is a guess.
  if (plain.defaultRoutes > 1 && tagged.defaultRoutes === 0) {
    warnings.push(
      `This NLRI decodes either way and no OPEN was captured for the session. Read as plain ` +
        `NLRI it yields ${plain.defaultRoutes} default routes, which a real UPDATE does not ` +
        `carry, so it is being read as ADD-PATH instead`
    )
    return true
  }
  if (plain.hostBits > 0 && tagged.hostBits === 0 && tagged.defaultRoutes === 0) {
    warnings.push(
      `This NLRI decodes either way and no OPEN was captured for the session. Read as plain ` +
        `NLRI, ${plain.hostBits} prefix(es) have bits set past their length, which the ADD-PATH ` +
        `reading does not, so it is being read as ADD-PATH instead`
    )
    return true
  }

  warnings.push(
    'This NLRI decodes both with and without ADD-PATH Path Identifiers and no OPEN was ' +
      'captured for the session, so the prefixes shown are the plain reading and may be wrong'
  )
  return false
}

function formatIpv4Prefix(octets: Uint8Array, _prefixLength: number): string {
  return `${octets[0] ?? 0}.${octets[1] ?? 0}.${octets[2] ?? 0}.${octets[3] ?? 0}`
}

/**
 * Exported because a NOTIFICATION's data field can be an attribute too: RFC
 * 4271 §6.3 says an UPDATE Message Error carries the one that caused it, and
 * decoding that by any other reader would be a second implementation of this.
 *
 * `decoding` defaults because a NOTIFICATION's copy of an attribute arrives
 * without the session context an UPDATE has — and the attributes that context
 * governs, AS_PATH width and ADD-PATH identifiers, are not what a bad-attribute
 * error is usually about.
 */
/** The sixteen combinations of the four flag bits, shared by every attribute. */
const ATTRIBUTE_FLAGS: ReadonlyArray<BgpPathAttribute['flags']> = Array.from({ length: 16 }, (_, bits) =>
  Object.freeze({
    optional: (bits & 0x8) !== 0,
    transitive: (bits & 0x4) !== 0,
    partial: (bits & 0x2) !== 0,
    extendedLength: (bits & 0x1) !== 0,
  })
)

export function parsePathAttribute(
  reader: BinaryReader,
  warnings: string[],
  decoding: UpdateDecoding = DEFAULT_DECODING,
  shared?: SharedDecodedValues
): BgpPathAttribute {
  const flagsByte = reader.readUint8()
  const flagNibble = flagsByte >> 4
  const flags = ATTRIBUTE_FLAGS[flagNibble]

  const typeCode = reader.readUint8()
  const typeName = PATH_ATTR_TYPES[typeCode] ?? `UNKNOWN(${typeCode})`

  const length = flags.extendedLength ? reader.readUint16() : reader.readUint8()

  // Only AS_PATH reads differently under a different session; the others
  // depend on their bytes alone. The routes-carrying attributes never share.
  const table = shared && typeCode !== 14 && typeCode !== 15 ? shared.attributes(typeCode) : undefined
  let key: string | number | undefined
  if (table?.active()) {
    if (!reader.hasBytes(length)) {
      throw new RangeError(`Buffer underflow: cannot read ${length} bytes`)
    }
    if (length <= 4 && typeCode !== AS_PATH_TYPE_CODE) {
      const saved = reader.offset
      let bits = 0
      for (let i = 0; i < length; i++) bits = bits * 256 + reader.readUint8()
      // flags (4 bits), length (0-4), value (32 bits): exact in a double.
      key = (flagNibble * 8 + length) * 0x1_0000_0000 + bits
      const known = table.get(key)
      if (known) return known
      reader.seek(saved)
    } else {
      key = bytesKey(
        `${flagNibble}|${typeCode === AS_PATH_TYPE_CODE ? decoding.fourByteAs : ''}|`,
        reader.peek(length)
      )
      const known = table.get(key)
      if (known) {
        reader.skip(length)
        return known
      }
    }
  }

  const valueReader = reader.subReader(length)
  const warningsBefore = warnings.length
  const attribute = decodePathAttribute(
    flags,
    typeCode,
    typeName,
    length,
    valueReader,
    warnings,
    decoding,
    shared
  )
  if (key !== undefined && warnings.length === warningsBefore && isShareableAttribute(attribute)) {
    table!.set(key, attribute)
  }
  return attribute
}

function decodePathAttribute(
  flags: BgpPathAttribute['flags'],
  typeCode: number,
  typeName: string,
  length: number,
  valueReader: BinaryReader,
  warnings: string[],
  decoding: UpdateDecoding,
  shared?: SharedDecodedValues
): BgpPathAttribute {
  // Try to parse the attribute value
  let parsed: ParsedPathAttribute | undefined

  try {
    parsed = parsePathAttributeValue(typeCode, valueReader, length, warnings, decoding, shared)
  } catch (e) {
    warnings.push(`Failed to parse ${typeName}: ${e instanceof Error ? e.message : 'Unknown error'}`)
  }

  // The bytes are kept only when they are all there is; see BgpPathAttribute.
  if (parsed && parsed.type !== 'UNKNOWN') {
    return { flags, typeCode, typeName, length, parsed }
  }
  valueReader.seek(0)
  return { flags, typeCode, typeName, length, rawValue: valueReader.readBytes(length), parsed }
}

function parsePathAttributeValue(
  typeCode: number,
  reader: BinaryReader,
  length: number,
  warnings: string[],
  decoding: UpdateDecoding,
  shared?: SharedDecodedValues
): ParsedPathAttribute | undefined {
  switch (typeCode) {
    case 1: { // ORIGIN
      const originValue = reader.readUint8()
      return {
        type: 'ORIGIN',
        value: ORIGIN_NAMES[originValue] ?? 'INCOMPLETE',
      }
    }

    case 2: // AS_PATH
    case 17: { // AS4_PATH
      // AS4_PATH is 4-byte by definition. AS_PATH follows what the session
      // negotiated; without an observed OPEN it is read off the structure.
      if (typeCode === AS4_PATH_TYPE_CODE) return parseAsPath(reader, true)

      if (decoding.fourByteAs !== null) return parseAsPath(reader, decoding.fourByteAs)

      const { asSize, ambiguous } = detectAsSize(reader.peek(length))
      if (ambiguous) {
        warnings.push(
          'AS_PATH fits both 2-byte and 4-byte AS numbers and no OPEN was captured for this ' +
            'session, so the AS numbers shown are the 4-byte reading and may be wrong'
        )
      }
      return parseAsPath(reader, asSize === 4)
    }

    case 3: // NEXT_HOP
      return {
        type: 'NEXT_HOP',
        address: reader.readIpv4Address(),
      }

    case 4: // MULTI_EXIT_DISC
      return {
        type: 'MULTI_EXIT_DISC',
        value: reader.readUint32(),
      }

    case 5: // LOCAL_PREF
      return {
        type: 'LOCAL_PREF',
        value: reader.readUint32(),
      }

    case 6: // ATOMIC_AGGREGATE
      return { type: 'ATOMIC_AGGREGATE' }

    case 7: // AGGREGATOR
    case 18: { // AS4_AGGREGATOR
      const is4byte = typeCode === 18
      return {
        type: 'AGGREGATOR',
        asNumber: is4byte ? reader.readUint32() : reader.readUint16(),
        address: reader.readIpv4Address(),
      }
    }

    case 8: // COMMUNITIES
      return parseCommunities(reader, length)

    case 16: // EXTENDED_COMMUNITIES
      return { type: 'EXTENDED_COMMUNITIES', communities: parseExtendedCommunities(reader, length) }

    case 14: // MP_REACH_NLRI
      return parseMpReachNlri(reader, length, warnings, decoding, shared)

    case 15: // MP_UNREACH_NLRI
      return parseMpUnreachNlri(reader, length, warnings, decoding, shared)

    case 32: // LARGE_COMMUNITIES
      return parseLargeCommunities(reader, length)

    default:
      return { type: 'UNKNOWN' }
  }
}

/**
 * Does this attribute body decode cleanly as AS_PATH with `asSize`-byte AS
 * numbers — every segment well-formed, consuming the body exactly?
 *
 * This replaces guessing the AS size from how the byte count divides. That
 * guess is wrong in both directions once an AS_PATH has more than one segment
 * (an aggregated path carrying an AS_SET, say): a two-byte path can land
 * exactly on the four-byte arithmetic and decode into AS numbers that were
 * never on the wire, silently. Walking the segments answers the question the
 * arithmetic was standing in for.
 */
function asPathFits(body: Uint8Array, asSize: 2 | 4): boolean {
  let offset = 0
  while (offset < body.length) {
    if (offset + 2 > body.length) return false
    const segType = body[offset]
    const segLength = body[offset + 1]
    if (segType < 1 || segType > 4 || segLength === 0) return false
    offset += 2 + segLength * asSize
  }
  return offset === body.length
}

/**
 * Decide the AS size for an AS_PATH whose session was never observed.
 *
 * A single-segment path can only fit one way, so the common case is decided.
 * A multi-segment path — an aggregated route carrying an AS_SET, typically —
 * can fit both ways, and then there is nothing in the attribute to separate
 * them: the same bytes are two AS numbers or one, depending on an agreement
 * made in an OPEN this capture does not contain. Four bytes is the better
 * guess (every current session negotiates RFC 6793) but it stays a guess, and
 * the caller says so rather than presenting either reading as fact.
 */
function detectAsSize(body: Uint8Array): { asSize: 2 | 4; ambiguous: boolean } {
  const fitsFour = asPathFits(body, 4)
  const fitsTwo = asPathFits(body, 2)

  if (fitsFour && fitsTwo) return { asSize: 4, ambiguous: true }
  if (fitsTwo) return { asSize: 2, ambiguous: false }
  return { asSize: 4, ambiguous: false }
}

function parseAsPath(reader: BinaryReader, is4byte: boolean): ParsedPathAttribute {
  const segments: AsPathSegment[] = []

  while (reader.hasMore()) {
    const segType = reader.readUint8()
    const segLength = reader.readUint8()

    const asNumbers = new Array<number>(segLength)
    for (let i = 0; i < segLength; i++) {
      asNumbers[i] = is4byte ? reader.readUint32() : reader.readUint16()
    }

    segments.push({
      type: AS_PATH_SEGMENT_NAMES[segType] ?? 'AS_SEQUENCE',
      asNumbers,
    })
  }

  return { type: 'AS_PATH', segments: fitted(segments) }
}

function parseCommunities(reader: BinaryReader, length: number): ParsedPathAttribute {
  if (length % 4 !== 0) {
    throw new Error(`COMMUNITIES length ${length} is not a multiple of 4`)
  }
  const count = length / 4
  const communities = new Array<string>(count)

  for (let i = 0; i < count; i++) {
    const value = reader.readUint32()
    // Well-known communities
    if (value === 0xffffff01) {
      communities[i] = 'NO_EXPORT'
    } else if (value === 0xffffff02) {
      communities[i] = 'NO_ADVERTISE'
    } else if (value === 0xffffff03) {
      communities[i] = 'NO_EXPORT_SUBCONFED'
    } else if (value === 0xffffff04) {
      communities[i] = 'NOPEER'
    } else {
      communities[i] = `${(value >>> 16) & 0xffff}:${value & 0xffff}`
    }
  }

  return { type: 'COMMUNITIES', communities }
}

function parseLargeCommunities(reader: BinaryReader, length: number): ParsedPathAttribute {
  if (length % 12 !== 0) {
    throw new Error(`LARGE_COMMUNITIES length ${length} is not a multiple of 12`)
  }
  const count = length / 12
  const communities = new Array<{ globalAdmin: number; localData1: number; localData2: number }>(count)

  for (let i = 0; i < count; i++) {
    communities[i] = {
      globalAdmin: reader.readUint32(),
      localData1: reader.readUint32(),
      localData2: reader.readUint32(),
    }
  }

  return { type: 'LARGE_COMMUNITIES', communities }
}

function parseMpReachNlri(
  reader: BinaryReader,
  _length: number,
  warnings: string[],
  decoding: UpdateDecoding,
  shared?: SharedDecodedValues
): ParsedPathAttribute {
  const afi = reader.readUint16()
  const safi = reader.readUint8()
  const nextHopLength = reader.readUint8()

  // The next hop's width says what it is, and the AFI does not: EVPN and the
  // VPN families all carry a plain IPv4 or IPv6 address here (the VTEP, for a
  // fabric), and VPN next hops arrive with an 8-byte zero RD in front.
  let nextHop = ''
  if (nextHopLength === 4) {
    nextHop = reader.readIpv4Address()
  } else if (nextHopLength === 12) {
    reader.skip(8) // RD, always zero on a next hop
    nextHop = reader.readIpv4Address()
  } else if (nextHopLength === 16) {
    nextHop = reader.readIpv6Address()
  } else if (nextHopLength === 24) {
    reader.skip(8) // RD, as above
    nextHop = reader.readIpv6Address()
  } else if (nextHopLength === 32) {
    // Global address followed by a link-local one; the global is the useful half.
    nextHop = reader.readIpv6Address()
    reader.skip(16)
  } else {
    reader.skip(nextHopLength)
    nextHop = `(${nextHopLength} bytes)`
  }

  // Reserved byte
  reader.readUint8()

  // Parse NLRI
  // The rest of the attribute is one NLRI block. EVPN frames its entries by
  // route type rather than by prefix length, so it needs its own reader.
  // Either reader's array is used as it is: copying it into another, by push,
  // left room for half as many again in every MP_REACH_NLRI.
  const nlri: BgpPrefix[] =
    safi === SAFI_EVPN
      ? parseEvpnPrefixes(reader, reader.remaining(), warnings, shared)
      : parsePrefixes(reader, reader.remaining(), warnings, afi, addPathFor(decoding, afi, safi), shared)

  return {
    type: 'MP_REACH_NLRI',
    afi,
    afiName: getAfiName(afi),
    safi,
    safiName: getSafiName(safi),
    nextHop,
    nlri,
  }
}

function parseMpUnreachNlri(
  reader: BinaryReader,
  _length: number,
  warnings: string[],
  decoding: UpdateDecoding,
  shared?: SharedDecodedValues
): ParsedPathAttribute {
  const afi = reader.readUint16()
  const safi = reader.readUint8()

  const withdrawnRoutes =
    safi === SAFI_EVPN
      ? parseEvpnPrefixes(reader, reader.remaining(), warnings, shared)
      : parsePrefixes(reader, reader.remaining(), warnings, afi, addPathFor(decoding, afi, safi), shared)

  return {
    type: 'MP_UNREACH_NLRI',
    afi,
    afiName: getAfiName(afi),
    safi,
    safiName: getSafiName(safi),
    withdrawnRoutes,
  }
}


function formatIpv6Prefix(octets: Uint8Array, _prefixLength: number): string {
  const fullOctets = new Uint8Array(16)
  fullOctets.set(octets)

  const groups: string[] = []
  for (let i = 0; i < 16; i += 2) {
    const value = (fullOctets[i] << 8) | fullOctets[i + 1]
    groups.push(value.toString(16))
  }

  // Simple IPv6 formatting (no zero compression)
  return groups.join(':')
}

/**
 * Detect an End-of-RIB marker (RFC 4724 §2).
 *
 * For IPv4 unicast the marker is the smallest possible UPDATE: no withdrawn
 * routes and no path attributes at all. For any other AFI/SAFI it is an UPDATE
 * whose only path attribute is an MP_UNREACH_NLRI that withdraws nothing.
 * Returns a display label ("IPv4 Unicast", "IPv6 Unicast", …) or null.
 *
 * This is worth surfacing because EoR is the landmark of a converged initial
 * advertisement — the thing to look for after a session (re-)establishes,
 * especially around graceful restart.
 */
export function endOfRibMarker(update: BgpUpdateMessage): string | null {
  if (update.withdrawnRoutes.length > 0 || update.nlri.length > 0) return null

  if (update.pathAttributes.length === 0) {
    return 'IPv4 Unicast'
  }

  if (update.pathAttributes.length === 1) {
    const parsed = update.pathAttributes[0].parsed
    if (parsed?.type === 'MP_UNREACH_NLRI' && parsed.withdrawnRoutes.length === 0) {
      return `${parsed.afiName} ${parsed.safiName}`
    }
  }

  return null
}

/**
 * Announced / withdrawn prefix totals across both the classic IPv4 fields and
 * the MP_REACH/MP_UNREACH attributes, so summaries agree with what the route
 * analysis screen counts.
 */
export function countUpdatePrefixes(update: BgpUpdateMessage): {
  announced: number
  withdrawn: number
} {
  let announced = update.nlri.length
  let withdrawn = update.withdrawnRoutes.length
  for (const attr of update.pathAttributes) {
    if (attr.parsed?.type === 'MP_REACH_NLRI') announced += attr.parsed.nlri.length
    if (attr.parsed?.type === 'MP_UNREACH_NLRI') withdrawn += attr.parsed.withdrawnRoutes.length
  }
  return { announced, withdrawn }
}

/**
 * Rebuild AS_PATH from AS4_PATH where the two disagree (RFC 6793 §4.2.3).
 *
 * A 4-byte AS number crossing a speaker that only understands 2-byte ones is
 * replaced in AS_PATH by AS_TRANS (23456), with the real numbers carried
 * alongside in AS4_PATH. Reading AS_PATH alone therefore reports 23456 as the
 * neighbour — everywhere: the route history, the AS path column, an `asn =`
 * filter. The reconstruction takes the tail of AS_PATH from AS4_PATH, keeping
 * the leading hops that only AS_PATH knows about.
 *
 * Both attributes are left in place; the detail view showing what actually
 * arrived is worth more than a tidy list.
 */
function reconcileAs4Path(attributes: BgpPathAttribute[]): BgpPathAttribute[] {
  const asPathIndex = attributes.findIndex((a) => a.typeCode === AS_PATH_TYPE_CODE)
  const as4Path = attributes.find((a) => a.typeCode === AS4_PATH_TYPE_CODE)
  if (asPathIndex < 0 || !as4Path) return attributes

  const asPath = attributes[asPathIndex].parsed
  if (asPath?.type !== 'AS_PATH' || as4Path.parsed?.type !== 'AS_PATH') return attributes

  const merged = mergeAsPathSegments(asPath.segments, as4Path.parsed.segments)
  if (!merged) return attributes

  const rebuilt = [...attributes]
  rebuilt[asPathIndex] = {
    ...attributes[asPathIndex],
    parsed: { type: 'AS_PATH', segments: merged },
  }
  return rebuilt
}

/** Count of AS numbers in a path, with an AS_SET counting as one hop (RFC 4271). */
function asPathHopCount(segments: AsPathSegment[]): number {
  return segments.reduce(
    (total, segment) =>
      total + (segment.type === 'AS_SET' || segment.type === 'AS_CONFED_SET' ? 1 : segment.asNumbers.length),
    0
  )
}

/**
 * Replace the last `AS4_PATH`-worth of hops in `asPath` with `as4Path`.
 * Returns null when AS4_PATH is the longer of the two, which RFC 6793 says to
 * treat as AS_PATH being authoritative.
 */
function mergeAsPathSegments(
  asPath: AsPathSegment[],
  as4Path: AsPathSegment[]
): AsPathSegment[] | null {
  const keep = asPathHopCount(asPath) - asPathHopCount(as4Path)
  if (keep < 0) return null

  const head: AsPathSegment[] = []
  let remaining = keep
  for (const segment of asPath) {
    if (remaining <= 0) break
    const hops = segment.type === 'AS_SET' || segment.type === 'AS_CONFED_SET' ? 1 : segment.asNumbers.length
    if (hops <= remaining) {
      head.push(segment)
      remaining -= hops
    } else {
      head.push({ ...segment, asNumbers: segment.asNumbers.slice(0, remaining) })
      remaining = 0
    }
  }

  return [...head, ...as4Path]
}
