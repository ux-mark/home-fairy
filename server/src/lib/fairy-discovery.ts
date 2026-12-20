/**
 * Finding Fairy Strips on the home network, so the owner never needs to know
 * an address, and following a strip when its address changes.
 *
 * Like the Sonos speaker search (speaker-registry.ts), with no change to the
 * boards:
 *   0. FAIRY_STRIP_HOSTS — addresses always tried first (comma-separated,
 *      host or host:port), for a network the scan can't see and for a stand-in
 *      strip in development.
 *   1. A scan of each of the Pi's own private IPv4 /24 networks on port 80: a
 *      micro-devices strip answers GET /set (nothing asked, nothing changed)
 *      with its JSON reply, which no other device on the network does.
 *
 * What is found is named by reverse DNS where the router gives one (e.g.
 * work-strip.fairy, which then stays the strip's address however its IP
 * changes), and known by its MAC address from the Pi's neighbour table
 * (/proc/net/arp), which the scan's own request fills in.
 *
 * The older DotStar board code can't be told apart from any other web device,
 * so those strips are still added by address.
 */
import { networkInterfaces } from 'os'
import { promises as dns } from 'dns'
import { promises as fs } from 'fs'
import { fairyStripClient } from './fairy-strip-client.js'
import { normaliseAddress } from './fairy-devices.js'

export interface FoundStrip {
  /** What Home Fairy should use to reach it: its DNS name where it has one, else its IP (with :port when not 80). */
  address: string
  ip: string
  hostname: string | null
  mac: string | null
}

const SCAN_CONCURRENCY = 48
/** A strip answers in well under a second; anything slower is not there. */
const PROBE_TIMEOUT_MS = 1200

export interface DiscoveryDeps {
  /** Addresses to try first; FAIRY_STRIP_HOSTS by default. */
  staticHosts?: () => string[]
  /** Addresses to scan; the Pi's own /24 networks by default. */
  scanHosts?: () => string[]
  readArp?: () => Promise<Map<string, string>>
  reverse?: (ip: string) => Promise<string | null>
  lookup?: (host: string) => Promise<string | null>
  isStrip?: (address: string) => Promise<boolean>
}

let defaults: DiscoveryDeps = {}

/** Tests stand in for the network here; every search and MAC lookup then uses these. */
export function useDiscoveryDeps(deps: DiscoveryDeps = {}): void {
  defaults = deps
}

function staticHosts(): string[] {
  return (process.env.FAIRY_STRIP_HOSTS ?? '')
    .split(',')
    .map(h => normaliseAddress(h))
    .filter((h): h is string => !!h)
}

function isPrivate(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/** Every other address on each of the Pi's own private /24 networks. */
export function subnetHosts(ifaces = networkInterfaces()): string[] {
  const own = new Set<string>()
  const prefixes = new Set<string>()
  for (const addrs of Object.values(ifaces)) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal || !isPrivate(a.address)) continue
      own.add(a.address)
      prefixes.add(a.address.split('.').slice(0, 3).join('.'))
    }
  }
  const hosts: string[] = []
  for (const prefix of prefixes) {
    for (let i = 1; i <= 254; i++) {
      const ip = `${prefix}.${i}`
      if (!own.has(ip)) hosts.push(ip)
    }
  }
  return hosts
}

/** IP → MAC from the kernel's neighbour table. Incomplete entries (all zeros) are left out. */
export async function readArp(path = '/proc/net/arp'): Promise<Map<string, string>> {
  const table = new Map<string, string>()
  let text: string
  try {
    text = await fs.readFile(path, 'utf8')
  } catch {
    return table // not Linux, or not allowed: strips are then followed by name only
  }
  for (const line of text.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 4) continue
    const [ip, , , mac] = cols
    if (/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac) && mac !== '00:00:00:00:00:00') table.set(ip, mac.toLowerCase())
  }
  return table
}

async function reverse(ip: string): Promise<string | null> {
  try {
    const names = await dns.reverse(ip)
    const name = names.map(n => normaliseAddress(n.replace(/\.$/, ''))).find(n => n && !/^[\d.]+$/.test(n))
    return name ?? null
  } catch {
    return null
  }
}

async function lookup(host: string): Promise<string | null> {
  if (/^[\d.]+$/.test(host)) return host
  try {
    return (await dns.lookup(host, { family: 4 })).address
  } catch {
    return null
  }
}

async function isStrip(address: string): Promise<boolean> {
  try {
    await fairyStripClient.ping(address, PROBE_TIMEOUT_MS)
    return true
  } catch {
    return false
  }
}

function splitPort(address: string): { host: string; port: string | null } {
  const [host, port] = address.split(':')
  return { host, port: port && port !== '80' ? port : null }
}

/** Run `fn` over `items`, at most `limit` at a time. */
async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++])
  }))
}

/** Every Fairy Strip that answers, named and identified as far as the network allows. */
export async function scanForStrips(given?: DiscoveryDeps): Promise<FoundStrip[]> {
  const deps = given ?? defaults
  const tryFirst = (deps.staticHosts ?? staticHosts)()
  const scan = (deps.scanHosts ?? subnetHosts)().filter(h => !tryFirst.includes(h))
  const probe = deps.isStrip ?? isStrip

  const answered: string[] = []
  await eachLimited([...tryFirst, ...scan], SCAN_CONCURRENCY, async address => {
    if (await probe(address)) answered.push(address)
  })

  const arp = await (deps.readArp ?? (() => readArp()))()
  const found: FoundStrip[] = []
  const seenIps = new Set<string>()
  for (const answeredAt of answered) {
    const { host, port } = splitPort(answeredAt)
    const ip = await (deps.lookup ?? lookup)(host)
    if (!ip || seenIps.has(`${ip}:${port ?? ''}`)) continue
    seenIps.add(`${ip}:${port ?? ''}`)
    const hostname = /^[\d.]+$/.test(host) ? await (deps.reverse ?? reverse)(ip) : host
    const name = hostname ?? ip
    found.push({ address: port ? `${name}:${port}` : name, ip, hostname, mac: arp.get(ip) ?? null })
  }
  return found.sort((a, b) => a.address.localeCompare(b.address))
}

let inFlight: Promise<FoundStrip[]> | null = null

/** One search at a time: a second caller shares the first's answer. */
export function searchNetwork(deps?: DiscoveryDeps): Promise<FoundStrip[]> {
  if (!inFlight) {
    inFlight = scanForStrips(deps).finally(() => { inFlight = null })
  }
  return inFlight
}

/** The MAC behind an address, where the Pi has spoken to it recently. */
export async function macFor(address: string, given?: Pick<DiscoveryDeps, 'readArp' | 'lookup'>): Promise<string | null> {
  const deps = given ?? defaults
  const ip = await (deps.lookup ?? lookup)(splitPort(address).host)
  if (!ip) return null
  const arp = await (deps.readArp ?? (() => readArp()))()
  return arp.get(ip) ?? null
}

/** "ip" or "ip:port" for an address, so a name and an IP for the same strip compare equal. */
export async function endpointOf(address: string, given?: Pick<DiscoveryDeps, 'lookup'>): Promise<string | null> {
  const deps = given ?? defaults
  const { host, port } = splitPort(address)
  const ip = await (deps.lookup ?? lookup)(host)
  return ip ? (port ? `${ip}:${port}` : ip) : null
}
