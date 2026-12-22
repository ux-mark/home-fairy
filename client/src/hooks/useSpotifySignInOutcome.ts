import { useEffect } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { useToast } from '@/hooks/useToast'

/** What the owner is told on landing back from Spotify's sign-in. */
export const SPOTIFY_OUTCOME_MESSAGES = {
  connected: { message: "Spotify is connected. Your music's ready.", type: 'success' },
  cancelled: { message: 'Spotify sign-in cancelled. Nothing changed.', type: 'success' },
  failed: { message: "Spotify sign-in didn't finish. Press Reconnect Spotify to try again.", type: 'error' },
} as const

type Outcome = keyof typeof SPOTIFY_OUTCOME_MESSAGES

/** The arrival already spoken for: effects may run twice for one arrival. */
let announcedKey: string | null = null

function isOutcome(value: string | null): value is Outcome {
  return value !== null && Object.hasOwn(SPOTIFY_OUTCOME_MESSAGES, value)
}

/**
 * The server's Spotify callback brings the owner back to the page he
 * started from with ?spotify=connected|cancelled|failed. Say how it went,
 * refresh everything Spotify, and take the marker out of the address so a
 * reload does not say it twice.
 */
export function useSpotifySignInOutcome(): void {
  const location = useLocation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { toast } = useToast()

  useEffect(() => {
    const params = new URLSearchParams(location.search)
    const outcome = params.get('spotify')
    if (!isOutcome(outcome)) return
    if (announcedKey === location.key) return
    announcedKey = location.key
    toast(SPOTIFY_OUTCOME_MESSAGES[outcome])
    if (outcome === 'connected') {
      void queryClient.invalidateQueries({
        predicate: q => String(q.queryKey[0] ?? '').startsWith('spotify'),
      })
    }
    params.delete('spotify')
    const search = params.toString()
    navigate({ pathname: location.pathname, search: search ? `?${search}` : '', hash: location.hash }, { replace: true })
  }, [location.key]) // eslint-disable-line react-hooks/exhaustive-deps
}
