/**
 * The one place that makes `@svrooij/sonos` devices.
 *
 * home-fairy talks to each speaker over its own UPnP/SOAP interface (port
 * 1400) through `@svrooij/sonos`, inside this server. No event subscriptions:
 * every read is a direct request, as the screens and the zone poll already
 * expect, so there is no subscription to go stale.
 *
 * The library is CommonJS without named ESM exports, so it is default-imported.
 * Tests swap the factory for stubs with `setSonosDeviceFactory`.
 */

import sonos from '@svrooij/sonos'
import type { SonosDevice } from '@svrooij/sonos'

export const SONOS_PORT = 1400

/** The services home-fairy uses. A stub only has to provide what a test calls. */
export type SpeakerDevice = Pick<
  SonosDevice,
  | 'AVTransportService'
  | 'RenderingControlService'
  | 'GroupRenderingControlService'
  | 'ContentDirectoryService'
  | 'ZoneGroupTopologyService'
  | 'MusicServicesService'
>

type Factory = (host: string) => SpeakerDevice

const defaultFactory: Factory = (host) => new sonos.SonosDevice(host, SONOS_PORT)

let factory: Factory = defaultFactory
const devices = new Map<string, SpeakerDevice>()

/** The device for a speaker's address. Reused per address. */
export function deviceAt(host: string): SpeakerDevice {
  let device = devices.get(host)
  if (!device) {
    device = factory(host)
    devices.set(host, device)
  }
  return device
}

/** Tests only: replace how devices are made (null restores the real one). */
export function setSonosDeviceFactory(next: Factory | null): void {
  factory = next ?? defaultFactory
  devices.clear()
}
