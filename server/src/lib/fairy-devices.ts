/**
 * Fairy devices — the owner's own Pico strips, created in Home Fairy (negative
 * ids in hub_devices, device_type 'fairy'; never synced from Hubitat).
 *
 * Each runs one of two board codes, kept in attributes.boardCode:
 *   'command' — the older DotStar strips: JSON POST /command (fairy-device-client.ts).
 *               The default when boardCode is missing, so devices made before it
 *               existed keep working as they did.
 *   'strip'   — the micro-devices Fairy Strip: GET /set (fairy-strip-client.ts).
 *
 * attributes.IPAddress holds the device's address: an IP or a hostname such as
 * work-strip.fairy, optionally with :port. The key keeps its old name because
 * every existing row and lookup uses it.
 *
 * Everything that drives a fairy device comes through here: scenes, scene
 * deactivation, All off, the Devices page toggle and the connectivity check.
 */
import { getOne, run } from '../db/index.js'
import { fairyDeviceClient } from './fairy-device-client.js'
import { fairyStripClient, type StripSetting } from './fairy-strip-client.js'
import { deviceHealthService } from './device-health-service.js'
import { macFor, searchNetwork } from './fairy-discovery.js'
import { log } from './logger.js'

export const BOARD_CODES = ['command', 'strip'] as const
export type BoardCode = (typeof BOARD_CODES)[number]

export interface FairyDevice {
  id: number
  label: string
  address: string | null
  boardCode: BoardCode
  attributes: Record<string, unknown>
}

/** What a strip shows when it is turned on without a colour: the board's own Morning preset. */
export const DEFAULT_STRIP_COLOUR = '#ffffe6'

interface FairyRow {
  id: number
  label: string
  attributes: string
}

function parseAttributes(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw ?? '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function boardCodeOf(attributes: Record<string, unknown>): BoardCode {
  return attributes.boardCode === 'strip' ? 'strip' : 'command'
}

function toDevice(row: FairyRow | undefined): FairyDevice | null {
  if (!row) return null
  const attributes = parseAttributes(row.attributes)
  const address = typeof attributes.IPAddress === 'string' && attributes.IPAddress.trim()
    ? attributes.IPAddress.trim()
    : null
  return { id: row.id, label: row.label, address, boardCode: boardCodeOf(attributes), attributes }
}

export function findFairyDeviceByLabel(label: string): FairyDevice | null {
  return toDevice(getOne<FairyRow>(
    "SELECT id, label, attributes FROM hub_devices WHERE label = ? AND device_type = 'fairy'",
    [label],
  ))
}

export function findFairyDeviceById(id: number | string): FairyDevice | null {
  return toDevice(getOne<FairyRow>(
    "SELECT id, label, attributes FROM hub_devices WHERE id = ? AND device_type = 'fairy'",
    [Number(id)],
  ))
}

/**
 * An address the server can put in http://<address>/: a hostname or IPv4
 * address, optionally with a port. No scheme, path, spaces or credentials.
 */
export function normaliseAddress(input: string): string | null {
  let value = input.trim()
  value = value.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  if (!value) return null
  const match = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:(\d{1,5}))?$/i.exec(value)
  if (!match) return null
  const port = match[6]
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return null
  return value.toLowerCase()
}

export function hexToRgb(hex: string | undefined): { r: number; g: number; b: number } | null {
  if (!hex) return null
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!match) return null
  const n = parseInt(match[1], 16)
  return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff }
}

export interface FairyOnOptions {
  /** 'rainbow' for the strip's rainbow; anything else is a colour. */
  pattern?: 'colour' | 'rainbow'
  /** #rrggbb, for a colour. */
  colour?: string
  /** How many rainbows along the strip, 1–16. */
  repeat?: number
  /** Percent, 0–100. */
  brightness?: number
}

/** The strip setting an "on" asks for, falling back to the last thing the strip showed. */
export function stripSettingFor(device: FairyDevice, options: FairyOnOptions): StripSetting {
  const last = device.attributes.lastSetting as Partial<StripSetting & { r: number; g: number; b: number; repeat: number; bright: number }> | undefined
  const bright = options.brightness ?? (typeof last?.bright === 'number' ? last.bright : 100)
  const pattern = options.pattern ?? (options.colour ? 'colour' : last?.type === 'rainbow' ? 'rainbow' : 'colour')
  if (pattern === 'rainbow') {
    const repeat = options.repeat ?? (typeof last?.repeat === 'number' ? last.repeat : 1)
    return { type: 'rainbow', repeat, bright }
  }
  const rgb = hexToRgb(options.colour)
    ?? (last?.type === 'rgb' && typeof last.r === 'number' && typeof last.g === 'number' && typeof last.b === 'number'
      ? { r: last.r, g: last.g, b: last.b }
      : hexToRgb(DEFAULT_STRIP_COLOUR)!)
  return { type: 'rgb', ...rgb, bright }
}

function saveState(device: FairyDevice, changes: Record<string, unknown>): void {
  const next = { ...device.attributes, ...changes }
  run("UPDATE hub_devices SET attributes = ?, updated_at = datetime('now') WHERE id = ?", [JSON.stringify(next), device.id])
  device.attributes = next
}

function requireAddress(device: FairyDevice): string {
  if (!device.address) throw new Error(`${device.label} has no address`)
  return device.address
}

async function recorded<T>(device: FairyDevice, action: () => Promise<T>): Promise<T> {
  try {
    const result = await action()
    deviceHealthService.recordSuccess('hub', String(device.id))
    return result
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    deviceHealthService.recordFailure('hub', String(device.id), msg)
    throw err
  }
}

// ── Following a strip whose address changed ─────────────────────────────────

/** A network search is a few seconds of traffic: at most one per strip a minute. */
export const FOLLOW_EVERY_MS = 60_000
const lastFollow = new Map<number, number>()

/** For tests: forget when each strip was last searched for. */
export function resetFollowing(): void {
  lastFollow.clear()
}

/** Note the strip's MAC once it has answered, so it can be found again if its address changes. */
async function learnMac(device: FairyDevice): Promise<void> {
  if (device.boardCode !== 'strip' || !device.address || typeof device.attributes.mac === 'string') return
  const mac = await macFor(device.address).catch(() => null)
  if (mac) saveState(device, { mac })
}

/**
 * Search the network for a strip known by its MAC. When it answers somewhere
 * new, save that address and return it.
 */
export async function followStrip(device: FairyDevice): Promise<string | null> {
  const mac = typeof device.attributes.mac === 'string' ? device.attributes.mac : null
  if (device.boardCode !== 'strip' || !mac) return null
  const now = Date.now()
  if (now - (lastFollow.get(device.id) ?? 0) < FOLLOW_EVERY_MS) return null
  lastFollow.set(device.id, now)
  const found = (await searchNetwork()).find(s => s.mac === mac)
  if (!found || found.address === device.address) return null
  log(`Fairy Strip ${device.label} moved from ${device.address} to ${found.address}`)
  run("UPDATE hub_devices SET device_name = ? WHERE id = ?", [found.address, device.id])
  saveState(device, { IPAddress: found.address })
  device.address = found.address
  return found.address
}

/** Reach a micro-devices strip, following it once if it has moved. */
async function onStrip<T>(device: FairyDevice, act: (address: string) => Promise<T>): Promise<T> {
  const address = requireAddress(device)
  try {
    const result = await act(address)
    await learnMac(device)
    return result
  } catch (err) {
    const moved = await followStrip(device).catch(() => null)
    if (!moved) throw err
    return act(moved)
  }
}

export interface FairyResult {
  /** What the device said, where it says anything (the strip does). */
  message?: string
  /** True when the strip's power supply held the brightness below what was asked. */
  limited?: boolean
}

/**
 * Which board code answers at an address, without changing anything on it:
 * 'strip' when /set answers in the micro-devices JSON, 'command' when the board
 * answers but not like that, null when nothing answers.
 */
export async function detectBoardCode(address: string): Promise<BoardCode | null> {
  try {
    await fairyStripClient.ping(address)
    return 'strip'
  } catch {
    // Not a micro-devices strip, or not there at all.
  }
  try {
    await fairyDeviceClient.probe(address)
    return 'command'
  } catch {
    return null
  }
}

export const WAVE_MS = 3000

/**
 * A short hello so the owner can see which strip an address belongs to: a
 * rainbow (or full brightness on the older code) for three seconds, then off.
 */
export async function waveHello(address: string, boardCode: BoardCode, waitMs = WAVE_MS): Promise<void> {
  if (boardCode === 'strip') {
    await fairyStripClient.set(address, { type: 'rainbow', repeat: 1, bright: 40 })
  } else {
    await fairyDeviceClient.setBrightness(address, 255)
  }
  const off = () => (boardCode === 'strip' ? fairyStripClient.turnOff(address) : fairyDeviceClient.turnOff(address))
  setTimeout(() => { off().catch(() => { /* the hello is a courtesy; a missed off is harmless */ }) }, waitMs).unref?.()
}

export const fairyDevices = {
  async turnOn(device: FairyDevice, options: FairyOnOptions = {}): Promise<FairyResult> {
    const address = requireAddress(device)
    return recorded(device, async () => {
      const brightness = Math.max(0, Math.min(100, Math.round(options.brightness ?? 100)))
      if (device.boardCode === 'strip') {
        const setting = stripSettingFor(device, options)
        const reply = await onStrip(device, at => fairyStripClient.set(at, setting))
        saveState(device, { switch: 'on', level: 'bright' in setting ? setting.bright : brightness, lastSetting: setting })
        return { message: reply.message, limited: reply.limited }
      }
      // The older board code: brightness only, on its 0–255 scale, as scenes always sent it.
      await fairyDeviceClient.setBrightness(address, Math.round(brightness * 2.55))
      saveState(device, { switch: 'on', level: brightness })
      return {}
    })
  },

  async turnOff(device: FairyDevice): Promise<FairyResult> {
    const address = requireAddress(device)
    return recorded(device, async () => {
      if (device.boardCode === 'strip') {
        const reply = await onStrip(device, at => fairyStripClient.turnOff(at))
        saveState(device, { switch: 'off' })
        return { message: reply.message, limited: false }
      }
      await fairyDeviceClient.turnOff(address)
      saveState(device, { switch: 'off' })
      return {}
    })
  },

  /** Brightness only, keeping whatever the device shows. */
  async setLevel(device: FairyDevice, brightness: number): Promise<FairyResult> {
    return this.turnOn(device, { brightness })
  },

  /** Is the device there? Changes nothing on it. */
  async ping(device: FairyDevice): Promise<void> {
    const address = requireAddress(device)
    if (device.boardCode === 'strip') {
      await onStrip(device, at => fairyStripClient.ping(at))
      return
    }
    // The older board code has no known read-only route; any HTTP answer at all
    // (even a 404) shows the board is on the network.
    await fairyDeviceClient.probe(address)
  },
}
