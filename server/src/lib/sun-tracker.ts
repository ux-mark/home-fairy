import * as SunCalc from 'suncalc'
import { getLocation } from './settings-store.js'

export interface SunTimes {
  sunrise: string
  sunset: string
  solarNoon: string
  dawn: string
  dusk: string
  nauticalDawn: string
  nauticalDusk: string
  nightEnd: string
  night: string
  goldenHour: string
  goldenHourEnd: string
}

/** True once Latitude and Longitude are both set in Settings. */
export function isLocationConfigured(): boolean {
  const { latitude, longitude } = getLocation()
  return (
    typeof latitude === 'number' && Number.isFinite(latitude) &&
    typeof longitude === 'number' && Number.isFinite(longitude)
  )
}

function getCoords(): { lat: number; lon: number } {
  if (!isLocationConfigured()) {
    throw new Error('Location not configured — set Latitude and Longitude in Settings')
  }
  const { latitude, longitude } = getLocation()
  return { lat: latitude as number, lon: longitude as number }
}

export function getSunTimes(date?: Date): SunTimes {
  const { lat, lon } = getCoords()
  const d = date ?? new Date()
  const times = SunCalc.getTimes(d, lat, lon)

  return {
    sunrise: iso(times.sunrise, 'sunrise'),
    sunset: iso(times.sunset, 'sunset'),
    solarNoon: times.solarNoon.toISOString(),
    dawn: iso(times.dawn, 'dawn'),
    dusk: iso(times.dusk, 'dusk'),
    nauticalDawn: iso(times.nauticalDawn, 'nautical dawn'),
    nauticalDusk: iso(times.nauticalDusk, 'nautical dusk'),
    nightEnd: iso(times.nightEnd, 'night end'),
    night: iso(times.night, 'night'),
    goldenHour: iso(times.goldenHour, 'golden hour'),
    goldenHourEnd: iso(times.goldenHourEnd, 'golden hour end'),
  }
}

// SunCalc returns null for an event that does not happen on that day (polar
// day or night). Every event this house schedules on happens at its latitude,
// so a missing one is an error, as it was when SunCalc returned Invalid Date.
function iso(d: Date | null, name: string): string {
  if (!d) throw new Error(`No ${name} at this location on this day`)
  return d.toISOString()
}

// For comparisons: a missing event compares false, like the Invalid Date of old.
function ms(d: Date | null): number {
  return d ? d.getTime() : NaN
}

export type SunPhase =
  | 'night'
  | 'dawn'
  | 'morning'
  | 'afternoon'
  | 'evening'
  | 'dusk'

export function getCurrentSunPhase(date?: Date): SunPhase {
  const { lat, lon } = getCoords()
  const d = date ?? new Date()
  const times = SunCalc.getTimes(d, lat, lon)
  const now = d.getTime()

  if (now < ms(times.dawn)) return 'night'
  if (now < ms(times.sunrise)) return 'dawn'
  if (now < times.solarNoon.getTime()) return 'morning'
  if (now < ms(times.goldenHour)) return 'afternoon'
  if (now < ms(times.sunset)) return 'evening'
  if (now < ms(times.dusk)) return 'dusk'
  return 'night'
}
