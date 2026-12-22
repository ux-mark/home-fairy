import { useEffect } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, type SpeakerStatus } from '@/lib/api'
import { getSocketAsync } from '@/hooks/useSocket'

export const SPEAKER_STATUS_KEY = ['sonos', 'mute-status'] as const

/**
 * Which speakers answer, which are set up but don't, and Try again. Kept
 * fresh by the server's zone updates, so a speaker that comes back (or goes)
 * shows without a reload.
 */
export function useSpeakerStatus() {
  const queryClient = useQueryClient()

  const query = useQuery({
    queryKey: SPEAKER_STATUS_KEY,
    queryFn: api.sonos.getMuteStatus,
    staleTime: 10_000,
    retry: false,
  })

  useEffect(() => {
    let cancelled = false
    let cleanup: (() => void) | undefined
    const handler = () => {
      void queryClient.invalidateQueries({ queryKey: SPEAKER_STATUS_KEY })
      void queryClient.invalidateQueries({ queryKey: ['sonos', 'play-status'] })
    }
    getSocketAsync().then(socket => {
      if (cancelled) return
      socket.on('sonos:zones-update', handler)
      cleanup = () => socket.off('sonos:zones-update', handler)
    })
    return () => {
      cancelled = true
      cleanup?.()
    }
  }, [queryClient])

  const tryAgain = useMutation({
    mutationFn: api.sonos.refreshSpeakerStatus,
    onSuccess: (status: SpeakerStatus) => {
      queryClient.setQueryData(SPEAKER_STATUS_KEY, status)
      void queryClient.invalidateQueries({ queryKey: ['sonos', 'play-status'] })
      void queryClient.invalidateQueries({ queryKey: ['sonos', 'now-playing'] })
    },
  })

  return { ...query, tryAgain }
}

/** "Kitchen", "Kitchen and Loo", "Kitchen, Loo and Bedroom". */
export function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}
