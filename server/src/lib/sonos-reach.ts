import type { SonosZone } from './sonos-client.js'
import { normalizeRoomName } from './speaker-registry.js'

/**
 * The speakers Home Fairy is set up for (sonos_speakers) that no zone the
 * server can reach names: switched off, asleep, or on another network.
 * Names come back as they are set up, in the order given.
 */
export function unreachableSpeakers(configured: string[], zones: SonosZone[]): string[] {
  const answering = new Set<string>()
  for (const zone of zones) {
    answering.add(normalizeRoomName(zone.coordinator.roomName))
    for (const member of zone.members) answering.add(normalizeRoomName(member.roomName))
  }
  return configured.filter(name => !answering.has(normalizeRoomName(name)))
}
