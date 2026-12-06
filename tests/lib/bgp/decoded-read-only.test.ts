/**
 * Decoded messages are shared: `shared-decode.ts` hands one object to every
 * message that repeats a path attribute block, an attribute or a prefix, and
 * `pcap/shared-values.ts` does the same for frame-level values. A write to one
 * of them would silently change every other message holding it.
 *
 * So the consumers are run here over deeply frozen packets. Test files are ES
 * modules, which run in strict mode, so a write to a frozen object throws
 * instead of passing unnoticed.
 */
import { describe, expect, test } from 'bun:test'
import { computeAlerts, scopeAlerts } from '../../../src/components/dashboard/alerts'
import { groupFindings } from '../../../src/components/dashboard/findings'
import { parseBgpFromPackets } from '../../../src/lib/bgp/parser'
import { peeringKey } from '../../../src/lib/bgp/peering'
import { aggregatePrefixStats } from '../../../src/lib/bgp/prefix-stats'
import { getFilterFieldValues, matchPacket, parseQuery } from '../../../src/lib/filter/parser'
import { parsePcap } from '../../../src/lib/pcap'
import { SCENARIOS } from '../../../testlab/scenarios'

function deepFreeze<T>(value: T, seen = new Set<unknown>()): T {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  // Typed arrays cannot be frozen while they have elements; their bytes are
  // views of the capture and are not what this guards.
  if (ArrayBuffer.isView(value)) return value
  for (const key of Reflect.ownKeys(value as object)) {
    deepFreeze((value as Record<PropertyKey, unknown>)[key], seen)
  }
  return Object.freeze(value)
}

const QUERIES = [
  'type = UPDATE',
  'prefix = 10.0.0.0/8',
  'prefix != 10.0.0.0/8',
  'asn = 65001',
  'not ip = 10.0.0.1',
  'med > 0',
  'community contains 65000',
]

describe('decoded packets are never written to', () => {
  for (const scenario of SCENARIOS) {
    test(scenario.id, async () => {
      const { bytes } = await scenario.build()
      const pcap = parsePcap(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)
      const packets = deepFreeze(parseBgpFromPackets(pcap.packets).packets)
      // Frozen arrays still allow reading; only the consumers' writes throw.
      const alerts = computeAlerts(packets, pcap.allPackets, 'en')
      groupFindings(alerts)
      for (const scope of new Set(packets.map((p) => peeringKey(p.srcIp, p.dstIp)))) {
        const sessionPackets = packets.filter((p) => peeringKey(p.srcIp, p.dstIp) === scope)
        scopeAlerts(alerts, packets, scope, 'en', sessionPackets)
      }
      aggregatePrefixStats(packets)
      for (const query of QUERIES) {
        const parsed = parseQuery(query)
        for (const packet of packets) matchPacket(packet, parsed)
      }
      for (const field of ['prefix', 'asn', 'community', 'next_hop'] as const) {
        getFilterFieldValues(packets, field)
      }
      expect(Object.isFrozen(packets)).toBe(true)
    })
  }
})
