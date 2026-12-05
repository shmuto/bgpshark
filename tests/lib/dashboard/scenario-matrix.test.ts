/**
 * Which alert rules each troubleshooting capture must raise, and so — by
 * omission — which it must stay quiet about. The captures are the 14 fault
 * reproductions in `testlab/scenarios.ts`; each row is exact, so a rule that
 * starts firing where it should not (a false positive) fails here just as a
 * rule that stops firing does.
 *
 * The quiet half is the point. Several rules exist only because a neighbouring
 * rule over-reported: Graceful Restart must silence Session flapping and
 * Silent teardown (s8), a NOTIFICATION explains a teardown (s3), a refused SYN
 * is a transport finding and not "Accepted, no BGP" (s1 vs s14), and paths
 * from different upstreams are not an AS_PATH change (s4).
 *
 * Adding a rule means adding it to `AlertRule`; `EVERY_RULE` is keyed by that
 * union, so the compiler asks for it here, and the last test asks for a
 * capture that raises it.
 */
import { describe, expect, test } from 'bun:test'
import { computeAlerts, computeTransportAlerts } from '../../../src/components/dashboard/alerts'
import type { AlertRule } from '../../../src/components/dashboard/types'
import { parseBgpFromPackets } from '../../../src/lib/bgp/parser'
import { parsePcap } from '../../../src/lib/pcap'
import { SCENARIOS } from '../../../testlab/scenarios'

const EVERY_RULE: Record<AlertRule, true> = {
  'one-direction': true,
  'no-reply': true,
  'silent-teardown': true,
  'graceful-restart': true,
  notification: true,
  'session-flap': true,
  'withdraw-burst': true,
  'route-flap': true,
  'route-aspath': true,
  'route-macmove': true,
  transport: true,
}

const EXPECTED: Record<string, AlertRule[]> = {
  's1-tcp-refused': ['transport'],
  's2-capability-mismatch': [],
  's3-holdtimer-flap': ['notification', 'session-flap'],
  's4-bestpath': [],
  's5-route-leak': [],
  's6-malformed-update': ['notification'],
  's7-segmented': [],
  's8-graceful-restart': ['graceful-restart'],
  's9-route-refresh': [],
  's10-churn': ['route-aspath', 'route-flap', 'withdraw-burst'],
  's11-silent-teardown': ['session-flap', 'silent-teardown'],
  's12-one-direction': ['one-direction'],
  's13-evpn-mac-move': ['route-flap', 'route-macmove'],
  's14-open-unanswered': ['no-reply'],
}

/** The rules the workspace would show for a capture, as `WorkspaceContext` picks them. */
async function rulesRaisedBy(id: string): Promise<AlertRule[]> {
  const scenario = SCENARIOS.find((entry) => entry.id === id)!
  const { bytes } = await scenario.build()
  const pcap = parsePcap(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)
  const packets = parseBgpFromPackets(pcap.packets).packets
  const alerts =
    packets.length > 0 ? computeAlerts(packets, pcap.allPackets, 'en') : computeTransportAlerts(pcap.allPackets, 'en')
  return [...new Set(alerts.map((alert) => alert.rule))].sort()
}

describe('alert rules over the troubleshooting captures', () => {
  test('every capture has a row, and every row a capture', () => {
    expect(Object.keys(EXPECTED).sort()).toEqual(SCENARIOS.map((s) => s.id).sort())
  })

  for (const [id, rules] of Object.entries(EXPECTED)) {
    test(`${id} raises exactly ${rules.length ? rules.join(', ') : 'nothing'}`, async () => {
      expect(await rulesRaisedBy(id)).toEqual([...rules].sort())
    })
  }

  test('every rule is raised by at least one capture', () => {
    const raised = new Set(Object.values(EXPECTED).flat())
    const missing = (Object.keys(EVERY_RULE) as AlertRule[]).filter((rule) => !raised.has(rule))
    expect(missing, 'add a scenario to testlab/scenarios.ts that raises each of these').toEqual([])
  })
})
