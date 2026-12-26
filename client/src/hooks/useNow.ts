import { useMemo, useSyncExternalStore } from 'react'

/**
 * The current time, for components that show something by the clock (the
 * sun timeline, this month's energy). Reading `new Date()` while rendering
 * gives a different answer on every render and never moves on its own; this
 * is one shared clock, read like any other store, that every reader re-renders
 * from together.
 *
 * Accurate to about half a minute: nothing here needs seconds.
 */
const TICK_MS = 30_000

let current = Date.now()
const listeners = new Set<() => void>()
let timer: ReturnType<typeof setInterval> | null = null

function tick(): void {
  current = Date.now()
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (timer === null) {
    // The clock stops while nobody reads it, so catch up when someone does.
    current = Date.now()
    timer = setInterval(tick, TICK_MS)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }
}

function getSnapshot(): number {
  return current
}

export function useNow(): Date {
  const ms = useSyncExternalStore(subscribe, getSnapshot)
  return useMemo(() => new Date(ms), [ms])
}
