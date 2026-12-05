import { describe, test, expect } from 'bun:test'
import { computeAlerts } from '../../../src/components/dashboard/alerts'
import type { DashboardAlert } from '../../../src/components/dashboard/types'
import type {
  BgpMessage,
  BgpPacket,
  BgpPathAttribute,
  BgpPrefix,
  BgpUpdateMessage,
  ParsedPathAttribute,
} from '../../../src/lib/bgp/types'
import type { GenericPacket } from '../../../src/lib/pcap/types'

function at(second: number): Date {
  return new Date(Date.UTC(2024, 0, 1, 0, 0, second))
}

function packet(src: string, dst: string, second: number, messages: BgpMessage[]): BgpPacket {
  return {
    frameIndex: second,
    timestamp: at(second),
    srcIp: src,
    dstIp: dst,
    srcPort: 179,
    dstPort: 50000,
    messages,
    rawData: new Uint8Array(),
    parseWarnings: [],
  }
}

/** A NOTIFICATION carrying the OPEN Message Error / Bad Peer AS of the report. */
function notification(
  src: string,
  dst: string,
  second: number,
  errorCode = 2,
  errorSubcode = 2
): BgpPacket {
  return packet(src, dst, second, [
    {
      type: 'NOTIFICATION',
      errorCode,
      errorSubcode,
      errorCodeName: 'OPEN Message Error',
      errorSubcodeName: errorSubcode === 2 ? 'Bad Peer AS' : 'Unsupported Version Number',
      data: new Uint8Array(),
      hint: '',
    },
  ])
}

function open(src: string, dst: string, second: number): BgpPacket {
  return packet(src, dst, second, [
    {
      type: 'OPEN',
      version: 4,
      myAs: 65001,
      holdTime: 90,
      bgpIdentifier: src,
      optParamLength: 0,
      capabilities: [],
    },
  ])
}

function prefix(text: string): BgpPrefix {
  const [address, length] = text.split('/')
  return { prefix: address, length: Number(length) }
}

function attribute(parsed: ParsedPathAttribute): BgpPathAttribute {
  return {
    flags: { optional: false, transitive: true, partial: false, extendedLength: false },
    typeCode: 0,
    typeName: parsed.type,
    length: 0,
    rawValue: new Uint8Array(),
    parsed,
  }
}

function update(
  src: string,
  second: number,
  fields: Partial<BgpUpdateMessage>,
  dst = '10.255.255.255'
): BgpPacket {
  const message: BgpUpdateMessage = {
    type: 'UPDATE',
    withdrawnRoutesLength: 0,
    withdrawnRoutes: [],
    totalPathAttrLength: 0,
    pathAttributes: [],
    nlri: [],
    ...fields,
  }
  return packet(src, dst, second, [message])
}

function announce(
  src: string,
  second: number,
  text: string,
  asns: number[] = [65001],
  dst?: string
): BgpPacket {
  return update(
    src,
    second,
    {
      nlri: [prefix(text)],
      pathAttributes: [
        attribute({ type: 'AS_PATH', segments: [{ type: 'AS_SEQUENCE', asNumbers: asns }] }),
        attribute({ type: 'NEXT_HOP', address: src }),
      ],
    },
    dst
  )
}

function withdraw(src: string, second: number, text: string, dst?: string): BgpPacket {
  return update(src, second, { withdrawnRoutes: [prefix(text)] }, dst)
}

function byId(alerts: DashboardAlert[], prefixOfId: string): DashboardAlert[] {
  return alerts.filter((alert) => alert.id.startsWith(prefixOfId))
}

describe('NOTIFICATION grouping', () => {
  test('a peer retrying the same rejected OPEN is one row', () => {
    // The bug this replaces: three identical rows burying every other finding.
    const alerts = computeAlerts([
      notification('10.10.0.2', '10.10.0.1', 0),
      notification('10.10.0.2', '10.10.0.1', 30),
      notification('10.10.0.2', '10.10.0.1', 60),
    ])

    expect(alerts).toHaveLength(1)
    expect(alerts[0].title).toBe('NOTIFICATION: OPEN Message Error / Bad Peer AS')
    expect(alerts[0].detail).toBe('10.10.0.2 → 10.10.0.1')
    expect(alerts[0].count).toBe(3)
    expect(alerts[0].timeSpan).toEqual({ start: at(0), end: at(60) })
  })

  test('a single NOTIFICATION carries no count and no range', () => {
    const alerts = computeAlerts([notification('10.10.0.2', '10.10.0.1', 0)])

    expect(alerts[0].count).toBe(1)
    expect(alerts[0].timeSpan).toBeUndefined()
  })

  test('the row links to the first occurrence, keeping filter and packetIndex', () => {
    const alerts = computeAlerts([
      open('10.10.0.1', '10.10.0.2', 0),
      notification('10.10.0.2', '10.10.0.1', 1),
      notification('10.10.0.2', '10.10.0.1', 2),
    ])

    expect(alerts[0].packetIndex).toBe(1)
    expect(alerts[0].timestamp).toEqual(at(1))
    expect(alerts[0].filter).toBe(
      '(src=10.10.0.2 and dst=10.10.0.1) or (src=10.10.0.1 and dst=10.10.0.2)'
    )
  })

  test('the first occurrence wins even when the capture is out of time order', () => {
    const alerts = computeAlerts([
      notification('10.10.0.2', '10.10.0.1', 60),
      notification('10.10.0.2', '10.10.0.1', 5),
    ])

    expect(alerts[0].timestamp).toEqual(at(5))
    expect(alerts[0].packetIndex).toBe(1)
    expect(alerts[0].timeSpan).toEqual({ start: at(5), end: at(60) })
  })

  test('a different subcode is a different fault and keeps its own row', () => {
    const alerts = computeAlerts([
      notification('10.10.0.2', '10.10.0.1', 0, 2, 2),
      notification('10.10.0.2', '10.10.0.1', 1, 2, 1),
    ])

    expect(alerts).toHaveLength(2)
    expect(alerts.every((alert) => alert.count === 1)).toBe(true)
  })

  test('the other direction is a different sender and keeps its own row', () => {
    const alerts = computeAlerts([
      notification('10.10.0.2', '10.10.0.1', 0),
      notification('10.10.0.1', '10.10.0.2', 1),
    ])

    expect(alerts).toHaveLength(2)
  })
})

describe('alert ordering', () => {
  test('critical first, then the busiest row, then the most recent', () => {
    const alerts = computeAlerts([
      // Two peers each flapping a route, one worse than the other.
      announce('192.0.2.1', 0, '10.0.1.0/24'),
      withdraw('192.0.2.1', 1, '10.0.1.0/24'),
      announce('192.0.2.1', 2, '10.0.2.0/24'),
      withdraw('192.0.2.1', 3, '10.0.2.0/24'),
      announce('192.0.2.1', 4, '10.0.2.0/24'),
      withdraw('192.0.2.1', 5, '10.0.2.0/24'),
      // A repeated NOTIFICATION, which must still outrank every warning.
      notification('10.10.0.2', '10.10.0.1', 6),
      notification('10.10.0.2', '10.10.0.1', 7),
    ])

    expect(alerts[0].severity).toBe('critical')
    expect(alerts[1].id).toBe('route-flap-10.0.2.0/24')
    expect(alerts[2].id).toBe('route-flap-10.0.1.0/24')
  })

  test('the session flap row survives the count-aware sort', () => {
    const alerts = computeAlerts([
      open('10.10.0.1', '10.10.0.2', 0),
      open('10.10.0.2', '10.10.0.1', 1),
      open('10.10.0.1', '10.10.0.2', 2),
      open('10.10.0.2', '10.10.0.1', 3),
    ])

    const flap = byId(alerts, 'flap-')[0]
    expect(flap.detail).toBe('10.10.0.1 ↔ 10.10.0.2 — 4 OPEN messages (~2 establishments)')
    expect(flap.count).toBeUndefined()
  })
})

describe('route-level alerts', () => {
  test('a prefix withdrawn and re-announced is reported even though sessions are healthy', () => {
    const alerts = computeAlerts([
      announce('10.10.0.2', 0, '192.168.2.0/24'),
      withdraw('10.10.0.2', 1, '192.168.2.0/24'),
      announce('10.10.0.2', 3, '192.168.2.0/24', [65002, 65002, 65002]),
    ])

    const flap = byId(alerts, 'route-flap-')[0]
    expect(flap.severity).toBe('warning')
    expect(flap.title).toBe('Route flapping: 192.168.2.0/24')
    expect(flap.filter).toBe('prefix = 192.168.2.0/24')
    expect(flap.packetIndex).toBe(1) // the withdraw, where the route went away
    expect(flap.count).toBe(1)
    expect(flap.timeSpan).toBeUndefined()
  })

  test('a prepended re-announcement is reported as an AS_PATH change', () => {
    const alerts = computeAlerts([
      announce('10.10.0.2', 0, '192.168.2.0/24', [65002]),
      withdraw('10.10.0.2', 1, '192.168.2.0/24'),
      announce('10.10.0.2', 3, '192.168.2.0/24', [65002, 65002, 65002]),
    ])

    const changed = byId(alerts, 'route-aspath-')[0]
    expect(changed.severity).toBe('warning')
    expect(changed.title).toBe('AS_PATH changed: 192.168.2.0/24')
    // Prepending reads as a count here and on the routes screen alike, so the
    // number of prepends is the thing on screen rather than something to count.
    expect(changed.detail).toBe('from 10.10.0.2 to 10.255.255.255: 65002 → 65002×3')
    expect(changed.filter).toBe('prefix = 192.168.2.0/24')
    expect(changed.packetIndex).toBe(2) // the announcement that differs
    expect(changed.count).toBe(2)
  })

  test('a stable route announced by many peers with one path raises nothing', () => {
    const alerts = computeAlerts([
      announce('192.0.2.1', 0, '10.0.12.0/24'),
      announce('192.0.2.2', 1, '10.0.12.0/24'),
      announce('192.0.2.3', 2, '10.0.12.0/24'),
    ])

    expect(alerts).toEqual([])
  })

  test('a repeatedly flapping prefix reports its span and its worst-first count', () => {
    const alerts = computeAlerts([
      announce('192.0.2.1', 0, '10.0.12.0/24'),
      withdraw('192.0.2.1', 1, '10.0.12.0/24'),
      announce('192.0.2.1', 2, '10.0.12.0/24'),
      withdraw('192.0.2.1', 9, '10.0.12.0/24'),
    ])

    const flap = byId(alerts, 'route-flap-')[0]
    expect(flap.count).toBe(2)
    expect(flap.detail).toBe('2 announcements, 2 withdrawals')
    expect(flap.timeSpan).toEqual({ start: at(1), end: at(9) })
  })

  test('only the worst five flapping prefixes get a row, the rest are summarised', () => {
    const packets: BgpPacket[] = []
    // Seven prefixes, flapping progressively less, so the cut is unambiguous.
    for (let i = 0; i < 7; i++) {
      for (let cycle = 0; cycle <= 7 - i; cycle++) {
        packets.push(announce('192.0.2.1', packets.length, `10.0.${i}.0/24`))
        packets.push(withdraw('192.0.2.1', packets.length, `10.0.${i}.0/24`))
      }
    }

    const alerts = computeAlerts(packets)
    const rows = byId(alerts, 'route-flap-').filter((alert) => alert.id !== 'route-flap-more')
    expect(rows).toHaveLength(5)
    expect(rows.map((alert) => alert.title)).toEqual([
      'Route flapping: 10.0.0.0/24',
      'Route flapping: 10.0.1.0/24',
      'Route flapping: 10.0.2.0/24',
      'Route flapping: 10.0.3.0/24',
      'Route flapping: 10.0.4.0/24',
    ])

    const summary = alerts.find((alert) => alert.id === 'route-flap-more')
    expect(summary?.title).toBe('2 more prefixes flapped')
  })

  test('ties among the worst keep the order the routes were first seen, and the summary counts the rest', () => {
    // Eight prefixes flapping once each, all at the same moment: nothing
    // separates them but the order they appeared in, which is what a full
    // sort, being stable, kept.
    const packets: BgpPacket[] = []
    for (let i = 0; i < 8; i++) packets.push(announce('192.0.2.1', 0, `10.0.${i}.0/24`))
    for (let i = 0; i < 8; i++) packets.push(withdraw('192.0.2.1', 1, `10.0.${i}.0/24`))

    const alerts = computeAlerts(packets)
    const rows = byId(alerts, 'route-flap-').filter((alert) => alert.id !== 'route-flap-more')
    expect(rows.map((alert) => alert.title)).toEqual([0, 1, 2, 3, 4].map((i) => `Route flapping: 10.0.${i}.0/24`))
    const summary = alerts.find((alert) => alert.id === 'route-flap-more')
    expect(summary?.title).toBe('3 more prefixes flapped')
    expect(summary?.count).toBe(3)
  })

  test('a withdrawn route never seen announced flaps but has no path change', () => {
    // The capture started mid-session: the route was up before it began.
    const alerts = computeAlerts([withdraw('192.0.2.1', 0, '10.0.12.0/24')])

    expect(byId(alerts, 'route-flap-')).toHaveLength(1)
    expect(byId(alerts, 'route-aspath-')).toHaveLength(0)
  })
})

/**
 * The two rules that fire on something *missing* from a capture.
 *
 * Every other rule in this file reacts to a message that arrived. These react
 * to one that never did, which is how a fault at the far end shows up when the
 * capture was taken on one router — and is why a session that never came up
 * used to be summarised as "every session looks healthy".
 */
describe('sessions that never got going', () => {
  function tcp(
    src: string,
    dst: string,
    second: number,
    flags: Partial<{ syn: boolean; ack: boolean; rst: boolean; fin: boolean; psh: boolean; urg: boolean }> = {}
  ): GenericPacket {
    return {
      frameIndex: second,
      timestamp: at(second),
      capturedLength: 60,
      originalLength: 60,
      frameBytes: new Uint8Array(),
      srcIp: src,
      dstIp: dst,
      protocol: 'TCP',
      protocolNumber: 6,
      srcPort: src === '10.0.0.2' ? 179 : 51000,
      dstPort: src === '10.0.0.2' ? 51000 : 179,
      tcpFlags: {
        syn: false, ack: false, rst: false, fin: false, psh: false, urg: false,
        ...flags,
      },
      payloadLength: 0,
    }
  }

  /** SYN, SYN-ACK, ACK between A and B. */
  function handshake(second: number): GenericPacket[] {
    return [
      tcp('10.0.0.1', '10.0.0.2', second, { syn: true }),
      tcp('10.0.0.2', '10.0.0.1', second, { syn: true, ack: true }),
      tcp('10.0.0.1', '10.0.0.2', second, { ack: true }),
    ]
  }

  const open: BgpMessage = { type: 'OPEN' } as BgpMessage

  test('a connection that is accepted and then answered with nothing is reported', () => {
    const alerts = computeAlerts(
      [packet('10.0.0.1', '10.0.0.2', 1, [open])],
      handshake(0)
    )

    const alert = byId(alerts, 'no-reply-')[0]
    expect(alert).toBeDefined()
    expect(alert.severity).toBe('critical')
    expect(alert.title).toContain('10.0.0.2')
    // The point of the row is what it rules out, so the detail has to say that
    // the handshake succeeded rather than only that BGP is missing.
    expect(alert.detail).toContain('port 179')
  })

  test('repeated attempts are one row that counts them', () => {
    const alerts = computeAlerts(
      [
        packet('10.0.0.1', '10.0.0.2', 1, [open]),
        packet('10.0.0.1', '10.0.0.2', 60, [open]),
      ],
      [...handshake(0), ...handshake(59)]
    )

    const rows = byId(alerts, 'no-reply-')
    expect(rows).toHaveLength(1)
    expect(rows[0].count).toBe(2)
  })

  test('a healthy session where both ends speak stays quiet', () => {
    const alerts = computeAlerts(
      [
        packet('10.0.0.1', '10.0.0.2', 1, [open]),
        packet('10.0.0.2', '10.0.0.1', 2, [open]),
      ],
      handshake(0)
    )

    expect(byId(alerts, 'no-reply-')).toHaveLength(0)
    expect(byId(alerts, 'one-direction-')).toHaveLength(0)
  })

  test('a refused connection is not reported as an unanswered one', () => {
    // SYN answered by RST: nothing was ever accepted, so this is S1's case and
    // computeTransportAlerts owns it. Firing here as well would be a second,
    // worse explanation of the same packets.
    const alerts = computeAlerts(
      [],
      [
        tcp('10.0.0.1', '10.0.0.2', 0, { syn: true }),
        tcp('10.0.0.2', '10.0.0.1', 0, { rst: true, ack: true }),
      ]
    )

    expect(byId(alerts, 'no-reply-')).toHaveLength(0)
  })

  test('a capture with one direction in it says so, and says why it might be', () => {
    const alerts = computeAlerts(
      [packet('10.0.0.1', '10.0.0.2', 1, [open])],
      [tcp('10.0.0.1', '10.0.0.2', 0, { syn: true })]
    )

    const alert = byId(alerts, 'one-direction-')[0]
    expect(alert).toBeDefined()
    expect(alert.severity).toBe('critical')
    // Both readings, because the file cannot tell them apart and one of them
    // is an outage rather than a capture problem.
    expect(alert.detail).toContain('not arriving')
  })

  test('one direction suppresses the no-reply row rather than stacking with it', () => {
    const alerts = computeAlerts(
      [packet('10.0.0.1', '10.0.0.2', 1, [open])],
      [tcp('10.0.0.1', '10.0.0.2', 0, { syn: true })]
    )

    expect(byId(alerts, 'one-direction-')).toHaveLength(1)
    expect(byId(alerts, 'no-reply-')).toHaveLength(0)
  })

  test('without TCP-level packets neither rule can fire', () => {
    // The dashboard passes allPackets, but every other caller in the tests
    // passes BGP alone; that must stay silent rather than guess.
    const alerts = computeAlerts([packet('10.0.0.1', '10.0.0.2', 1, [open])])

    expect(byId(alerts, 'one-direction-')).toHaveLength(0)
    expect(byId(alerts, 'no-reply-')).toHaveLength(0)
  })
})

/**
 * A session that went down with nothing at the BGP layer recording it.
 *
 * The decisions being pinned here are the three that `design.md` §2.1.14 argues
 * for from the corpus, each of which has a capture that punishes getting it
 * wrong: both RST and FIN count, a connection is delimited by its SYN rather
 * than by the four-tuple, and a teardown a NOTIFICATION already explains is not
 * this rule's business.
 */
describe('teardowns nothing explained', () => {
  function tcp(
    frameIndex: number,
    src: string,
    dst: string,
    flags: Partial<{ syn: boolean; ack: boolean; rst: boolean; fin: boolean; psh: boolean }> = {}
  ): GenericPacket {
    return {
      frameIndex,
      timestamp: at(frameIndex),
      capturedLength: 60,
      originalLength: 60,
      frameBytes: new Uint8Array(),
      srcIp: src,
      dstIp: dst,
      protocol: 'TCP',
      protocolNumber: 6,
      srcPort: src === '10.0.0.2' ? 179 : 51000,
      dstPort: src === '10.0.0.2' ? 51000 : 179,
      tcpFlags: { syn: false, ack: false, rst: false, fin: false, psh: false, urg: false, ...flags },
      payloadLength: 0,
    }
  }

  const open: BgpMessage = { type: 'OPEN' } as BgpMessage

  /**
   * One connection: SYN, an OPEN from each end, then whatever ends it.
   *
   * The BGP packets share a frame index with their TCP frames, which is how the
   * rule ties a message to the connection that carried it.
   */
  function connection(
    start: number,
    ending: 'RST' | 'FIN' | 'none',
    options: { notification?: boolean } = {}
  ): { frames: GenericPacket[]; bgp: BgpPacket[] } {
    const frames = [
      tcp(start, '10.0.0.1', '10.0.0.2', { syn: true }),
      tcp(start + 1, '10.0.0.2', '10.0.0.1', { syn: true, ack: true }),
      tcp(start + 2, '10.0.0.1', '10.0.0.2', { ack: true }),
      tcp(start + 3, '10.0.0.1', '10.0.0.2', { ack: true, psh: true }),
      tcp(start + 4, '10.0.0.2', '10.0.0.1', { ack: true, psh: true }),
    ]
    const bgp = [
      packet('10.0.0.1', '10.0.0.2', start + 3, [open]),
      packet('10.0.0.2', '10.0.0.1', start + 4, [open]),
    ]

    if (options.notification) {
      frames.push(tcp(start + 5, '10.0.0.2', '10.0.0.1', { ack: true, psh: true }))
      bgp.push(notification('10.0.0.2', '10.0.0.1', start + 5))
    }
    if (ending === 'RST') frames.push(tcp(start + 6, '10.0.0.2', '10.0.0.1', { ack: true, rst: true }))
    if (ending === 'FIN') frames.push(tcp(start + 6, '10.0.0.2', '10.0.0.1', { ack: true, fin: true }))

    return { frames, bgp }
  }

  function alertsFor(...parts: { frames: GenericPacket[]; bgp: BgpPacket[] }[]) {
    return computeAlerts(
      parts.flatMap((part) => part.bgp),
      parts.flatMap((part) => part.frames)
    )
  }

  test('a reset on a session nothing else accounts for is reported', () => {
    const rows = byId(alertsFor(connection(0, 'RST')), 'silent-teardown-')

    expect(rows).toHaveLength(1)
    expect(rows[0].severity).toBe('critical')
    expect(rows[0].title).toContain('reset')
    // The row has to reach the frame it is talking about, and that frame is not
    // a BGP packet — so it travels as a frame index, with the list switched over.
    expect(rows[0].frameIndex).toBe(6)
    expect(rows[0].showAllPackets).toBe(true)
  })

  test('a FIN counts the same as a reset', () => {
    // A firewall closes an idle session politely as readily as it resets one, so
    // a rule that only looked for RST would miss half of s11-silent-teardown.
    const rows = byId(alertsFor(connection(0, 'FIN')), 'silent-teardown-')

    expect(rows).toHaveLength(1)
    expect(rows[0].title).toContain('closed')
  })

  test('the two kinds are separate rows, because they point somewhere different', () => {
    const rows = byId(alertsFor(connection(0, 'RST'), connection(10, 'FIN')), 'silent-teardown-')

    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.id).sort()).toEqual([
      'silent-teardown-FIN-10.0.0.1|10.0.0.2',
      'silent-teardown-RST-10.0.0.1|10.0.0.2',
    ])
  })

  test('a teardown a NOTIFICATION already explains stays quiet', () => {
    // s3-holdtimer-flap: three connections that each ended in RST *after* a
    // NOTIFICATION said why. This is the false positive the rule exists beside.
    const rows = byId(
      alertsFor(
        connection(0, 'RST', { notification: true }),
        connection(10, 'RST', { notification: true }),
        connection(20, 'RST', { notification: true })
      ),
      'silent-teardown-'
    )

    expect(rows).toHaveLength(0)
  })

  test('connections are delimited by SYN, not by the four-tuple', () => {
    // Every frame here shares one four-tuple, because the source port is reused
    // — as it is in both scenario captures and in any long real one. Keyed on
    // the tuple these three collapse into one "connection" holding the middle
    // NOTIFICATION, and the rule would find everything explained and say
    // nothing at all.
    const rows = byId(
      alertsFor(
        connection(0, 'RST'),
        connection(10, 'RST', { notification: true }),
        connection(20, 'RST')
      ),
      'silent-teardown-'
    )

    expect(rows).toHaveLength(1)
    expect(rows[0].count).toBe(2)
  })

  test('repeated teardowns of the same kind are one row that counts them', () => {
    // The capture that decides this is a session dying every ten minutes for
    // six hours: two rows carrying counts, not thirty-six rows.
    const rows = byId(
      alertsFor(connection(0, 'RST'), connection(10, 'RST'), connection(20, 'RST')),
      'silent-teardown-'
    )

    expect(rows).toHaveLength(1)
    expect(rows[0].count).toBe(3)
    expect(rows[0].timeSpan).toBeDefined()
    // The row links to the first occurrence, so "View →" opens the start.
    expect(rows[0].frameIndex).toBe(6)
  })

  test('a graceful close is one teardown even though both ends send a FIN', () => {
    const part = connection(0, 'FIN')
    part.frames.push(tcp(7, '10.0.0.1', '10.0.0.2', { ack: true, fin: true }))

    const rows = byId(alertsFor(part), 'silent-teardown-')

    expect(rows).toHaveLength(1)
    expect(rows[0].count).toBeUndefined()
  })

  test('a session that never established is not a teardown', () => {
    // s14-open-unanswered: our OPEN goes out, the peer never answers, and our
    // side eventually resets. "TCP connects but the peer sends no BGP" already
    // owns those packets, and a second explanation of them is a worse one.
    const frames = [
      tcp(0, '10.0.0.1', '10.0.0.2', { syn: true }),
      tcp(1, '10.0.0.2', '10.0.0.1', { syn: true, ack: true }),
      tcp(2, '10.0.0.1', '10.0.0.2', { ack: true }),
      tcp(3, '10.0.0.1', '10.0.0.2', { ack: true, psh: true }),
      tcp(4, '10.0.0.1', '10.0.0.2', { ack: true, rst: true }),
    ]
    const alerts = computeAlerts([packet('10.0.0.1', '10.0.0.2', 3, [open])], frames)

    expect(byId(alerts, 'silent-teardown-')).toHaveLength(0)
    expect(byId(alerts, 'no-reply-')).toHaveLength(1)
  })

  test('a healthy session still ends the capture without a row', () => {
    expect(byId(alertsFor(connection(0, 'none')), 'silent-teardown-')).toHaveLength(0)
  })

  test('non-monotonic frameIndex still joins BGP packets to their TCP frames', () => {
    const part = connection(0, 'RST')
    // Reverse the BGP packet order so the two-pointer join falls back to map lookup.
    const reversed = { frames: part.frames, bgp: [...part.bgp].reverse() }
    const rows = byId(alertsFor(reversed), 'silent-teardown-')
    expect(rows).toHaveLength(1)
    expect(rows[0].frameIndex).toBe(6)
  })
})

/**
 * A restart both ends had agreed to ride out, told apart from a crash loop.
 *
 * The two mean opposite things operationally — one kept forwarding while the
 * control plane came back, the other did not — and the dashboard used to call
 * both of them "Session flapping detected". What separates them is entirely in
 * the capture: the Graceful Restart capability on both OPENs, and the gap
 * between the session coming back and the End-of-RIB that says the routes are.
 */
describe('a restart rather than a flap', () => {
  function tcp(
    frameIndex: number,
    src: string,
    dst: string,
    flags: Partial<{ syn: boolean; ack: boolean; rst: boolean; fin: boolean; psh: boolean }> = {}
  ): GenericPacket {
    return {
      frameIndex,
      timestamp: at(frameIndex),
      capturedLength: 60,
      originalLength: 60,
      frameBytes: new Uint8Array(),
      srcIp: src,
      dstIp: dst,
      protocol: 'TCP',
      protocolNumber: 6,
      srcPort: src === '10.0.0.2' ? 179 : 51000,
      dstPort: src === '10.0.0.2' ? 51000 : 179,
      tcpFlags: { syn: false, ack: false, rst: false, fin: false, psh: false, urg: false, ...flags },
      payloadLength: 0,
    }
  }

  /** An OPEN carrying — or deliberately not carrying — the GR capability. */
  function openWith(
    gr: { restartTime: number; forwarding: boolean } | null
  ): BgpMessage {
    const capabilities = gr
      ? [
          {
            code: 64,
            name: 'Graceful Restart',
            length: 6,
            rawValue: new Uint8Array(),
            parsed: {
              type: 'GRACEFUL_RESTART' as const,
              restartFlags: 0,
              restartTime: gr.restartTime,
              addressFamilies: [
                {
                  afi: 1,
                  afiName: 'IPv4',
                  safi: 1,
                  safiName: 'Unicast',
                  flags: gr.forwarding ? 0x80 : 0x00,
                },
              ],
            },
          },
        ]
      : []
    return { type: 'OPEN', capabilities } as unknown as BgpMessage
  }

  /** An UPDATE with nothing in it, which is RFC 4724's End-of-RIB. */
  const endOfRib: BgpMessage = {
    type: 'UPDATE',
    withdrawnRoutes: [],
    nlri: [],
    pathAttributes: [],
  } as unknown as BgpMessage

  /**
   * One session: handshake, an OPEN from each end, optionally an End-of-RIB
   * some seconds later, and optionally a reset that ends it.
   */
  function session(
    start: number,
    options: {
      gr?: { restartTime: number; forwarding: boolean } | null
      endOfRibAfter?: number
      endsInReset?: boolean
      resetBy?: string
    } = {}
  ): { frames: GenericPacket[]; bgp: BgpPacket[] } {
    const gr = options.gr === undefined ? { restartTime: 120, forwarding: true } : options.gr
    const frames = [
      tcp(start, '10.0.0.1', '10.0.0.2', { syn: true }),
      tcp(start + 1, '10.0.0.2', '10.0.0.1', { syn: true, ack: true }),
      tcp(start + 2, '10.0.0.1', '10.0.0.2', { ack: true }),
      tcp(start + 3, '10.0.0.1', '10.0.0.2', { ack: true, psh: true }),
      tcp(start + 4, '10.0.0.2', '10.0.0.1', { ack: true, psh: true }),
    ]
    const bgp = [
      packet('10.0.0.1', '10.0.0.2', start + 3, [openWith(gr)]),
      packet('10.0.0.2', '10.0.0.1', start + 4, [openWith(gr)]),
    ]

    if (options.endOfRibAfter !== undefined) {
      const when = start + 4 + options.endOfRibAfter
      frames.push(tcp(when, '10.0.0.1', '10.0.0.2', { ack: true, psh: true }))
      bgp.push(packet('10.0.0.1', '10.0.0.2', when, [endOfRib]))
    }
    if (options.endsInReset) {
      const by = options.resetBy ?? '10.0.0.1'
      const to = by === '10.0.0.1' ? '10.0.0.2' : '10.0.0.1'
      frames.push(tcp(start + 20, by, to, { ack: true, rst: true }))
    }

    return { frames, bgp }
  }

  function alertsFor(...parts: { frames: GenericPacket[]; bgp: BgpPacket[] }[]) {
    return computeAlerts(
      parts.flatMap((part) => part.bgp),
      parts.flatMap((part) => part.frames)
    )
  }

  test('is reported as a restart, with the numbers that make it one', () => {
    const alerts = alertsFor(
      session(0, { endsInReset: true }),
      session(40, { endOfRibAfter: 4 })
    )

    const row = byId(alerts, 'graceful-restart-')[0]
    expect(row).toBeDefined()
    // The restarting end is the one that dropped the connection.
    expect(row.title).toContain('10.0.0.1 restarted gracefully')
    // Both numbers the operator came for: what it promised, and what happened.
    expect(row.detail).toContain('120s')
    expect(row.detail).toContain('4s')
    expect(row.detail).toContain('kept forwarding state')
  })

  test('replaces the flapping row rather than sitting beside it', () => {
    // The whole complaint in S8: a graceful restart and a crash loop were the
    // same sentence. The restart row carries its own count, so a router that
    // restarts repeatedly is still visible as repeated.
    const alerts = alertsFor(
      session(0, { endsInReset: true }),
      session(40, { endOfRibAfter: 4 })
    )

    expect(byId(alerts, 'flap-')).toHaveLength(0)
    expect(byId(alerts, 'graceful-restart-')).toHaveLength(1)
  })

  test('takes the teardown row with it, since the restart explains the reset', () => {
    // Otherwise the same reset carries two rows that disagree: one pointing at
    // firewalls, one saying the router came back with forwarding intact.
    const alerts = alertsFor(
      session(0, { endsInReset: true }),
      session(40, { endOfRibAfter: 4 })
    )

    expect(byId(alerts, 'silent-teardown-')).toHaveLength(0)
  })

  test('a peer that never advertised the capability is still a flap', () => {
    // Nobody agreed to hold the routes, so nothing about it was graceful.
    const alerts = alertsFor(
      session(0, { gr: null, endsInReset: true }),
      session(40, { gr: null, endOfRibAfter: 4 })
    )

    expect(byId(alerts, 'graceful-restart-')).toHaveLength(0)
    expect(byId(alerts, 'flap-')).toHaveLength(1)
    expect(byId(alerts, 'silent-teardown-')).toHaveLength(1)
  })

  test('a teardown a NOTIFICATION explained is a shutdown, not a restart', () => {
    // A speaker that sent a Cease was leaving, not restarting, and the routes
    // are gone whatever its capability said.
    const first = session(0, { endsInReset: true })
    first.frames.push(tcp(15, '10.0.0.2', '10.0.0.1', { ack: true, psh: true }))
    first.bgp.push(notification('10.0.0.2', '10.0.0.1', 15))

    expect(byId(alertsFor(first, session(40, { endOfRibAfter: 4 })), 'graceful-restart-')).toHaveLength(0)
  })

  test('convergence past the Restart Time is critical, not reassuring', () => {
    // The peer holds the routes for the advertised Restart Time and no longer.
    // Coming back after it means they were withdrawn in the meantime, which is
    // the outage a graceful restart exists to avoid.
    const alerts = alertsFor(
      session(0, { gr: { restartTime: 2, forwarding: true }, endsInReset: true }),
      session(40, { gr: { restartTime: 2, forwarding: true }, endOfRibAfter: 9 })
    )

    const row = byId(alerts, 'graceful-restart-')[0]
    expect(row.severity).toBe('critical')
    expect(row.detail).toContain('given up holding the routes')
  })

  test('a restart that did not preserve forwarding is critical too', () => {
    const alerts = alertsFor(
      session(0, { gr: { restartTime: 120, forwarding: false }, endsInReset: true }),
      session(40, { gr: { restartTime: 120, forwarding: false }, endOfRibAfter: 4 })
    )

    const row = byId(alerts, 'graceful-restart-')[0]
    expect(row.severity).toBe('critical')
    expect(row.detail).toContain('did not advertise preserved forwarding')
  })

  test('no End-of-RIB means the convergence time is declined, not guessed', () => {
    const alerts = alertsFor(session(0, { endsInReset: true }), session(40))

    const row = byId(alerts, 'graceful-restart-')[0]
    expect(row).toBeDefined()
    expect(row.detail).toContain('cannot be measured')
  })

  test('repeated restarts are one row that counts them', () => {
    const alerts = alertsFor(
      session(0, { endsInReset: true }),
      session(40, { endOfRibAfter: 4, endsInReset: true }),
      session(80, { endOfRibAfter: 4, endsInReset: true }),
      session(120, { endOfRibAfter: 4 })
    )

    const rows = byId(alerts, 'graceful-restart-')
    expect(rows).toHaveLength(1)
    expect(rows[0].count).toBe(3)
    expect(rows[0].timeSpan).toBeDefined()
  })
})

describe('noise the alert panel must not raise', () => {
  test('different paths from different peers are not an AS_PATH change', () => {
    // The iBGP peer re-advertises with an empty AS_PATH, the eBGP peer with
    // its AS: two paths, each perfectly stable.
    const alerts = computeAlerts([
      announce('10.0.13.3', 0, '10.0.12.0/24', []),
      announce('10.0.14.1', 1, '10.0.12.0/24', [65001]),
      announce('10.0.13.3', 2, '10.0.12.0/24', []),
      announce('10.0.14.1', 3, '10.0.12.0/24', [65001]),
    ])

    expect(byId(alerts, 'route-aspath-')).toHaveLength(0)
  })

  test('a change from one peer is still reported when another peer differs too', () => {
    const alerts = computeAlerts([
      announce('10.0.13.3', 0, '10.0.12.0/24', []),
      announce('10.0.14.1', 1, '10.0.12.0/24', [65001]),
      announce('10.0.14.1', 2, '10.0.12.0/24', [65003, 65001]),
    ])

    const changed = byId(alerts, 'route-aspath-')[0]
    expect(changed.detail).toBe('from 10.0.14.1 to 10.255.255.255: 65001 → 65003 65001')
    expect(changed.packetIndex).toBe(2)
  })

  test('a route server sending members different paths is not an AS_PATH change', () => {
    // Transparent route server .1: each member gets the path its policy
    // allows — three prepends for .12 — all from the server's one address.
    const alerts = computeAlerts([
      announce('192.0.2.1', 0, '203.0.113.0/24', [65013], '192.0.2.11'),
      announce('192.0.2.1', 1, '203.0.113.0/24', [65013, 65013, 65013], '192.0.2.12'),
      announce('192.0.2.1', 2, '203.0.113.0/24', [65013], '192.0.2.11'),
      announce('192.0.2.1', 3, '203.0.113.0/24', [65013, 65013, 65013], '192.0.2.12'),
    ])

    expect(byId(alerts, 'route-aspath-')).toHaveLength(0)
  })

  test("a route server changing one member's path is reported against that member", () => {
    const alerts = computeAlerts([
      announce('192.0.2.1', 0, '203.0.113.0/24', [65013], '192.0.2.11'),
      announce('192.0.2.1', 1, '203.0.113.0/24', [65013, 65013, 65013], '192.0.2.12'),
      announce('192.0.2.1', 2, '203.0.113.0/24', [65014, 65013], '192.0.2.11'),
    ])

    const changed = byId(alerts, 'route-aspath-')
    expect(changed).toHaveLength(1)
    expect(changed[0].detail).toBe('from 192.0.2.1 to 192.0.2.11: 65013 → 65014 65013')
    expect(changed[0].packetIndex).toBe(2)
  })

  test('Connection Collision Resolution is informational, below the real cause', () => {
    const alerts = computeAlerts([
      notification('10.10.0.1', '10.10.0.2', 0, 6, 1),
      notification('10.10.0.2', '10.10.0.1', 1, 6, 7),
      notification('10.10.0.2', '10.10.0.1', 2, 6, 7),
    ])

    expect(alerts[0].severity).toBe('critical')
    const collision = alerts.find((alert) => alert.packetIndex === 1)
    expect(collision?.severity).toBe('info')
    expect(collision?.detail).toContain('normal')
  })
})
