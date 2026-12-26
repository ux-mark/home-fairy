/**
 * SpeakerRegistry — authoritative source for Sonos speaker (room → IP) lookups.
 *
 * The registry holds a Map<UUID, SpeakerInfo>. Any one speaker answers
 * ZoneGroupTopology with the whole household: every member's room, UUID and
 * current address, so the topology is the speaker list, and it survives DHCP
 * lease changes. Grouping (which speakers play together, and which one leads)
 * comes from the same answer (`topology()`).
 *
 * Addresses asked for the topology, together:
 *   - SONOS_SPEAKER_HOSTS — always asked (comma-separated), for networks
 *     where multicast is blocked, and for a stand-in speaker in development;
 *   - whoever answers an SSDP M-SEARCH on 239.255.255.250:1900;
 *   - the previous snapshot's addresses.
 * Only when none of them gives a topology does a speaker's own
 * `xml/device_description.xml` count, and only when no known address answers
 * at all is the host's /24 scanned on :1400.
 *
 * Refresh policy:
 *   - On startup (non-blocking, retried with backoff)
 *   - Every REFRESH_INTERVAL_MS thereafter
 *   - On demand when a lookup misses or a SOAP call to a cached IP fails
 */

import dgram from 'dgram'
import net from 'net'
import { networkInterfaces } from 'os'
import axios from 'axios'
import type { ZoneGroup, ZoneMember } from '@svrooij/sonos/lib/models'
import { deviceAt } from './sonos-devices.js'

export interface SpeakerInfo {
  uuid: string         // RINCON_xxxxxxxxxxxxx01400
  ip: string           // 192.168.x.y
  room: string         // raw roomName from device_description.xml
  model: string        // e.g. "Sonos Beam"
  lastSeen: number     // ms since epoch
}

const SSDP_HOST = '239.255.255.250'
const SSDP_PORT = 1900
const SSDP_ST = 'urn:schemas-upnp-org:device:ZonePlayer:1'
const SSDP_MX = 3  // seconds — what speakers use as their max-response delay

// SSDP M-SEARCH is UDP multicast and packet loss is common, especially across
// bridges. We send 3 search packets at 1s intervals over a 5s collection window
// so that any single dropped packet doesn't blank a speaker from the snapshot.
const DISCOVERY_TIMEOUT_MS = 5_000
const SSDP_RETRANSMIT_COUNT = 3
const SSDP_RETRANSMIT_INTERVAL_MS = 1_000

const REFRESH_INTERVAL_MS = 5 * 60 * 1000   // 5 minutes
const STARTUP_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000]
const DEVICE_DESCRIPTION_TIMEOUT_MS = 3_000
const SUBNET_SCAN_CONCURRENCY = 32
// A speaker accepts on :1400 in milliseconds; an empty address never does.
const SUBNET_KNOCK_TIMEOUT_MS = 700
// Zones and every state read ask for topology; one read serves a burst.
const TOPOLOGY_CACHE_MS = 2_000

/** SONOS_SPEAKER_HOSTS, read on each discovery so a test can set it. */
function staticHosts(): string[] {
  return (process.env.SONOS_SPEAKER_HOSTS ?? '')
    .split(',')
    .map(h => h.trim())
    .filter(Boolean)
}

/** A speaker the topology names, as a registry entry. */
function infoFromMember(m: ZoneMember): SpeakerInfo {
  return { uuid: m.uuid, ip: m.host, room: m.name, model: 'Sonos', lastSeen: Date.now() }
}

/** The household's groups, as any one of these speakers reports them. */
async function readTopology(hosts: string[]): Promise<ZoneGroup[] | null> {
  for (const host of hosts) {
    try {
      return await deviceAt(host).ZoneGroupTopologyService.GetParsedZoneGroupState()
    } catch { /* try the next speaker */ }
  }
  return null
}

/** The room a speaker plays in, and the speaker leading its group. */
export interface ResolvedRoom {
  /** The visible member for this room: its own volume and mute live here. */
  player: SpeakerInfo
  /** The group's coordinator: transport, queue and group volume live here. */
  coordinator: SpeakerInfo
}

export function normalizeRoomName(name: string): string {
  // Sonos room names can contain typographic apostrophes (Butler's vs Butler\u2019s)
  // and varying whitespace. Normalize for lookup parity.
  return name
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u02bc\u2032]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function parseDeviceDescription(xml: string): { uuid: string; room: string; model: string } | null {
  const uuidMatch = xml.match(/<UDN>uuid:(RINCON_[A-Fa-f0-9]+)<\/UDN>/)
  const roomMatch = xml.match(/<roomName>([^<]+)<\/roomName>/)
  const modelMatch = xml.match(/<modelDescription>([^<]+)<\/modelDescription>/)
  if (!uuidMatch || !roomMatch) return null
  return {
    uuid: uuidMatch[1],
    room: roomMatch[1],
    model: modelMatch?.[1] ?? 'Sonos',
  }
}

async function fetchSpeakerInfo(ip: string): Promise<SpeakerInfo | null> {
  try {
    const { data } = await axios.get<string>(
      `http://${ip}:1400/xml/device_description.xml`,
      { timeout: DEVICE_DESCRIPTION_TIMEOUT_MS, responseType: 'text' },
    )
    const parsed = parseDeviceDescription(typeof data === 'string' ? data : String(data))
    if (!parsed) return null
    return { ...parsed, ip, lastSeen: Date.now() }
  } catch {
    return null
  }
}

/**
 * Send an SSDP M-SEARCH multicast and collect responder LOCATION headers.
 * Resolves with the set of unique LOCATION URLs after DISCOVERY_TIMEOUT_MS.
 */
function ssdpDiscover(): Promise<Set<string>> {
  return new Promise((resolve) => {
    const locations = new Set<string>()
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })

    const finish = (): void => {
      try { socket.close() } catch { /* already closed */ }
      resolve(locations)
    }

    socket.on('message', (msg) => {
      const text = msg.toString('utf8')
      // Only consider responses for the ZonePlayer ST so we don't pick up other UPnP devices
      if (!/ST:\s*urn:schemas-upnp-org:device:ZonePlayer:1/i.test(text)) return
      const locMatch = text.match(/LOCATION:\s*([^\r\n]+)/i)
      if (locMatch) locations.add(locMatch[1].trim())
    })

    socket.on('error', () => finish())

    socket.bind(0, () => {
      try {
        socket.setBroadcast(true)
        socket.setMulticastTTL(2)
      } catch { /* may fail in some sandboxes; carry on */ }

      const msg = Buffer.from(
        'M-SEARCH * HTTP/1.1\r\n' +
        `HOST: ${SSDP_HOST}:${SSDP_PORT}\r\n` +
        'MAN: "ssdp:discover"\r\n' +
        `MX: ${SSDP_MX}\r\n` +
        `ST: ${SSDP_ST}\r\n\r\n`,
      )

      // Send the M-SEARCH multiple times to compensate for UDP packet loss.
      // Sonos speakers will reply to each request, but the dedupe by LOCATION
      // header keeps the result set clean.
      let sent = 0
      const sendOne = (): void => {
        if (sent >= SSDP_RETRANSMIT_COUNT) return
        sent++
        socket.send(msg, 0, msg.length, SSDP_PORT, SSDP_HOST, () => { /* ignore individual errors */ })
        if (sent < SSDP_RETRANSMIT_COUNT) {
          setTimeout(sendOne, SSDP_RETRANSMIT_INTERVAL_MS)
        }
      }
      sendOne()

      setTimeout(finish, DISCOVERY_TIMEOUT_MS)
    })
  })
}

/**
 * Returns the host's primary IPv4 /24 candidates (e.g. 192.168.8.1..254),
 * excluding the host's own address. Picks the first non-internal IPv4 interface.
 */
function getSubnetCandidates(): string[] {
  const ifaces = networkInterfaces()
  for (const [, addrs] of Object.entries(ifaces)) {
    if (!addrs) continue
    for (const a of addrs) {
      if (a.family !== 'IPv4' || a.internal) continue
      const parts = a.address.split('.')
      if (parts.length !== 4) continue
      const prefix = parts.slice(0, 3).join('.')
      const own = Number(parts[3])
      const candidates: string[] = []
      for (let i = 1; i <= 254; i++) {
        if (i !== own) candidates.push(`${prefix}.${i}`)
      }
      return candidates
    }
  }
  return []
}

/** Whether anything accepts a TCP connection at ip:port within the time. */
export function portAnswers(ip: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host: ip, port })
    const done = (answered: boolean) => {
      socket.destroy()
      resolve(answered)
    }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

/**
 * Probe each candidate IP for a Sonos device_description.xml in parallel,
 * bounded by SUBNET_SCAN_CONCURRENCY. Used as the SSDP fallback path.
 */
async function subnetScan(): Promise<SpeakerInfo[]> {
  const candidates = getSubnetCandidates()
  if (candidates.length === 0) return []

  const found: SpeakerInfo[] = []
  let cursor = 0
  const workers = Array.from({ length: SUBNET_SCAN_CONCURRENCY }, async () => {
    while (cursor < candidates.length) {
      const ip = candidates[cursor++]
      // Most addresses hold nothing: a quick knock on :1400 first, so the
      // sweep takes seconds, not the device description's timeout each.
      if (!(await portAnswers(ip, 1400, SUBNET_KNOCK_TIMEOUT_MS))) continue
      const info = await fetchSpeakerInfo(ip)
      if (info) found.push(info)
    }
  })
  await Promise.all(workers)
  return found
}

/**
 * Every speaker the topology names. Satellites and the second of a stereo
 * pair share their room's name, so they go in first and the visible
 * member, the one that plays the room, is what the room name finds. A
 * model read from a device description is kept.
 */
export function speakersFromTopology(groups: ZoneGroup[], described: SpeakerInfo[] = []): SpeakerInfo[] {
  const models = new Map(described.map(s => [s.uuid, s.model]))
  const members = new Map<string, ZoneMember>()
  for (const g of groups) {
    for (const m of [g.coordinator, ...g.members]) members.set(m.uuid, m)
  }
  return [...members.values()]
    .sort((a, b) => Number(!a.Invisible) - Number(!b.Invisible))
    .map(m => ({ ...infoFromMember(m), model: models.get(m.uuid) ?? 'Sonos' }))
}

/** How discovery reaches the network; tests put stand-ins here. */
export const discovery = {
  ssdp: ssdpDiscover,
  describe: fetchSpeakerInfo,
  topology: readTopology,
  subnet: subnetScan,
}

export class SpeakerRegistry {
  private byUuid = new Map<string, SpeakerInfo>()
  private byRoom = new Map<string, string>()  // normalized room name → uuid
  private refreshTimer: NodeJS.Timeout | null = null
  private inFlightRefresh: Promise<void> | null = null
  private lastSuccessfulRefresh = 0
  private startupRetryIndex = 0
  private startupRetryTimer: NodeJS.Timeout | null = null
  private topologyCache: { at: number; groups: ZoneGroup[] } | null = null
  private discoveryFailing = false
  private lastDiscovery = { candidates: 0, ssdpAnswered: 0, topology: false }

  /** All known speakers, sorted by room name. Useful for diagnostics. */
  list(): SpeakerInfo[] {
    return Array.from(this.byUuid.values()).sort((a, b) => a.room.localeCompare(b.room))
  }

  getByUuid(uuid: string): SpeakerInfo | null {
    return this.byUuid.get(uuid) ?? null
  }

  getByRoom(roomName: string): SpeakerInfo | null {
    const uuid = this.byRoom.get(normalizeRoomName(roomName))
    return uuid ? (this.byUuid.get(uuid) ?? null) : null
  }

  /**
   * Returns *any* known speaker IP. Used by code paths that need a Sonos
   * endpoint but don't care which one (e.g. the album art proxy, since any
   * speaker can serve any other speaker's /getaa via Rincon routing).
   */
  anyIp(): string | null {
    const first = this.list()[0]
    return first?.ip ?? null
  }

  /** Schedule a one-shot refresh, deduping concurrent callers. */
  refresh(): Promise<void> {
    if (this.inFlightRefresh) return this.inFlightRefresh
    this.inFlightRefresh = this.runRefresh().finally(() => {
      this.inFlightRefresh = null
    })
    return this.inFlightRefresh
  }

  /**
   * The household's groups, read from any known speaker (cached for
   * TOPOLOGY_CACHE_MS). Runs a discovery first when no speaker is known.
   * Throws when no speaker answers.
   */
  async topology(): Promise<ZoneGroup[]> {
    if (this.topologyCache && Date.now() - this.topologyCache.at < TOPOLOGY_CACHE_MS) {
      return this.topologyCache.groups
    }
    if (this.byUuid.size === 0) await this.refresh()
    const groups = await readTopology(this.list().map(s => s.ip))
    if (!groups) {
      this.topologyCache = null
      throw new Error('No Sonos speaker answered on the network')
    }
    this.topologyCache = { at: Date.now(), groups }
    return groups
  }

  /** Forget the cached topology, e.g. after joining or leaving a group. */
  forgetTopology(): void {
    this.topologyCache = null
  }

  /**
   * A room's own speaker and its group's coordinator, from the topology.
   * Matches the visible member by room name (satellites and the second of a
   * stereo pair share it but are invisible). Null when no group has the room
   * or no speaker answers.
   */
  async resolveRoom(roomName: string): Promise<ResolvedRoom | null> {
    const target = normalizeRoomName(roomName)
    let groups: ZoneGroup[]
    try {
      groups = await this.topology()
    } catch {
      return null
    }
    for (const group of groups) {
      const visible = group.members.filter(m => !m.Invisible)
      const member = visible.find(m => normalizeRoomName(m.name) === target)
        ?? (normalizeRoomName(group.coordinator.name) === target ? group.coordinator : undefined)
      if (!member) continue
      return {
        player: this.getByUuid(member.uuid) ?? infoFromMember(member),
        coordinator: this.getByUuid(group.coordinator.uuid) ?? infoFromMember(group.coordinator),
      }
    }
    return null
  }

  /**
   * Look up the **group coordinator** for a room name. This is the speaker
   * that owns the queue and accepts SOAP queue operations — surround/stereo
   * satellites share the same roomName but cannot accept queue ops directly.
   *
   * Resolution order:
   *   1. The topology's coordinator for the group holding that room.
   *   2. The local byRoom map, when no speaker answers topology (this loses
   *      the coordinator-vs-satellite distinction but at least returns
   *      *something* when only one speaker exists for the room).
   *   3. If still missing, a fresh discovery, then both again.
   */
  async resolveByRoom(roomName: string): Promise<SpeakerInfo | null> {
    const viaTopology = await this.resolveRoom(roomName)
    if (viaTopology) return viaTopology.coordinator

    const local = this.getByRoom(roomName)
    if (local) return local

    await this.refresh()
    return (await this.resolveRoom(roomName))?.coordinator ?? this.getByRoom(roomName)
  }

  /**
   * Mark a UUID as stale (e.g. after a SOAP call against its cached IP failed
   * with a connection error) and trigger an immediate refresh. Returns the
   * fresh entry if discovery found it.
   */
  async invalidate(uuid: string): Promise<SpeakerInfo | null> {
    this.byUuid.delete(uuid)
    // Don't drop byRoom entries — they'll be rebuilt by refresh and there's
    // no harm leaving a dangling key behind for one tick.
    await this.refresh()
    return this.getByUuid(uuid)
  }

  /** Initial discovery on startup, with backoff retries until at least one speaker is found. */
  init(): void {
    void this.refresh().then(() => this.scheduleNextStartupRetryIfEmpty())
    this.refreshTimer = setInterval(() => { void this.refresh() }, REFRESH_INTERVAL_MS)
    if (this.refreshTimer.unref) this.refreshTimer.unref()
  }

  shutdown(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer)
    if (this.startupRetryTimer) clearTimeout(this.startupRetryTimer)
    this.refreshTimer = null
    this.startupRetryTimer = null
  }

  private scheduleNextStartupRetryIfEmpty(): void {
    if (this.byUuid.size > 0) return
    if (this.startupRetryIndex >= STARTUP_RETRY_DELAYS_MS.length) return
    const delay = STARTUP_RETRY_DELAYS_MS[this.startupRetryIndex++]
    this.startupRetryTimer = setTimeout(() => {
      void this.refresh().then(() => this.scheduleNextStartupRetryIfEmpty())
    }, delay)
    if (this.startupRetryTimer.unref) this.startupRetryTimer.unref()
  }

  private async runRefresh(): Promise<void> {
    const discovered = await this.discover()
    if (discovered.length === 0) {
      // Don't wipe a previously good map on a transient discovery failure,
      // and say so once, not every five minutes.
      if (!this.discoveryFailing) {
        const d = this.lastDiscovery
        console.warn(
          `[SpeakerRegistry] no speakers found (asked ${d.candidates} address(es), ${d.ssdpAnswered} answered SSDP, ` +
          `topology ${d.topology ? 'read' : 'unread'}); keeping the previous ${this.byUuid.size}`,
        )
      }
      this.discoveryFailing = true
      return
    }
    if (this.discoveryFailing) console.log(`[SpeakerRegistry] found ${discovered.length} speaker(s) again`)
    this.discoveryFailing = false

    const nextByUuid = new Map<string, SpeakerInfo>()
    const nextByRoom = new Map<string, string>()
    for (const info of discovered) {
      nextByUuid.set(info.uuid, info)
      nextByRoom.set(normalizeRoomName(info.room), info.uuid)
    }

    // Log IP changes. Every call looks the address up afresh, so nothing else
    // needs to happen.
    for (const [uuid, next] of nextByUuid) {
      const prev = this.byUuid.get(uuid)
      if (prev && prev.ip !== next.ip) {
        console.log(`[SpeakerRegistry] ${next.room} IP changed: ${prev.ip} → ${next.ip}`)
      }
    }

    this.byUuid = nextByUuid
    this.byRoom = nextByRoom
    this.topologyCache = null
    this.lastSuccessfulRefresh = Date.now()

    if (process.env.DEBUG_SPEAKER_REGISTRY) {
      console.log('[SpeakerRegistry] snapshot:', this.list().map(s => `${s.room}=${s.ip}`).join(', '))
    }
  }

  private async discover(): Promise<SpeakerInfo[]> {
    // Addresses worth asking, in order: the ones the owner named
    // (SONOS_SPEAKER_HOSTS), whoever answers SSDP, and the last snapshot's.
    const candidates = new Set<string>(staticHosts())
    let ssdpAnswered = 0
    try {
      for (const loc of await discovery.ssdp()) {
        const m = loc.match(/^https?:\/\/([\d.]+):/i)
        if (m) { candidates.add(m[1]); ssdpAnswered++ }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn('[SpeakerRegistry] SSDP discovery failed:', msg)
    }
    for (const s of this.list()) candidates.add(s.ip)

    // Any speaker that answers knows the whole household, with each room,
    // UUID and address, so its topology is the list. A speaker's own
    // device description is only needed when no topology answers.
    let groups = candidates.size > 0 ? await discovery.topology([...candidates]) : null
    let described: SpeakerInfo[] = []
    if (!groups) {
      described = (await Promise.all([...candidates].map(discovery.describe))).filter((x): x is SpeakerInfo => x !== null)
      if (described.length === 0) {
        console.log('[SpeakerRegistry] no known speaker answered; scanning the subnet')
        try {
          described = await discovery.subnet()
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          console.warn('[SpeakerRegistry] subnet scan failed:', msg)
        }
      }
      if (described.length > 0) groups = await discovery.topology(described.map(s => s.ip))
    }

    this.lastDiscovery = { candidates: candidates.size, ssdpAnswered, topology: !!groups }
    if (!groups) return described
    return speakersFromTopology(groups, described)
  }

  /** For diagnostics endpoints. */
  status(): { count: number; lastRefresh: number; speakers: SpeakerInfo[] } {
    return {
      count: this.byUuid.size,
      lastRefresh: this.lastSuccessfulRefresh,
      speakers: this.list(),
    }
  }
}

export const speakerRegistry = new SpeakerRegistry()

/**
 * Wrap a SOAP/UPnP call so that, if the cached IP no longer responds (the
 * speaker's DHCP lease changed), we re-discover and retry once with the
 * fresh IP. Pass the UUID so we know which entry to invalidate.
 */
export async function withSpeakerRecovery<T>(
  uuid: string,
  fn: (info: SpeakerInfo) => Promise<T>,
): Promise<T> {
  let info = speakerRegistry.getByUuid(uuid)
  if (!info) {
    const recovered = await speakerRegistry.invalidate(uuid)
    if (!recovered) throw new Error(`Speaker ${uuid} not discoverable on the network`)
    info = recovered
  }
  try {
    return await fn(info)
  } catch (err) {
    if (!isNetworkUnreachable(err)) throw err
    const recovered = await speakerRegistry.invalidate(uuid)
    if (!recovered) throw err
    return await fn(recovered)
  }
}

/**
 * Higher-level convenience: resolve a room name to a speaker, then run `fn`
 * with built-in DHCP-rotation recovery. Throws SpeakerNotFoundError if the
 * room name is not (and cannot be) discovered on the network — request
 * handlers should map that to a 404.
 */
export async function withSpeakerByRoom<T>(
  roomName: string,
  fn: (info: SpeakerInfo) => Promise<T>,
): Promise<T> {
  const info = await speakerRegistry.resolveByRoom(roomName)
  if (!info) throw new SpeakerNotFoundError(roomName)
  return withSpeakerRecovery(info.uuid, fn)
}

export class SpeakerNotFoundError extends Error {
  readonly roomName: string
  constructor(roomName: string) {
    super(`Speaker not found: ${roomName}`)
    this.name = 'SpeakerNotFoundError'
    this.roomName = roomName
  }
}

function isNetworkUnreachable(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: string }).code
  if (code && ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNABORTED', 'ECONNRESET'].includes(code)) {
    return true
  }
  // Axios timeout / network errors
  const message = (err as { message?: string }).message ?? ''
  return /timeout|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|socket hang up/i.test(message)
}
