import { AlertTriangle, Loader2, RefreshCw, WifiOff } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useToast } from '@/hooks/useToast'
import { listNames, type useSpeakerStatus } from '@/hooks/useSpeakerStatus'

type SpeakerStatusHook = ReturnType<typeof useSpeakerStatus>

/** Try again: look for the speakers now, and say what was found. */
function TryAgainButton({ status, compact = false }: { status: SpeakerStatusHook; compact?: boolean }) {
  const { toast } = useToast()
  const pending = status.tryAgain.isPending
  return (
    <button
      type="button"
      onClick={() =>
        status.tryAgain.mutate(undefined, {
          onSuccess: next => {
            if (next.unreachable.length === 0) toast({ message: 'All your speakers are answering' })
            else toast({ message: `Still not answering: ${listNames(next.unreachable)}`, type: 'error' })
          },
          onError: () => toast({ message: "Couldn't look for the speakers. Try again in a moment.", type: 'error' }),
        })
      }
      disabled={pending}
      className={cn(
        'inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg text-sm font-medium transition-colors',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fairy-500',
        'disabled:cursor-wait disabled:opacity-70',
        compact
          ? 'px-2 text-amber-800 underline underline-offset-2 hover:text-amber-900 dark:text-amber-300 dark:hover:text-amber-200'
          : 'surface border border-[var(--border-secondary)] px-4 text-heading hover:brightness-95 dark:hover:brightness-110',
      )}
    >
      {pending ? (
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      ) : (
        <RefreshCw className="h-4 w-4" aria-hidden="true" />
      )}
      {pending ? 'Looking for speakers…' : 'Try again'}
    </button>
  )
}

/**
 * None of the set-up speakers answer (or Home Fairy couldn't say): the
 * place the controls would be says so, names them, and offers Try again.
 */
export function NoSpeakersReachable({
  status,
  className,
}: {
  status: SpeakerStatusHook
  className?: string
}) {
  const names = status.data?.unreachable ?? []
  const couldNotCheck = !status.data
  return (
    <div
      className={cn('card rounded-xl border p-4', className)}
      aria-live="polite"
    >
      <div className="flex items-start gap-3">
        <WifiOff className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <h2 className="text-heading text-sm font-semibold">
            {couldNotCheck ? "Couldn't check the speakers" : "Speakers can't be reached"}
          </h2>
          <p className="text-caption mt-1 text-xs">
            {couldNotCheck
              ? "Home Fairy didn't say which speakers are answering. Try again in a moment."
              : `${listNames(names)} ${names.length === 1 ? "isn't" : "aren't"} answering. Check ${names.length === 1 ? "it's" : "they're"} switched on and on the same Wi-Fi as Home Fairy.`}
          </p>
        </div>
      </div>
      <div className="mt-3 flex justify-end">
        <TryAgainButton status={status} />
      </div>
    </div>
  )
}

/** Some speakers answer and some don't: one quiet line naming the others. */
export function SomeSpeakersUnreachable({
  status,
  className,
}: {
  status: SpeakerStatusHook
  className?: string
}) {
  const names = status.data?.unreachable ?? []
  if (names.length === 0) return null
  return (
    <div
      className={cn('flex flex-wrap items-center gap-x-2 text-xs text-amber-800 dark:text-amber-300', className)}
      aria-live="polite"
    >
      <span className="flex items-start gap-1.5 py-1">
        <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>Not answering: {listNames(names)}</span>
      </span>
      <TryAgainButton status={status} compact />
    </div>
  )
}
