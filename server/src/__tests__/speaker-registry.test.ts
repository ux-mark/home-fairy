/**
 * Speaker discovery: the household's topology is the speaker list, so a
 * speaker that answers SSDP but whose device description is slow or lacks
 * a room name is not lost; and a failing discovery is said once, not every
 * five minutes.
 */
import { describe, test, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import type { ZoneGroup, ZoneMember } from '@svrooij/sonos/lib/models'

const { SpeakerRegistry, discovery, speakersFromTopology } = await import('../lib/speaker-registry.js')
type SpeakerInfo = import('../lib/speaker-registry.js').SpeakerInfo

function member(name: string, host: string, uuid: string, Invisible = false): ZoneMember {
  return { name, host, uuid, port: 1400, Invisible } as ZoneMember
}
const kitchen = member('Kitchen', '192.168.10.145', 'RINCON_K')
const loo = member('Loo', '192.168.10.150', 'RINCON_O')
const livingSub = member('Living Room', '192.168.10.161', 'RINCON_LS', true)
const living = member('Living Room', '192.168.10.160', 'RINCON_L')
const HOUSEHOLD: ZoneGroup[] = [
  { groupId: 'G1', name: 'Kitchen', coordinator: kitchen, members: [kitchen] },
  { groupId: 'G2', name: 'Living Room + 1', coordinator: living, members: [livingSub, living, loo] },
]

const original = { ...discovery }
let warnings: string[]

beforeEach(() => {
  warnings = []
  mock.method(console, 'warn', (line: string) => { warnings.push(line) })
  mock.method(console, 'log', () => {})
  discovery.ssdp = async () => new Set(['http://192.168.10.145:1400/xml/device_description.xml'])
  discovery.describe = async () => null // slow, or no <roomName>
  discovery.subnet = async () => []
  discovery.topology = async (hosts: string[]) => (hosts.includes('192.168.10.145') ? HOUSEHOLD : null)
})

afterEach(() => {
  Object.assign(discovery, original)
  mock.restoreAll()
})

describe('discovery', () => {
  test('a speaker that answers SSDP brings in the whole household from its topology', async () => {
    const registry = new SpeakerRegistry()
    await registry.refresh()
    assert.deepEqual(new Set(registry.list().map(s => `${s.room}=${s.ip}`)), new Set([
      'Kitchen=192.168.10.145', 'Living Room=192.168.10.160', 'Living Room=192.168.10.161', 'Loo=192.168.10.150',
    ]))
    assert.equal(registry.list().length, 4)
    assert.equal(registry.getByRoom('kitchen')?.uuid, 'RINCON_K')
  })

  test('a room name finds the speaker that plays the room, not its satellite', async () => {
    const registry = new SpeakerRegistry()
    await registry.refresh()
    assert.equal(registry.getByRoom('Living Room')?.uuid, 'RINCON_L')
  })

  test('when no topology answers, device descriptions still count', async () => {
    discovery.topology = async () => null
    discovery.describe = async (ip: string) => ({ uuid: 'RINCON_K', ip, room: 'Kitchen', model: 'Era 100', lastSeen: 1 })
    const registry = new SpeakerRegistry()
    await registry.refresh()
    assert.deepEqual(registry.list().map(s => [s.room, s.model]), [['Kitchen', 'Era 100']])
  })

  test('the subnet is scanned only when no known address answers', async () => {
    discovery.ssdp = async () => new Set()
    discovery.topology = async (hosts: string[]) => (hosts.includes('192.168.10.145') ? HOUSEHOLD : null)
    const scanned: SpeakerInfo[] = [{ uuid: 'RINCON_K', ip: '192.168.10.145', room: 'Kitchen', model: 'Sonos', lastSeen: 1 }]
    const subnet = mock.fn(async () => scanned)
    discovery.subnet = subnet
    const registry = new SpeakerRegistry()
    await registry.refresh()
    assert.equal(subnet.mock.callCount(), 1)
    assert.equal(registry.list().length, 4)
  })

  test('a failing discovery keeps the last speakers and says so once', async () => {
    const registry = new SpeakerRegistry()
    await registry.refresh()
    discovery.ssdp = async () => new Set()
    discovery.topology = async () => null
    await registry.refresh()
    await registry.refresh()
    await registry.refresh()
    assert.equal(registry.list().length, 4)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /no speakers found/)
  })
})

describe('speakersFromTopology', () => {
  test('lists each speaker once', () => {
    assert.equal(speakersFromTopology(HOUSEHOLD).length, 4)
  })
})
