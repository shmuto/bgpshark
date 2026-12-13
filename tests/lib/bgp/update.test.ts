import { describe, expect, test } from 'bun:test'
import { parseUpdateMessage } from '../../../src/lib/bgp/update'
import { parseBgpFromPackets } from '../../../src/lib/bgp/parser'
import type { RawPacket } from '../../../src/lib/pcap/types'
import { afiSafiKey, type UpdateDecoding } from '../../../src/lib/bgp/session'
import type { AsPathAttribute, BgpUpdateMessage } from '../../../src/lib/bgp/types'

const attr = (flags: number, type: number, value: number[]) => [flags, type, value.length, ...value]
const seg = (type: number, asns: number[], size: 2 | 4) => [
  type,
  asns.length,
  ...asns.flatMap((a) =>
    size === 2
      ? [(a >> 8) & 0xff, a & 0xff]
      : [(a >>> 24) & 0xff, (a >>> 16) & 0xff, (a >>> 8) & 0xff, a & 0xff]
  ),
]
const ORIGIN = attr(0x40, 1, [0])
const NEXT_HOP = attr(0x40, 3, [10, 0, 0, 1])

function update(attrs: number[], nlri: number[] = [], withdrawn: number[] = []) {
  return new Uint8Array([
    (withdrawn.length >> 8) & 0xff, withdrawn.length & 0xff, ...withdrawn,
    (attrs.length >> 8) & 0xff, attrs.length & 0xff, ...attrs,
    ...nlri,
  ])
}

const decoding = (over: Partial<UpdateDecoding> = {}): UpdateDecoding => ({
  fourByteAs: null,
  addPath: new Set(),
  ...over,
})

const asPathOf = (attrs: ReturnType<typeof parseUpdateMessage>['pathAttributes']) => {
  const found = attrs.find((a) => a.typeCode === 2)?.parsed
  return found?.type === 'AS_PATH' ? (found as AsPathAttribute).segments : null
}

describe('NLRI with Path Identifiers (RFC 7911)', () => {
  // 10.1.1.0/24 announced twice, once per path, as a session with ADD-PATH sends it.
  const withPathIds = [0, 0, 0, 1, 24, 10, 1, 1, 0, 0, 0, 2, 24, 10, 1, 1]

  test('reads the prefixes when the session negotiated ADD-PATH', () => {
    const warnings: string[] = []
    const msg = parseUpdateMessage(
      update([...ORIGIN, ...NEXT_HOP], withPathIds),
      warnings,
      decoding({ addPath: new Set([afiSafiKey(1, 1)]) })
    )

    expect(msg.nlri.map((p) => `${p.prefix}/${p.length}`)).toEqual(['10.1.1.0/24', '10.1.1.0/24'])
    expect(warnings).toEqual([])
  })

  test('a Path Identifier is not mistaken for prefixes when it is really there', () => {
    // Without the fix this decoded into 0.0.0.0/0 and friends — routes nobody
    // announced, a default route among them.
    const msg = parseUpdateMessage(
      update([...ORIGIN, ...NEXT_HOP], withPathIds),
      [],
      decoding({ addPath: new Set([afiSafiKey(1, 1)]) })
    )
    expect(msg.nlri.some((p) => p.length === 0)).toBe(false)
  })

  test('an NLRI block ending mid Path Identifier is reported', () => {
    const warnings: string[] = []
    parseUpdateMessage(
      update([...ORIGIN, ...NEXT_HOP], [0, 0]),
      warnings,
      decoding({ addPath: new Set([afiSafiKey(1, 1)]) })
    )
    expect(warnings.join(' ')).toContain('Path Identifier')
  })

  test('the Path Identifier is kept, not just stepped over', () => {
    // Two routes to the same prefix are two routes. Discarding the identifier
    // collapsed them into one everywhere downstream — the route history showed
    // a single entry, and a withdraw of one path read as the prefix going away.
    const msg = parseUpdateMessage(
      update([...ORIGIN, ...NEXT_HOP], withPathIds),
      [],
      decoding({ addPath: new Set([afiSafiKey(1, 1)]) })
    )

    expect(msg.nlri.map((p) => p.pathId)).toEqual([1, 2])
  })

  test('a prefix from a session without ADD-PATH carries no identifier', () => {
    // Absent rather than zero: there was no Path Identifier on the wire, which
    // is a different statement from one whose value happened to be 0.
    const msg = parseUpdateMessage(update([...ORIGIN, ...NEXT_HOP], [24, 10, 1, 1]), [], decoding())

    expect(msg.nlri[0].pathId).toBeUndefined()
  })

  test('a session without ADD-PATH still reads plain NLRI', () => {
    const msg = parseUpdateMessage(update([...ORIGIN, ...NEXT_HOP], [24, 10, 1, 1]), [], decoding())
    expect(msg.nlri.map((p) => `${p.prefix}/${p.length}`)).toEqual(['10.1.1.0/24'])
  })
})

describe('Path Identifiers when the OPENs were never captured', () => {
  // A capture that starts mid-session has no OPEN to learn ADD-PATH from, and
  // the difference between the two readings is not a near miss: the four
  // identifier bytes become a prefix length and an address, so a handful of
  // announced routes come back as a longer list of routes nobody sent, several
  // of them default routes, with every length legal and nothing to complain
  // about. So the block's own structure is asked instead — the same move
  // `asPathFits` makes for AS width — and the answer is declared either way.
  const undecided = decoding({ addPath: null })

  test('a block that only decodes as ADD-PATH is read that way, and says so', () => {
    const warnings: string[] = []
    const msg = parseUpdateMessage(
      update([...ORIGIN, ...NEXT_HOP], [0, 0, 0, 1, 32, 10, 1, 1, 1]),
      warnings,
      undecided
    )

    expect(msg.nlri).toEqual([{ prefix: '10.1.1.1', length: 32, pathId: 1 }])
    expect(warnings.join(' ')).toContain('only decodes as ADD-PATH')
  })

  test('the default routes a misread invents are the tell when both readings fit', () => {
    // Read plain, this block yields six 0.0.0.0/0 — a small Path Identifier is
    // mostly zero bytes, and a zero byte is a default route. One UPDATE does
    // not carry six of them; two paths to 10.1.1.0/24 is what was sent.
    const warnings: string[] = []
    const msg = parseUpdateMessage(
      update([...ORIGIN, ...NEXT_HOP], [0, 0, 0, 1, 24, 10, 1, 1, 0, 0, 0, 2, 24, 10, 1, 1]),
      warnings,
      undecided
    )

    expect(msg.nlri.map((p) => `${p.prefix}/${p.length}`)).toEqual(['10.1.1.0/24', '10.1.1.0/24'])
    expect(msg.nlri.map((p) => p.pathId)).toEqual([1, 2])
    expect(warnings.join(' ')).toContain('default routes')
  })

  test('bits set past a prefix length in the plain reading point to ADD-PATH', () => {
    // A large Path Identifier has no zero bytes to give it away, and both
    // readings consume the block. Read plain, 0x02 as a /1 and 0x04 as a /3
    // have bits past their length, which a router does not send; read with
    // Path Identifiers every prefix is clean. Wireshark uses the same tell.
    const warnings: string[] = []
    const msg = parseUpdateMessage(
      update([...ORIGIN, ...NEXT_HOP], [1, 2, 3, 4, 24, 10, 1, 1]),
      warnings,
      undecided
    )

    expect(msg.nlri).toEqual([{ prefix: '10.1.1.0', length: 24, pathId: 0x01020304 }])
    expect(warnings.join(' ')).toContain('bits set past their length')
  })

  test('a block that fits both ways with nothing to choose by says the answer is a guess', () => {
    // Two plain /24s are four bytes each, and so is a Path Identifier: the
    // same eight bytes are also one /24 behind the identifier 0x180a0101.
    const warnings: string[] = []
    const msg = parseUpdateMessage(
      update([...ORIGIN, ...NEXT_HOP], [24, 10, 1, 1, 24, 10, 1, 2]),
      warnings,
      undecided
    )

    expect(msg.nlri.map((p) => `${p.prefix}/${p.length}`)).toEqual(['10.1.1.0/24', '10.1.2.0/24'])
    expect(warnings.join(' ')).toContain('may be wrong')
  })

  test('ordinary NLRI is not talked about', () => {
    // The common case by far. Only the ADD-PATH reading runs out of block here,
    // so there is nothing undecided and nothing to warn about.
    const warnings: string[] = []
    const msg = parseUpdateMessage(update([...ORIGIN, ...NEXT_HOP], [24, 10, 1, 1]), warnings, undecided)

    expect(msg.nlri).toEqual([{ prefix: '10.1.1.0', length: 24 }])
    expect(warnings).toEqual([])
  })

  test('a session that was observed is not second-guessed', () => {
    // The block below fits both ways and its plain reading invents no default
    // route, so the structural guess would call it plain. The OPENs said
    // ADD-PATH, and what the OPENs said wins — with no warning, because
    // nothing here is uncertain.
    const warnings: string[] = []
    const msg = parseUpdateMessage(
      update([...ORIGIN, ...NEXT_HOP], [1, 2, 3, 4, 24, 10, 1, 1]),
      warnings,
      decoding({ addPath: new Set([afiSafiKey(1, 1)]) })
    )

    expect(msg.nlri).toEqual([{ prefix: '10.1.1.0', length: 24, pathId: 0x01020304 }])
    expect(warnings).toEqual([])
  })

  test('a block that decodes neither way keeps its own complaint', () => {
    // Nothing to choose between two impossible readings, so the guess stays out
    // of the way and the prefix length validation reports what is actually
    // wrong rather than being talked over.
    const warnings: string[] = []
    parseUpdateMessage(update([...ORIGIN, ...NEXT_HOP], [40, 10, 1, 1, 0, 0]), warnings, undecided)

    expect(warnings.join(' ')).toContain('exceeds the maximum 32')
    expect(warnings.join(' ')).not.toContain('only decodes as ADD-PATH')
  })
})

describe('prefix length validation', () => {
  test('a length beyond the family maximum is a warning, not a lost message', () => {
    const warnings: string[] = []
    const msg = parseUpdateMessage(update([...ORIGIN, ...NEXT_HOP], [40, 10, 1, 1, 0, 0]), warnings)

    // The attributes still arrived; only the bad NLRI block was abandoned.
    expect(msg.pathAttributes.length).toBe(2)
    expect(warnings.join(' ')).toContain('exceeds the maximum 32')
  })

  test('a prefix running past its block is a warning too', () => {
    const warnings: string[] = []
    parseUpdateMessage(update([...ORIGIN, ...NEXT_HOP], [24, 10]), warnings)
    expect(warnings.join(' ')).toContain('runs past the end')
  })

  test('the warning points at ADD-PATH, the usual cause', () => {
    const warnings: string[] = []
    parseUpdateMessage(update([...ORIGIN, ...NEXT_HOP], [40, 10, 1, 1, 0, 0]), warnings)
    expect(warnings.join(' ')).toContain('ADD-PATH')
  })
})

describe('AS_PATH sizing', () => {
  // Aggregation puts an AS_SET after the sequence, which is where guessing the
  // AS size from the byte count used to go wrong in both directions.
  const twoByte = [...seg(2, [65001, 65002], 2), ...seg(1, [65003], 2)]
  const fourByte = [...seg(2, [65001, 65002], 4), ...seg(1, [65003], 4)]

  test('a session that negotiated 4-byte reads a 4-byte path', () => {
    const msg = parseUpdateMessage(
      update([...ORIGIN, ...attr(0x40, 2, fourByte), ...NEXT_HOP], [24, 10, 1, 1]),
      [],
      decoding({ fourByteAs: true })
    )
    expect(asPathOf(msg.pathAttributes)).toEqual([
      { type: 'AS_SEQUENCE', asNumbers: [65001, 65002] },
      { type: 'AS_SET', asNumbers: [65003] },
    ])
  })

  test('a session that did not reads a 2-byte path', () => {
    const msg = parseUpdateMessage(
      update([...ORIGIN, ...attr(0x40, 2, twoByte), ...NEXT_HOP], [24, 10, 1, 1]),
      [],
      decoding({ fourByteAs: false })
    )
    expect(asPathOf(msg.pathAttributes)).toEqual([
      { type: 'AS_SEQUENCE', asNumbers: [65001, 65002] },
      { type: 'AS_SET', asNumbers: [65003] },
    ])
  })

  test('a 4-byte path is read correctly with no session to go on', () => {
    const msg = parseUpdateMessage(
      update([...ORIGIN, ...attr(0x40, 2, fourByte), ...NEXT_HOP], [24, 10, 1, 1]),
      [],
      decoding()
    )
    expect(asPathOf(msg.pathAttributes)).toEqual([
      { type: 'AS_SEQUENCE', asNumbers: [65001, 65002] },
      { type: 'AS_SET', asNumbers: [65003] },
    ])
  })

  test('a path that fits both ways without a session says so', () => {
    const warnings: string[] = []
    parseUpdateMessage(
      update([...ORIGIN, ...attr(0x40, 2, twoByte), ...NEXT_HOP], [24, 10, 1, 1]),
      warnings,
      decoding()
    )
    // Undecidable from the attribute alone, so the reading is declared rather
    // than presented as fact.
    expect(warnings.join(' ')).toContain('may be wrong')
  })

  test('an unambiguous single-segment path needs no warning', () => {
    const warnings: string[] = []
    const msg = parseUpdateMessage(
      update([...ORIGIN, ...attr(0x40, 2, seg(2, [65001, 65002], 2)), ...NEXT_HOP], [24, 10, 1, 1]),
      warnings,
      decoding()
    )
    expect(asPathOf(msg.pathAttributes)).toEqual([{ type: 'AS_SEQUENCE', asNumbers: [65001, 65002] }])
    expect(warnings).toEqual([])
  })
})

describe('AS4_PATH reconciliation (RFC 6793)', () => {
  test('the real AS number replaces AS_TRANS', () => {
    const msg = parseUpdateMessage(
      update(
        [
          ...ORIGIN,
          ...attr(0x40, 2, seg(2, [65001, 23456], 2)),
          ...attr(0xc0, 17, seg(2, [65001, 100000], 4)),
          ...NEXT_HOP,
        ],
        [24, 10, 1, 1]
      ),
      [],
      decoding({ fourByteAs: false })
    )
    expect(asPathOf(msg.pathAttributes)).toEqual([{ type: 'AS_SEQUENCE', asNumbers: [65001, 100000] }])
  })

  test('hops only AS_PATH knows about are kept in front', () => {
    const msg = parseUpdateMessage(
      update(
        [
          ...ORIGIN,
          ...attr(0x40, 2, seg(2, [65001, 65002, 23456], 2)),
          ...attr(0xc0, 17, seg(2, [100000], 4)),
          ...NEXT_HOP,
        ],
        [24, 10, 1, 1]
      ),
      [],
      decoding({ fourByteAs: false })
    )
    expect(asPathOf(msg.pathAttributes)).toEqual([
      { type: 'AS_SEQUENCE', asNumbers: [65001, 65002] },
      { type: 'AS_SEQUENCE', asNumbers: [100000] },
    ])
  })

  test('both attributes are still available for inspection', () => {
    const msg = parseUpdateMessage(
      update(
        [...ORIGIN, ...attr(0x40, 2, seg(2, [65001, 23456], 2)), ...attr(0xc0, 17, seg(2, [65001, 100000], 4)), ...NEXT_HOP],
        [24, 10, 1, 1]
      ),
      [],
      decoding({ fourByteAs: false })
    )
    expect(msg.pathAttributes.some((a) => a.typeCode === 17)).toBe(true)
  })

  test('an AS_PATH shorter than AS4_PATH is left alone', () => {
    // RFC 6793 says AS_PATH wins when it is the shorter of the two.
    const msg = parseUpdateMessage(
      update(
        [...ORIGIN, ...attr(0x40, 2, seg(2, [23456], 2)), ...attr(0xc0, 17, seg(2, [65001, 100000], 4)), ...NEXT_HOP],
        [24, 10, 1, 1]
      ),
      [],
      decoding({ fourByteAs: false })
    )
    expect(asPathOf(msg.pathAttributes)).toEqual([{ type: 'AS_SEQUENCE', asNumbers: [23456] }])
  })

  test('an UPDATE without AS4_PATH is untouched', () => {
    const msg = parseUpdateMessage(
      update([...ORIGIN, ...attr(0x40, 2, seg(2, [65001, 65002], 2)), ...NEXT_HOP], [24, 10, 1, 1]),
      [],
      decoding({ fourByteAs: false })
    )
    expect(asPathOf(msg.pathAttributes)).toEqual([{ type: 'AS_SEQUENCE', asNumbers: [65001, 65002] }])
  })
})

describe('malformed community attribute lengths', () => {
  test('COMMUNITIES whose length is not a multiple of 4 emits a warning and keeps rawValue', () => {
    const warnings: string[] = []
    const bad = [0, 1, 0, 2, 0xff]
    const msg = parseUpdateMessage(
      update([...ORIGIN, ...NEXT_HOP, ...attr(0xc0, 8, bad)], [24, 10, 1, 1]),
      warnings,
      decoding()
    )
    const comm = msg.pathAttributes.find((a) => a.typeCode === 8)
    expect(comm?.parsed).toBeUndefined()
    expect(Array.from(comm?.rawValue ?? [])).toEqual(bad)
    expect(warnings.some((w) => w.includes('COMMUNITIES'))).toBe(true)
  })

  test('LARGE_COMMUNITIES whose length is not a multiple of 12 emits a warning and keeps rawValue', () => {
    const warnings: string[] = []
    const bad = [0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3, 0xff]
    const msg = parseUpdateMessage(
      update([...ORIGIN, ...NEXT_HOP, ...attr(0xc0, 32, bad)], [24, 10, 1, 1]),
      warnings,
      decoding()
    )
    const lcomm = msg.pathAttributes.find((a) => a.typeCode === 32)
    expect(lcomm?.parsed).toBeUndefined()
    expect(Array.from(lcomm?.rawValue ?? [])).toEqual(bad)
    expect(warnings.some((w) => w.includes('LARGE_COMMUNITIES'))).toBe(true)
  })
})

describe('remembering what earlier NLRI showed when the OPENs were never captured', () => {
  // Through the whole decoder, which keeps one memory per direction.
  function packet(nlri: number[], frameIndex: number, srcPort = 51000): RawPacket {
    const body = update([...ORIGIN, ...NEXT_HOP], nlri)
    const message = new Uint8Array([...new Array(16).fill(0xff), 0, 19 + body.length, 2, ...body])
    return {
      frameIndex,
      timestamp: new Date(0),
      capturedLength: message.length,
      originalLength: message.length,
      srcIp: '10.0.0.1',
      dstIp: '10.0.0.2',
      srcPort,
      dstPort: 179,
      tcpPayload: message,
      tcpFlags: { fin: false, syn: false, rst: false, psh: true, ack: true, urg: false },
    }
  }
  const TWO_24S = [24, 10, 1, 1, 24, 10, 1, 2] // plain, or one /24 behind identifier 0x180a0101
  const THREE_24S = [24, 10, 1, 1, 24, 10, 1, 2, 24, 10, 1, 3] // plain only

  function prefixes(result: ReturnType<typeof parseBgpFromPackets>): string[][] {
    return result.packets.map((p) => (p.messages[0] as BgpUpdateMessage).nlri.map((n) => `${n.prefix}/${n.length}${n.pathId === undefined ? '' : `#${n.pathId}`}`))
  }

  test('a block that decodes either way follows one in the same direction that decoded one way', () => {
    const result = parseBgpFromPackets([packet(THREE_24S, 1), packet(TWO_24S, 2), packet(TWO_24S, 3)])

    expect(prefixes(result)[1]).toEqual(['10.1.1.0/24', '10.1.2.0/24'])
    expect(result.warnings).toEqual([])
  })

  test('an ADD-PATH session is announced once, not on every UPDATE', () => {
    const tagged = [0, 0, 0, 1, 32, 10, 1, 1, 1, 0, 0, 0, 2, 32, 10, 1, 1, 2]
    // Ambiguous on its own: identifier 0x180a0101 then 10.1.2.0/24, or two plain /24s.
    const result = parseBgpFromPackets([packet(tagged, 1), packet(tagged, 2), packet(TWO_24S, 3)])

    expect(prefixes(result)[2]).toEqual(['10.1.2.0/24#403308801'])
    expect(result.warnings.filter((w) => w.includes('only decodes as ADD-PATH'))).toHaveLength(1)
  })

  test('the memory is per direction: another session still has to show its own', () => {
    const result = parseBgpFromPackets([packet(THREE_24S, 1), packet(TWO_24S, 2, 52000)])

    expect(result.warnings.join(' ')).toContain('may be wrong')
  })

  test('a block that contradicts the memory says so', () => {
    const tagged = [0, 0, 0, 1, 32, 10, 1, 1, 1]
    const result = parseBgpFromPackets([packet(tagged, 1), packet(THREE_24S, 2)])

    expect(prefixes(result)[1]).toHaveLength(3)
    expect(result.warnings.join(' ')).toContain('although earlier NLRI in this direction only decoded with them')
  })
})
