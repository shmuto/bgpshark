import type { BgpPacket } from '../../lib/bgp/types'
import type { GenericPacket } from '../../lib/pcap'

/**
 * A row in the packet list: either a packet the BGP parser understood, or a
 * plain IP packet shown in "All Packets" mode.
 *
 * Held as the packet itself rather than a wrapper object so BGP-only mode can
 * pass `filteredPackets` straight through without allocating one wrapper per
 * packet on a million-packet capture.
 */
export type DisplayPacket = BgpPacket | GenericPacket

export function isBgpDisplayPacket(dp: DisplayPacket): dp is BgpPacket {
  return 'messages' in dp
}
