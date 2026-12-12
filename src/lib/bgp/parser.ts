import { yieldToPage } from '../yield-to-page'
import { BinaryReader } from '../pcap/reader'
import { DecodedPacket } from '../pcap/byte-view'
import type { RawPacket } from '../pcap/types'
import {
  type BgpPacket,
  type BgpMessage,
  type BgpOpenMessage,
  type BgpParseResult,
  BgpMessageType,
} from './types'
import { parseOpenMessage } from './open'
import { parseNotificationMessage } from './notification'
import { parseUpdateMessageReader } from './update'
import { BgpSessionTracker, endpointKey, type UpdateDecoding } from './session'
import { getAfiName, getSafiName } from './constants'
import { NO_WARNINGS, SharedDecodedValues, fitted } from './shared-decode'

const BGP_HEADER_LENGTH = 19
const BGP_MIN_MESSAGE_LENGTH = 19
const BGP_MAX_MESSAGE_LENGTH = 4096
const EMPTY_BYTES = new Uint8Array(0)
const KEEPALIVE_MESSAGE: BgpMessage = { type: 'KEEPALIVE' }

/**
 * TCP segment reassembly
 * -----------------------
 * BGP messages are carried over a TCP byte stream, so a single BGP message may be
 * split across two or more captured TCP segments (common with large UPDATE bursts
 * or full-table dumps), and a single segment may contain the tail of one message,
 * several complete messages, and the start of another.
 *
 * We track one leftover byte buffer per TCP flow, where a flow is the directional
 * 4-tuple (srcIp, srcPort, dstIp, dstPort). The two directions of a session are
 * deliberately kept as separate flows since each direction is an independent TCP
 * byte stream. Before parsing a packet's payload, any leftover bytes from a
 * previous segment of the same flow are prepended to it.
 *
 * Frame attribution: a reassembled message is attributed to the frame in which it
 * COMPLETED (i.e. the packet whose payload supplied the final byte of the
 * message), not the frame where it started. This keeps frameIndex/timestamp
 * monotonic and simple for the UI (which sorts/displays by frame): a message
 * never gets attached to a frame index earlier than a frame it depends on, and
 * every BgpPacket entry corresponds 1:1 to an actual captured frame.
 *
 * Resynchronisation: a flow whose bytes do not start with a BGP header — a
 * capture started in the middle of a message, or a segment the capture lost —
 * is scanned forward for the next plausible header (see `findNextHeader`) and
 * parsing resumes there. Waiting for a segment that happens to start on a
 * message boundary instead loses everything in between, and during a table
 * transfer, where messages are packed back to back, that boundary may never
 * come. The skipped bytes are reported once per flow, not once per packet.
 *
 * Defensive cap: what a segment leaves unresolved — a message still waiting on
 * more bytes, or the last few bytes of a run being skipped, which may be the
 * start of a header — is kept as the flow's leftover buffer. A well-formed
 * pending message can never need more than BGP_MAX_MESSAGE_LENGTH bytes, so if
 * the leftover for a flow ever grows beyond that, the flow is considered
 * desynced: we drop the buffer and emit a warning instead of retaining it and
 * growing unbounded.
 */

/**
 * Concatenate two byte buffers
 */
function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

/**
 * Parse BGP messages from raw TCP packets, reassembling messages that span
 * multiple TCP segments of the same flow.
 */
export function parseBgpFromPackets(rawPackets: RawPacket[]): BgpParseResult {
  const decoder = createBgpDecoder()
  for (let i = 0; i < rawPackets.length; i++) decoder.addPacket(rawPackets[i], i)
  return decoder.finish()
}

/**
 * How long one slice of `parseBgpFromPacketsAsync` may run before it hands
 * the page back — the same budget as the route statistics' slices.
 */
const DECODE_SLICE_MS = 12

/**
 * How many packets are decoded between looks at the clock. A dense frame —
 * a full segment of small UPDATEs — is a few tens of microseconds, so this
 * keeps a slice within a fraction of a millisecond of its budget without
 * paying for a clock read per packet.
 */
const DECODE_CLOCK_EVERY = 16

export interface DecodeSliceOptions {
  /** Called after each slice with the packets decoded so far. */
  onProgress?: (done: number, total: number) => void
  /** Checked after each slice; true abandons the decode and resolves to null. */
  shouldStop?: () => boolean
  /** Budget per slice in milliseconds. Tests set 0 to slice as finely as possible. */
  sliceMs?: number
}

/**
 * `parseBgpFromPackets`, in slices that return to the event loop between
 * them, so the page can repaint the load gauge while a large capture decodes.
 *
 * Decoding a 100MB capture in one go held the page for about seven seconds
 * with the gauge frozen at the start of the stage, which reads as a hang. The
 * work and its result are identical: every bit of state that carries from one
 * packet to the next — each flow's reassembly buffer, each session's
 * negotiated decoding — lives in the decoder, not the loop, so a slice
 * boundary between two segments of one message is no different from the gap
 * between two loop iterations.
 */
export async function parseBgpFromPacketsAsync(
  rawPackets: RawPacket[],
  options: DecodeSliceOptions = {}
): Promise<BgpParseResult | null> {
  const { onProgress, shouldStop, sliceMs = DECODE_SLICE_MS } = options
  const decoder = createBgpDecoder()
  const total = rawPackets.length
  let sliceStart = performance.now()
  for (let i = 0; i < total; i++) {
    decoder.addPacket(rawPackets[i], i)
    if (i % DECODE_CLOCK_EVERY === DECODE_CLOCK_EVERY - 1 && performance.now() - sliceStart >= sliceMs) {
      onProgress?.(i + 1, total)
      await yieldToPage()
      if (shouldStop?.()) return null
      sliceStart = performance.now()
    }
  }
  onProgress?.(total, total)
  return decoder.finish()
}

/**
 * The decoder behind both entry points: packets go in one at a time, in
 * capture order, and `finish` returns what they decoded to.
 */
function createBgpDecoder() {
  const packets: BgpPacket[] = []
  const warnings: string[] = []
  const flowBuffers = new Map<string, Uint8Array>()
  // Flows currently being skipped through to the next BGP header, and how many
  // bytes have been skipped so far; absent while the flow is in sync.
  const flowSkipped = new Map<string, number>()
  // What each session negotiated in its OPENs. Packets are walked in capture
  // order, so by the time UPDATEs arrive the OPENs that govern how to read
  // them have already been seen.
  const sessions = new BgpSessionTracker()
  // One copy of each value the capture repeats; see shared-decode.ts.
  const shared = new SharedDecodedValues()
  const packetWarnings: string[] = []

  // Cache the last directional flow's keys and decoding: consecutive packets
  // usually belong to the same flow, avoiding three string concatenations per packet.
  let lastSrcIp = ''
  let lastDstIp = ''
  let lastSrcPort = -1
  let lastDstPort = -1
  let lastFlowKey = ''
  let lastFrom = ''
  let lastTo = ''
  let lastDecoding: UpdateDecoding | null = null

  /** Decode one packet; `i` is its position in the capture's TCP packets. */
  function addPacket(raw: RawPacket, i: number): void {
    if (packetWarnings.length > 0) packetWarnings.length = 0

    if (
      raw.srcIp !== lastSrcIp ||
      raw.dstIp !== lastDstIp ||
      raw.srcPort !== lastSrcPort ||
      raw.dstPort !== lastDstPort
    ) {
      lastSrcIp = raw.srcIp
      lastDstIp = raw.dstIp
      lastSrcPort = raw.srcPort
      lastDstPort = raw.dstPort
      lastFrom = endpointKey(lastSrcIp, lastSrcPort)
      lastTo = endpointKey(lastDstIp, lastDstPort)
      lastFlowKey = `${lastFrom}->${lastTo}`
      lastDecoding = null
    }

    try {
      const leftover = flowBuffers.size > 0 ? flowBuffers.get(lastFlowKey) : undefined
      const payload =
        leftover && leftover.length > 0 ? concatBytes(leftover, raw.tcpPayload) : raw.tcpPayload

      const decoding = lastDecoding ?? (lastDecoding = sessions.decodingFor(lastFrom, lastTo))
      const skippedBefore = flowSkipped.size > 0 ? flowSkipped.get(lastFlowKey) ?? null : null
      const { messages, remainder, sawOpen, skipped } = parseBgpMessages(
        payload,
        packetWarnings,
        i + 1,
        sessions,
        lastFrom,
        lastTo,
        decoding,
        shared,
        skippedBefore
      )
      if (sawOpen) lastDecoding = null
      if (skipped !== null) flowSkipped.set(lastFlowKey, skipped)
      else if (skippedBefore !== null) flowSkipped.delete(lastFlowKey)

      if (remainder.length > BGP_MAX_MESSAGE_LENGTH) {
        packetWarnings.push(
          `Packet ${i + 1}: TCP flow ${lastFlowKey} appears desynced ` +
            `(buffered ${remainder.length} bytes exceeds max BGP message length ` +
            `${BGP_MAX_MESSAGE_LENGTH}). Discarding buffered data.`
        )
        flowBuffers.delete(lastFlowKey)
      } else if (remainder.length > 0) {
        flowBuffers.set(lastFlowKey, remainder)
      } else if (leftover) {
        flowBuffers.delete(lastFlowKey)
      }

      if (messages.length > 0) {
        packets.push(new DecodedPacket({
          frameIndex: raw.frameIndex,
          timestamp: raw.timestamp,
          srcIp: raw.srcIp,
          dstIp: raw.dstIp,
          srcPort: raw.srcPort,
          dstPort: raw.dstPort,
          messages,
          rawData: raw.tcpPayload,
          parseWarnings: packetWarnings.length > 0 ? packetWarnings.slice() : NO_WARNINGS,
        }))
      }

      if (packetWarnings.length > 0) {
        for (let w = 0; w < packetWarnings.length; w++) warnings.push(packetWarnings[w])
      }
    } catch (e) {
      warnings.push(
        `Packet ${i + 1}: BGP parse error - ${e instanceof Error ? e.message : String(e)}`
      )
    }
  }

  function finish(): BgpParseResult {
    // Flag any flow that still has an incomplete message buffered once the
    // capture ends, rather than silently discarding it.
    for (const [key, skipped] of flowSkipped) {
      warnings.push(
        `Flow ${key}: capture ended after skipping ${skipped} byte(s) without finding another BGP header.`
      )
    }
    for (const [key, remainder] of flowBuffers) {
      if (remainder.length > 0) {
        warnings.push(
          `Flow ${key}: capture ended with ${remainder.length} incomplete byte(s) buffered ` +
            `(partial BGP message never completed).`
        )
      }
    }
    return { packets, warnings }
  }

  return { addPacket, finish }
}

/**
 * Result of parsing all complete BGP messages out of a (possibly reassembled)
 * TCP payload, along with any trailing bytes that belong to a message which is
 * not yet complete and must be carried over to the next segment of the flow.
 */
interface BgpMessagesResult {
  messages: BgpMessage[]
  remainder: Uint8Array
  sawOpen: boolean
  /** Bytes skipped so far looking for a header, or null when the flow is in sync. */
  skipped: number | null
}

/** Smallest valid length per message type (RFC 4271 §4, RFC 2918 §3). */
const MIN_LENGTH_BY_TYPE: ReadonlyArray<number> = [
  0, // unused
  29, // OPEN
  23, // UPDATE
  21, // NOTIFICATION
  19, // KEEPALIVE
  23, // ROUTE-REFRESH
]

function markerAt(bytes: Uint8Array, at: number): boolean {
  for (let k = 0; k < 16; k++) if (bytes[at + k] !== 0xff) return false
  return true
}

/**
 * Could a BGP message start at `at`? Stricter than the check a flow in sync
 * gets, because here the bytes are someone else's payload and sixteen 0xFF in
 * a row is not impossible: the type has to be one this parser reads, the
 * length valid for it, and — when the buffer reaches that far — the message
 * has to end where another header begins.
 */
function isPlausibleHeader(bytes: Uint8Array, at: number): boolean {
  if (at + BGP_HEADER_LENGTH > bytes.length || !markerAt(bytes, at)) return false
  const length = (bytes[at + 16] << 8) | bytes[at + 17]
  const type = bytes[at + 18]
  if (type < BgpMessageType.OPEN || type > BgpMessageType.ROUTE_REFRESH) return false
  if (length < MIN_LENGTH_BY_TYPE[type] || length > BGP_MAX_MESSAGE_LENGTH) return false
  if (type === BgpMessageType.KEEPALIVE && length !== BGP_HEADER_LENGTH) return false
  const end = at + length
  return end + 16 > bytes.length || markerAt(bytes, end)
}

/** The offset of the first plausible header at or after `from`, or -1. */
function findNextHeader(bytes: Uint8Array, from: number): number {
  const last = bytes.length - BGP_HEADER_LENGTH
  for (let at = from; at <= last; at++) {
    if (bytes[at] === 0xff && isPlausibleHeader(bytes, at)) return at
  }
  return -1
}

function parseBgpMessages(
  payload: Uint8Array,
  warnings: string[],
  packetIndex: number,
  sessions: BgpSessionTracker,
  from: string,
  to: string,
  initialDecoding: UpdateDecoding,
  shared: SharedDecodedValues,
  skippedBefore: number | null = null
): BgpMessagesResult {
  const messages: BgpMessage[] = []
  const reader = new BinaryReader(payload, false) // BGP uses network byte order (big-endian)
  let decoding = initialDecoding
  let sawOpen = false
  let skipped = skippedBefore

  while (reader.remaining() >= BGP_HEADER_LENGTH) {
    const startOffset = reader.offset

    // Validate marker (16 bytes of 0xFF) without allocating a view.
    const hasMarker = reader.hasBgpMarker()
    const length = hasMarker ? reader.peekUint16At(16) : 0
    const inSync =
      skipped === null
        ? hasMarker && length >= BGP_MIN_MESSAGE_LENGTH && length <= BGP_MAX_MESSAGE_LENGTH
        : isPlausibleHeader(payload, startOffset)

    if (!inSync) {
      // A corrupt stream, a lost segment, or a capture that began in the
      // middle of a message. Skip ahead to the next thing that looks like a
      // header rather than giving up on the flow until a segment happens to
      // start on a message boundary.
      if (skipped === null) {
        warnings.push(
          (hasMarker
            ? `Packet ${packetIndex}: Invalid BGP message length ${length} at offset ${startOffset}`
            : `Packet ${packetIndex}: Invalid BGP marker at offset ${startOffset}`) +
            '. The capture may have started mid-message or lost a segment; skipping to the next BGP header.'
        )
        skipped = 0
      }
      const next = findNextHeader(payload, startOffset + 1)
      // Not found: keep the last bytes, which may be the start of a header
      // whose rest is in the next segment.
      const resumeAt = next >= 0 ? next : Math.max(startOffset + 1, payload.length - (BGP_HEADER_LENGTH - 1))
      skipped += resumeAt - startOffset
      reader.seek(resumeAt)
      if (next < 0) break
      continue
    }

    if (skipped !== null) {
      warnings.push(
        `Packet ${packetIndex}: Resynchronised on a BGP header at offset ${startOffset} after skipping ${skipped} byte(s).`
      )
      skipped = null
    }

    if (reader.remaining() < length) {
      // Message spans multiple TCP segments - stop here so the unparsed tail
      // (still at startOffset) is buffered for the next segment of this flow.
      break
    }

    // Consume header: marker already checked above.
    reader.skip(16)
    const headerLength = reader.readUint16()
    const headerType = reader.readUint8()
    const messageBodyLength = headerLength - BGP_HEADER_LENGTH
    const messageReader = reader.subReader(messageBodyLength)

    try {
      const message = parseBgpMessageBody(
        headerType,
        messageReader,
        decoding,
        warnings,
        packetIndex,
        shared
      )
      if (message) {
        // Registered as it is read, so an OPEN and an UPDATE arriving in the
        // same segment are still read in the right order.
        if (message.type === 'OPEN') {
          sessions.observeOpen(from, message as BgpOpenMessage)
          decoding = sessions.decodingFor(from, to)
          sawOpen = true
        }
        messages.push(message)
      }
    } catch (e) {
      warnings.push(
        `Packet ${packetIndex}: Error parsing BGP message type ${headerType}: ` +
          `${e instanceof Error ? e.message : String(e)}`
      )
    }
  }

  // Whatever hasn't been consumed into a complete message - whether because
  // the loop ran out of bytes for even a header, hit an invalid marker/length,
  // or is waiting on more bytes for a message in progress - is returned as the
  // remainder. The caller (parseBgpFromPackets) is responsible for bounding
  // how large this is allowed to grow across segments of the same flow.
  const remainder = reader.offset === payload.length ? EMPTY_BYTES : payload.slice(reader.offset)

  return { messages: fitted(messages), remainder, sawOpen, skipped }
}

/**
 * Parse BGP message body based on type
 */
function parseBgpMessageBody(
  type: number,
  reader: BinaryReader,
  decoding: UpdateDecoding,
  warnings: string[],
  packetIndex: number,
  shared?: SharedDecodedValues
): BgpMessage | null {
  switch (type) {
    case BgpMessageType.OPEN:
      return parseOpenMessage(reader)

    case BgpMessageType.UPDATE: {
      // Into the packet's own list, so they surface next to the packet they
      // came from. These used to go into a module-level array that nothing ever
      // read, which meant the UPDATE parser's warnings — a prefix length past
      // the family maximum, an NLRI block that decodes two different ways —
      // were collected and then dropped. The parser was talking to no one.
      const before = warnings.length
      const message = parseUpdateMessageReader(reader, warnings, decoding, shared)
      for (let i = before; i < warnings.length; i++) {
        warnings[i] = `Packet ${packetIndex}: ${warnings[i]}`
      }
      return message
    }

    case BgpMessageType.NOTIFICATION:
      return parseNotificationMessage(reader)

    case BgpMessageType.KEEPALIVE:
      return KEEPALIVE_MESSAGE

    case BgpMessageType.ROUTE_REFRESH:
      return parseRouteRefreshMessage(reader)

    default:
      return null
  }
}

/**
 * Parse ROUTE-REFRESH message
 */
function parseRouteRefreshMessage(reader: BinaryReader): BgpMessage {
  const afi = reader.readUint16()
  reader.skip(1) // Reserved
  const safi = reader.readUint8()

  return {
    type: 'ROUTE_REFRESH',
    afi,
    safi,
    afiName: getAfiName(afi),
    safiName: getSafiName(safi),
  }
}
