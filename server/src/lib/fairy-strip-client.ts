/**
 * Fairy Strip client — the Pico W NeoPixel strip whose board code lives in the
 * micro-devices repo (board/code.py, board/lights.py).
 *
 * The board answers GET /set with query parameters:
 *   type    off | rgb | rainbow
 *   r g b   0–255 (rgb only)
 *   repeat  1–16 (rainbow only: how many rainbows along the strip)
 *   bright  0–100 (percent; the board may hold it lower for its power supply)
 * and replies in JSON with { message, brightness, limited }. `limited` means the
 * board's power supply held the brightness below what was asked: information,
 * not a failure.
 *
 * Older fairy devices (the DotStar strips) speak a different protocol: see
 * fairy-device-client.ts. fairy-devices.ts picks between the two.
 */
import axios from 'axios'

export interface StripReply {
  message: string
  brightness: number
  limited: boolean
}

export type StripSetting =
  | { type: 'off' }
  | { type: 'rgb'; r: number; g: number; b: number; bright: number }
  | { type: 'rainbow'; repeat: number; bright: number }

const TIMEOUT_MS = 5000

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.round(value)))
}

/** The query string the board expects for a setting, with every number clamped to its range. */
export function stripQuery(setting: StripSetting): string {
  const params = new URLSearchParams({ type: setting.type })
  if (setting.type === 'rgb') {
    params.set('r', String(clamp(setting.r, 0, 255)))
    params.set('g', String(clamp(setting.g, 0, 255)))
    params.set('b', String(clamp(setting.b, 0, 255)))
    params.set('bright', String(clamp(setting.bright, 0, 100)))
  } else if (setting.type === 'rainbow') {
    params.set('repeat', String(clamp(setting.repeat, 1, 16)))
    params.set('bright', String(clamp(setting.bright, 0, 100)))
  }
  return params.toString()
}

async function get<T>(address: string, pathAndQuery: string, timeout = TIMEOUT_MS): Promise<T> {
  try {
    const res = await axios.get<T>(`http://${address}${pathAndQuery}`, { timeout })
    return res.data
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    throw new Error(`Fairy Strip at ${address} error: ${msg}`)
  }
}

export const fairyStripClient = {
  async set(address: string, setting: StripSetting): Promise<StripReply> {
    const reply = await get<Partial<StripReply>>(address, `/set?${stripQuery(setting)}`)
    if (!reply || typeof reply.message !== 'string') {
      throw new Error(`Fairy Strip at ${address} gave an unexpected reply`)
    }
    return {
      message: reply.message,
      brightness: typeof reply.brightness === 'number' ? reply.brightness : 0,
      limited: reply.limited === true,
    }
  },

  async turnOff(address: string): Promise<StripReply> {
    return this.set(address, { type: 'off' })
  },

  /** A /set with no type changes nothing and answers in JSON: a safe way to see the board is there. */
  async ping(address: string, timeout = TIMEOUT_MS): Promise<void> {
    const reply = await get<Partial<StripReply>>(address, '/set', timeout)
    if (!reply || typeof reply.message !== 'string') {
      throw new Error(`Fairy Strip at ${address} gave an unexpected reply`)
    }
  },
}
