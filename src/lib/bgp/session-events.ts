/**
 * Extract session state change events from BGP packets
 * for timeline visualization
 */
import type { BgpPacket, BgpOpenMessage, BgpNotificationMessage } from './types'
import { minMax } from '../range'

export type SessionState = 'Idle' | 'Connect' | 'OpenSent' | 'OpenConfirm' | 'Established' | 'Down'

export interface SessionEvent {
  timestamp: Date
  sessionKey: string // "srcIp -> dstIp"
  srcIp: string
  dstIp: string
  eventType: 'OPEN_SENT' | 'OPEN_RECEIVED' | 'KEEPALIVE' | 'NOTIFICATION' | 'UPDATE'
  state: SessionState
  details?: {
    routerId?: string
    asNumber?: number
    errorCode?: string
    errorSubcode?: string
    hint?: string
  }
}

export interface SessionStateTrack {
  sessionKey: string
  srcIp: string
  dstIp: string
  events: SessionEvent[]
  currentState: SessionState
  establishedAt?: Date
  downAt?: Date
}

interface DirState {
  sessionKey: string
  state: SessionState
  reverse: DirState | null
}

/**
 * Extract session events from packets
 * Returns events sorted by timestamp
 */
export function extractSessionEvents(packets: BgpPacket[]): SessionEvent[] {
  const events: SessionEvent[] = []

  // Track state for each unidirectional session via nested Maps so we never
  // allocate sessionKey/reverseKey/pairKey strings per packet.
  const bySrc = new Map<string, Map<string, DirState>>()
  const getDir = (srcIp: string, dstIp: string): DirState => {
    let dstMap = bySrc.get(srcIp)
    if (!dstMap) {
      dstMap = new Map()
      bySrc.set(srcIp, dstMap)
    }
    let dir = dstMap.get(dstIp)
    if (!dir) {
      const rev = bySrc.get(dstIp)?.get(srcIp) ?? null
      dir = { sessionKey: `${srcIp} → ${dstIp}`, state: 'Idle', reverse: rev }
      if (rev) rev.reverse = dir
      dstMap.set(dstIp, dir)
    }
    return dir
  }

  let lastSrc: string | null = null
  let lastDst: string | null = null
  let lastDir: DirState | null = null

  for (const packet of packets) {
    const { srcIp, dstIp, timestamp } = packet
    let dir: DirState
    if (srcIp === lastSrc && dstIp === lastDst) {
      dir = lastDir!
    } else {
      dir = getDir(srcIp, dstIp)
      lastSrc = srcIp
      lastDst = dstIp
      lastDir = dir
    }

    for (const message of packet.messages) {
      const currentState = dir.state

      switch (message.type) {
        case 'OPEN': {
          const openMsg = message as BgpOpenMessage

          // Check if we've seen OPEN from the other side
          const reverseState = dir.reverse?.state
          const hasReverseOpen =
            reverseState === 'OpenSent' || reverseState === 'OpenConfirm' || reverseState === 'Established'

          const newState: SessionState = hasReverseOpen ? 'OpenConfirm' : 'OpenSent'
          dir.state = newState

          events.push({
            timestamp,
            sessionKey: dir.sessionKey,
            srcIp,
            dstIp,
            eventType: 'OPEN_SENT',
            state: newState,
            details: {
              routerId: openMsg.bgpIdentifier,
              asNumber: openMsg.fourByteAs ?? openMsg.myAs,
            },
          })
          break
        }

        case 'KEEPALIVE': {
          // First KEEPALIVE after OPEN means established
          if (currentState === 'OpenSent' || currentState === 'OpenConfirm') {
            dir.state = 'Established'

            events.push({
              timestamp,
              sessionKey: dir.sessionKey,
              srcIp,
              dstIp,
              eventType: 'KEEPALIVE',
              state: 'Established',
            })
          }
          // Subsequent KEEPALIVEs don't change state, so we don't log them
          break
        }

        case 'NOTIFICATION': {
          const notifMsg = message as BgpNotificationMessage
          dir.state = 'Down'

          // Also mark reverse session as down
          if (dir.reverse) {
            dir.reverse.state = 'Down'
          }

          events.push({
            timestamp,
            sessionKey: dir.sessionKey,
            srcIp,
            dstIp,
            eventType: 'NOTIFICATION',
            state: 'Down',
            details: {
              errorCode: notifMsg.errorCodeName,
              errorSubcode: notifMsg.errorSubcodeName,
              hint: notifMsg.hint,
            },
          })
          break
        }

        case 'UPDATE': {
          // UPDATE only makes sense if established, but we'll record first UPDATE
          if (currentState !== 'Established') {
            // Implicit establishment if we see UPDATE without seeing KEEPALIVE
            dir.state = 'Established'
            events.push({
              timestamp,
              sessionKey: dir.sessionKey,
              srcIp,
              dstIp,
              eventType: 'UPDATE',
              state: 'Established',
            })
          }
          break
        }
      }
    }
  }

  return events.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime())
}

/**
 * Group events by session (bidirectional pair)
 */
export function groupEventsBySession(events: SessionEvent[]): Map<string, SessionStateTrack> {
  const tracks = new Map<string, SessionStateTrack>()

  for (const event of events) {
    // Create canonical session key (sorted IPs)
    const ordered = event.srcIp <= event.dstIp
    const ipA = ordered ? event.srcIp : event.dstIp
    const ipB = ordered ? event.dstIp : event.srcIp
    const pairKey = `${ipA} ↔ ${ipB}`

    let track = tracks.get(pairKey)
    if (!track) {
      track = {
        sessionKey: pairKey,
        srcIp: ipA,
        dstIp: ipB,
        events: [],
        currentState: 'Idle',
      }
      tracks.set(pairKey, track)
    }
    track.events.push(event)

    // Always update to the latest state (events are sorted by time)
    // This correctly handles DOWN → re-OPEN → Established sequences
    track.currentState = event.state

    // Track timestamps for display
    if (event.state === 'Established') {
      track.establishedAt = event.timestamp
    } else if (event.state === 'Down') {
      track.downAt = event.timestamp
    }
  }

  return tracks
}

/**
 * Get time range from events
 */
export function getTimeRange(events: SessionEvent[]): { start: Date; end: Date } | null {
  if (events.length === 0) return null

  const range = minMax(events.map(e => e.timestamp.getTime()))
  if (!range) return null

  return {
    start: new Date(range.min),
    end: new Date(range.max),
  }
}
