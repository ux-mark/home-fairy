/**
 * Adding and editing fairy strips — the owner's own Pico strips.
 *
 * The address comes first: when the owner leaves the field, Home Fairy looks
 * for the strip, works out which board code it runs, and suggests a name from
 * its hostname. "Wave hello" lights the strip for three seconds so the owner
 * can see it is the one they meant. Nothing about the strip changes until they
 * press Wave hello, Add strip or Save changes.
 */
import { useEffect, useId, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { AlertCircle, CheckCircle2, Loader2, Plus, Search, Sparkles, SunDim } from 'lucide-react'
import { api, apiFieldErrors, type FairyBoardCode, type HubDevice } from '@/lib/api'
import { cn } from '@/lib/utils'
import { useToast } from '@/hooks/useToast'
import { CardRadioGroup, type CardRadioOption } from '@/components/ui/CardRadioGroup'

const BOARD_CODE_OPTIONS: CardRadioOption[] = [
  {
    value: 'strip',
    label: 'Fairy Strip',
    description: 'The micro-devices code: colours, rainbows and brightness',
    icon: Sparkles,
  },
  {
    value: 'command',
    label: 'Older DotStar strip',
    description: 'The longer strips’ original code: brightness only',
    icon: SunDim,
  },
]

const BOARD_CODE_NAMES: Record<FairyBoardCode, string> = {
  strip: 'a Fairy Strip running the micro-devices code',
  command: 'a strip running the older DotStar code',
}

/** "work-strip.fairy" → "Work strip"; an IP address suggests nothing. */
function nameFromAddress(address: string): string {
  const host = address.trim().replace(/^https?:\/\//i, '').split(/[/:]/)[0]
  if (!host || /^[\d.]+$/.test(host)) return ''
  const first = host.split('.')[0].replace(/[-_]+/g, ' ').trim()
  return first ? first.charAt(0).toUpperCase() + first.slice(1).toLowerCase() : ''
}

type FindState =
  | { kind: 'idle' }
  | { kind: 'looking'; address: string }
  | { kind: 'found'; address: string; boardCode: FairyBoardCode }
  | { kind: 'missing'; address: string }

type WaveState = 'idle' | 'waving' | 'waved' | 'failed'

export type StripFieldErrors = Partial<Record<'label' | 'address' | 'boardCode' | 'room_name' | 'form', string>>

interface FieldsProps {
  address: string
  onAddressChange: (value: string) => void
  label: string
  onLabelChange: (value: string) => void
  boardCode: FairyBoardCode | null
  onBoardCodeChange: (value: FairyBoardCode) => void
  errors: StripFieldErrors
  onErrorsChange: (errors: StripFieldErrors) => void
  /** Called when the strip is found, so the form can fill in what it learnt. */
  onFound?: (result: { address: string; boardCode: FairyBoardCode }) => void
  /** The address already saved (edit), which needs no looking for until it changes. */
  savedAddress?: string
  /** The device being edited, so finding its own address doesn't count as already in use. */
  deviceId?: number
  /** False for a strip found on the network: its address and board code are already known. */
  showAddressAndCode?: boolean
}

/** Address (with finding and Wave hello), name and board code: shared by Add and Edit. */
export function FairyStripFields({
  address,
  onAddressChange,
  label,
  onLabelChange,
  boardCode,
  onBoardCodeChange,
  errors,
  onErrorsChange,
  onFound,
  savedAddress,
  deviceId,
  showAddressAndCode = true,
}: FieldsProps) {
  const id = useId()
  const [find, setFind] = useState<FindState>({ kind: 'idle' })
  const [wave, setWave] = useState<WaveState>('idle')
  const [existing, setExisting] = useState<{ id: number; label: string } | null>(null)
  const lastLooked = useRef<string | null>(savedAddress ?? null)
  const waveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => { if (waveTimer.current) clearTimeout(waveTimer.current) }, [])

  async function lookFor(value: string, force = false) {
    const wanted = value.trim()
    if (!wanted || (!force && wanted === lastLooked.current)) return
    lastLooked.current = wanted
    setWave('idle')
    setExisting(null)
    setFind({ kind: 'looking', address: wanted })
    try {
      const result = await api.hubitat.findFairyStrip(wanted)
      if (lastLooked.current !== wanted) return // the owner has moved on to another address
      setExisting(result.existing && result.existing.id !== deviceId ? result.existing : null)
      if (result.found && result.boardCode) {
        setFind({ kind: 'found', address: result.address, boardCode: result.boardCode })
        onFound?.({ address: result.address, boardCode: result.boardCode })
      } else {
        setFind({ kind: 'missing', address: result.address })
      }
    } catch (err) {
      if (lastLooked.current !== wanted) return
      setFind({ kind: 'idle' })
      lastLooked.current = null
      const fields = apiFieldErrors(err)
      onErrorsChange({ ...errors, address: fields.address ?? 'Home Fairy could not look for the strip just now. Try again in a moment.' })
    }
  }

  async function waveHello() {
    if (find.kind !== 'found') return
    setWave('waving')
    try {
      const { seconds } = await api.hubitat.waveFairyStrip(find.address, boardCode ?? find.boardCode)
      setWave('waved')
      if (waveTimer.current) clearTimeout(waveTimer.current)
      waveTimer.current = setTimeout(() => setWave(w => (w === 'waved' ? 'idle' : w)), (seconds + 6) * 1000)
    } catch {
      setWave('failed')
    }
  }

  const addressError = errors.address
  const addressHelpId = `${id}-address-help`
  const addressStatusId = `${id}-address-status`

  return (
    <div className="space-y-5">
      {/* Address first: everything else can be worked out from it */}
      {showAddressAndCode && <div>
        <label htmlFor={`${id}-address`} className="text-heading mb-1.5 block text-sm">Address</label>
        <div className="flex flex-wrap gap-2">
          <input
            id={`${id}-address`}
            type="text"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            value={address}
            onChange={e => {
              onAddressChange(e.target.value)
              if (addressError) onErrorsChange({ ...errors, address: undefined })
            }}
            onBlur={e => void lookFor(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void lookFor(e.currentTarget.value, true)
              }
            }}
            placeholder="e.g. work-strip.fairy"
            aria-invalid={!!addressError}
            aria-describedby={cn(addressError ? `${id}-address-err` : addressHelpId, addressStatusId)}
            className={cn(
              'input-field h-11 min-w-0 flex-1 basis-48 rounded-lg border px-3 text-sm focus:border-fairy-500 focus:outline-none',
              addressError && 'border-red-500',
            )}
          />
          <button
            type="button"
            onClick={() => void lookFor(address, true)}
            disabled={!address.trim() || find.kind === 'looking'}
            className="surface text-heading min-h-[44px] shrink-0 rounded-lg px-3.5 py-2 text-sm font-medium transition-colors hover:brightness-95 disabled:opacity-50 dark:hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fairy-500"
          >
            {find.kind === 'missing' ? 'Look again' : 'Find strip'}
          </button>
        </div>
        {addressError ? (
          <p id={`${id}-address-err`} className="mt-1 flex items-start gap-1.5 text-xs text-red-400">
            <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {addressError}
          </p>
        ) : (
          <p id={addressHelpId} className="text-caption mt-1 text-xs">
            The strip’s name on your network, or its IP address.
          </p>
        )}

        {/* What Home Fairy found there */}
        <div id={addressStatusId} aria-live="polite" className="mt-2">
          {find.kind === 'looking' && (
            <p className="text-body flex items-center gap-2 text-sm">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-fairy-400 motion-reduce:animate-none" aria-hidden="true" />
              Looking for {find.address}…
            </p>
          )}
          {find.kind === 'found' && (
            <div className="rounded-lg border border-fairy-500/30 bg-fairy-500/5 p-3">
              <p className="text-heading flex items-start gap-2 text-sm">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-fairy-400" aria-hidden="true" />
                <span>Found it: {BOARD_CODE_NAMES[find.boardCode]}.</span>
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 pl-6">
                <button
                  type="button"
                  onClick={() => void waveHello()}
                  disabled={wave === 'waving'}
                  className="flex min-h-[44px] items-center gap-1.5 rounded-lg bg-fairy-500/15 px-3 py-2 text-sm font-medium text-fairy-400 transition-colors hover:bg-fairy-500/25 disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fairy-500"
                >
                  <Sparkles className="h-4 w-4" aria-hidden="true" />
                  {wave === 'waving' ? 'Waving…' : wave === 'waved' ? 'Wave again' : 'Wave hello'}
                </button>
                <span className="text-caption text-xs">
                  {wave === 'waved'
                    ? (boardCode ?? find.boardCode) === 'strip'
                      ? 'A rainbow for three seconds. Did the right strip light up?'
                      : 'Full brightness for three seconds. Did the right strip light up?'
                    : wave === 'failed'
                      ? 'The strip didn’t answer that time. Try again in a moment.'
                      : 'Lights it for three seconds, so you can see which strip this is.'}
                </span>
              </div>
            </div>
          )}
          {existing && find.kind !== 'looking' && (
            <p className="mt-2 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm text-heading">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
              <span>
                This strip is already in Home Fairy as {existing.label}.{' '}
                <Link
                  to={`/devices/${existing.id}`}
                  className="font-medium text-fairy-400 underline-offset-2 hover:underline"
                >
                  Open {existing.label}
                </Link>
              </span>
            </p>
          )}
          {find.kind === 'missing' && (
            <p className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm text-heading">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
              <span>
                Nothing answered at {find.address}. Check the strip is plugged in and on Wi-Fi, then look again.
                You can still save it now and it will work once the strip is back.
              </span>
            </p>
          )}
        </div>
      </div>}

      <div>
        <label htmlFor={`${id}-label`} className="text-heading mb-1.5 block text-sm">Name</label>
        <input
          id={`${id}-label`}
          type="text"
          autoComplete="off"
          value={label}
          onChange={e => {
            onLabelChange(e.target.value)
            if (errors.label) onErrorsChange({ ...errors, label: undefined })
          }}
          placeholder="e.g. Work strip"
          aria-invalid={!!errors.label}
          aria-describedby={errors.label ? `${id}-label-err` : `${id}-label-help`}
          className={cn(
            'input-field h-11 w-full rounded-lg border px-3 text-sm focus:border-fairy-500 focus:outline-none',
            errors.label && 'border-red-500',
          )}
        />
        {errors.label ? (
          <p id={`${id}-label-err`} className="mt-1 flex items-start gap-1.5 text-xs text-red-400">
            <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {errors.label}
          </p>
        ) : (
          <p id={`${id}-label-help`} className="text-caption mt-1 text-xs">
            How it shows in scenes, rooms and the device list.
          </p>
        )}
      </div>

      {showAddressAndCode && <fieldset>
        <legend className="text-heading mb-1.5 block text-sm">Board code</legend>
        <CardRadioGroup
          name={`${id}-board-code`}
          aria-label="Board code"
          options={BOARD_CODE_OPTIONS}
          value={boardCode ?? ''}
          onChange={value => {
            onBoardCodeChange(value as FairyBoardCode)
            if (errors.boardCode) onErrorsChange({ ...errors, boardCode: undefined })
          }}
        />
        {errors.boardCode ? (
          <p className="mt-1 flex items-start gap-1.5 text-xs text-red-400">
            <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {errors.boardCode}
          </p>
        ) : (
          <p className="text-caption mt-1 text-xs">
            {find.kind === 'found'
              ? 'Chosen for you from what answered.'
              : savedAddress
                ? 'Change this when the strip moves to new code. Find strip checks which code it runs now.'
                : 'Chosen for you once Home Fairy finds the strip.'}
          </p>
        )}
      </fieldset>}
    </div>
  )
}

type FoundStrip = Awaited<ReturnType<typeof api.hubitat.discoverFairyStrips>>['strips'][number]

/** How a strip found on the network shows: its DNS name where it has one, else "Fairy Strip". */
function foundTitle(strip: FoundStrip): string {
  return strip.hostname ?? 'Fairy Strip'
}

/** The line under it: where it answered, with the port when it isn't the usual one. */
function foundWhere(strip: FoundStrip): string {
  const port = strip.address.includes(':') ? strip.address.slice(strip.address.lastIndexOf(':')) : ''
  return `${strip.ip}${port}`
}

/**
 * The Fairy Strips on the network. Picking one is all it takes: its address,
 * board code and a name come with it. Each has its own Wave hello, so the
 * owner can tell which is which before choosing.
 */
function NetworkStrips({
  selected,
  onSelect,
  onTypeAddress,
}: {
  selected: FoundStrip | null
  onSelect: (strip: FoundStrip) => void
  onTypeAddress: () => void
}) {
  const [waves, setWaves] = useState<Record<string, WaveState>>({})
  const { data, isFetching, isError, refetch } = useQuery({
    queryKey: ['hubitat', 'fairy-devices', 'discover'],
    queryFn: api.hubitat.discoverFairyStrips,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })
  const strips = data?.strips ?? []
  const fresh = strips.filter(s => !s.existing)
  const added = strips.filter(s => s.existing)

  async function wave(strip: FoundStrip) {
    setWaves(w => ({ ...w, [strip.address]: 'waving' }))
    try {
      await api.hubitat.waveFairyStrip(strip.address, 'strip')
      setWaves(w => ({ ...w, [strip.address]: 'waved' }))
    } catch {
      setWaves(w => ({ ...w, [strip.address]: 'failed' }))
    }
  }

  return (
    <section aria-labelledby="network-strips-heading" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="network-strips-heading" className="text-heading text-sm font-medium">Strips on your network</h3>
        {!isFetching && (
          <button
            type="button"
            onClick={() => void refetch()}
            className="min-h-[44px] rounded-lg px-2 text-sm font-medium text-fairy-400 transition-colors hover:text-fairy-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fairy-500"
          >
            Search again
          </button>
        )}
      </div>

      <div aria-live="polite">
        {isFetching ? (
          <p className="text-body flex items-start gap-2 rounded-lg border border-[var(--border-secondary)] p-3 text-sm">
            <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-fairy-400 motion-reduce:animate-none" aria-hidden="true" />
            <span>Looking for strips on your network… This takes a few seconds.</span>
          </p>
        ) : isError ? (
          <p className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm text-heading">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
            <span>Home Fairy couldn’t search the network just now. Search again, or enter the strip’s address.</span>
          </p>
        ) : fresh.length === 0 ? (
          <p className="text-body flex items-start gap-2 rounded-lg border border-dashed border-[var(--border-secondary)] p-3 text-sm">
            <Search className="text-caption mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              {added.length > 0
                ? 'Every strip that answered is already in Home Fairy.'
                : 'No strips answered.'}{' '}
              Check a new strip is plugged in and on Wi-Fi, then search again.
            </span>
          </p>
        ) : (
          <div role="radiogroup" aria-label="Strips on your network" className="space-y-2">
            {fresh.map(strip => {
              const isSelected = selected?.address === strip.address
              const waveState = waves[strip.address] ?? 'idle'
              return (
                <div
                  key={strip.address}
                  className={cn(
                    'rounded-lg border transition-colors',
                    isSelected ? 'border-fairy-500 bg-fairy-500/10' : 'border-[var(--border-secondary)] bg-[var(--bg-secondary)]',
                  )}
                >
                  <div className="flex flex-wrap items-center gap-2 p-2">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      onClick={() => onSelect(strip)}
                      className="flex min-h-[44px] min-w-0 flex-1 basis-40 items-center gap-3 rounded-md px-1 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fairy-500"
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
                          isSelected ? 'bg-fairy-500/20' : 'bg-[var(--bg-tertiary)]',
                        )}
                      >
                        {isSelected
                          ? <CheckCircle2 className="h-4 w-4 text-fairy-400" />
                          : <Sparkles className="text-caption h-4 w-4" />}
                      </span>
                      <span className="flex min-w-0 flex-col">
                        <span className="text-heading break-words text-sm font-medium">{foundTitle(strip)}</span>
                        <span className="text-caption text-xs">{foundWhere(strip)}</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void wave(strip)}
                      disabled={waveState === 'waving'}
                      aria-label={`Wave hello from ${foundTitle(strip)} at ${foundWhere(strip)}`}
                      className="flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-lg bg-fairy-500/15 px-3 py-2 text-sm font-medium text-fairy-400 transition-colors hover:bg-fairy-500/25 disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fairy-500"
                    >
                      <Sparkles className="h-4 w-4" aria-hidden="true" />
                      {waveState === 'waving' ? 'Waving…' : waveState === 'waved' ? 'Wave again' : 'Wave hello'}
                    </button>
                  </div>
                  {(waveState === 'waved' || waveState === 'failed') && (
                    <p className="text-caption px-3 pb-2 text-xs">
                      {waveState === 'waved'
                        ? 'A rainbow for three seconds. Is this the strip you meant?'
                        : 'It didn’t answer that time. Try again in a moment.'}
                    </p>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {added.length > 0 && !isFetching && (
        <div>
          <p className="text-caption mb-1 text-xs">Already in Home Fairy</p>
          <ul className="space-y-1">
            {added.map(strip => (
              <li key={strip.address}>
                <Link
                  to={`/devices/${strip.existing!.id}`}
                  className="text-body flex min-h-[44px] items-center justify-between gap-2 rounded-lg px-2 text-sm hover:bg-[var(--bg-tertiary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fairy-500"
                >
                  <span className="break-words">{strip.existing!.label}</span>
                  <span className="text-caption shrink-0 text-xs">{strip.hostname ?? foundWhere(strip)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}

      <button
        type="button"
        onClick={onTypeAddress}
        className="text-body min-h-[44px] text-left text-sm underline-offset-2 hover:text-[var(--text-primary)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fairy-500"
      >
        Enter an address instead, for an older DotStar strip or one not listed
      </button>
    </section>
  )
}

/** "Add fairy strip": a button and its dialog. */
export function AddFairyStripDialog({ onAdded }: { onAdded?: (device: { id: number; label: string; room_name: string | null }) => void }) {
  const queryClient = useQueryClient()
  const { toast } = useToast()
  const roomId = useId()
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<'network' | 'address'>('network')
  const [picked, setPicked] = useState<FoundStrip | null>(null)
  const [address, setAddress] = useState('')
  const [label, setLabel] = useState('')
  const [labelTouched, setLabelTouched] = useState(false)
  const [boardCode, setBoardCode] = useState<FairyBoardCode | null>(null)
  const [roomName, setRoomName] = useState('')
  const [errors, setErrors] = useState<StripFieldErrors>({})

  const { data: rooms } = useQuery({ queryKey: ['rooms'], queryFn: api.rooms.getAll, enabled: open })

  function reset() {
    setMode('network')
    setPicked(null)
    setAddress('')
    setLabel('')
    setLabelTouched(false)
    setBoardCode(null)
    setRoomName('')
    setErrors({})
  }

  /** A name from the strip's network name, unless the owner has typed one. */
  function suggestName(from: string) {
    if (labelTouched && label.trim()) return
    setLabel(nameFromAddress(from))
  }

  const addMutation = useMutation({
    mutationFn: () =>
      api.hubitat.addFairyStrip({
        label: label.trim(),
        address: mode === 'network' ? picked!.address : address.trim(),
        boardCode: mode === 'network' ? 'strip' : boardCode!,
        ...(roomName ? { room_name: roomName } : {}),
      }),
    onSuccess: device => {
      queryClient.invalidateQueries({ queryKey: ['hubitat'] })
      toast({ message: device.room_name ? `${device.label} added to ${device.room_name}` : `${device.label} added` })
      setOpen(false)
      reset()
      onAdded?.(device)
    },
    onError: err => {
      const fields = apiFieldErrors(err)
      setErrors(Object.keys(fields).length ? fields : { form: 'The strip could not be added just now. Try again in a moment.' })
    },
  })

  function submit() {
    const next: StripFieldErrors = {}
    if (mode === 'network' && !picked) next.form = 'Choose a strip from the list, or enter its address instead.'
    if (mode === 'address' && !address.trim()) next.address = 'Enter the strip’s address, like work-strip.fairy'
    if (!label.trim()) next.label = 'Give the strip a name'
    if (mode === 'address' && !boardCode) next.boardCode = 'Choose which code the strip runs'
    setErrors(next)
    if (Object.keys(next).length === 0) addMutation.mutate()
  }

  const showDetails = mode === 'address' || picked !== null
  // Found on the network, the address is never typed: any problem with it belongs with the form.
  const formError = errors.form ?? (mode === 'network' ? errors.address ?? errors.boardCode : undefined)

  return (
    <Dialog.Root open={open} onOpenChange={next => { setOpen(next); if (!next) reset() }}>
      <Dialog.Trigger asChild>
        <button className="flex min-h-[44px] items-center gap-1.5 rounded-lg bg-fairy-500 px-3.5 py-2 text-sm font-medium text-white transition-colors hover:bg-fairy-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fairy-500">
          <Plus className="h-4 w-4" aria-hidden="true" />
          Add fairy strip
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm" />
        <Dialog.Content className="card fixed left-1/2 top-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border p-6 shadow-xl">
          <Dialog.Title className="text-heading text-lg font-semibold">Add a fairy strip</Dialog.Title>
          <Dialog.Description className="text-body mt-1 text-sm">
            {mode === 'network'
              ? 'Pick your strip and give it a name. If its address changes later, Home Fairy finds it again.'
              : 'Type the strip’s address. Home Fairy finds it and works out which code it runs.'}
          </Dialog.Description>
          <form
            noValidate
            onSubmit={e => { e.preventDefault(); submit() }}
            className="mt-5 space-y-5"
          >
            {mode === 'network' ? (
              <NetworkStrips
                selected={picked}
                onSelect={strip => {
                  setPicked(strip)
                  setErrors({})
                  suggestName(strip.hostname ?? '')
                }}
                onTypeAddress={() => { setMode('address'); setPicked(null); setErrors({}) }}
              />
            ) : (
              <button
                type="button"
                onClick={() => { setMode('network'); setErrors({}) }}
                className="text-body min-h-[44px] text-left text-sm underline-offset-2 hover:text-[var(--text-primary)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fairy-500"
              >
                Back to strips on your network
              </button>
            )}

            {showDetails && (
              <FairyStripFields
                showAddressAndCode={mode === 'address'}
                address={address}
                onAddressChange={setAddress}
                label={label}
                onLabelChange={value => { setLabel(value); setLabelTouched(true) }}
                boardCode={boardCode}
                onBoardCodeChange={setBoardCode}
                errors={errors}
                onErrorsChange={setErrors}
                onFound={({ address: found, boardCode: code }) => {
                  setBoardCode(code)
                  suggestName(found)
                }}
              />
            )}

            {showDetails && (
              <div>
                <label htmlFor={roomId} className="text-heading mb-1.5 block text-sm">
                  Room <span className="text-caption font-normal">(optional)</span>
                </label>
                <select
                  id={roomId}
                  value={roomName}
                  onChange={e => setRoomName(e.target.value)}
                  className="input-field h-11 w-full rounded-lg border px-3 text-sm focus:border-fairy-500 focus:outline-none"
                >
                  <option value="">Not in a room yet</option>
                  {rooms?.map(room => (
                    <option key={room.name} value={room.name}>{room.name}</option>
                  ))}
                </select>
                {errors.room_name && <p className="mt-1 text-xs text-red-400">{errors.room_name}</p>}
              </div>
            )}

            {formError && (
              <p role="alert" className="flex items-start gap-1.5 text-sm text-red-400">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                {formError}
              </p>
            )}

            <div className="flex flex-wrap justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="text-body min-h-[44px] rounded-lg px-4 py-2 text-sm font-medium transition-colors hover:text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fairy-500"
                >
                  Cancel
                </button>
              </Dialog.Close>
              <button
                type="submit"
                disabled={addMutation.isPending}
                className="min-h-[44px] rounded-lg bg-fairy-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-fairy-600 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fairy-500"
              >
                {addMutation.isPending ? 'Adding…' : 'Add strip'}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

/** The strip's address, name and board code on its own page, editable in place. */
export function FairyStripSettings({ device }: { device: HubDevice }) {
  const queryClient = useQueryClient()
  const { toast } = useToast()
  const savedAddress = typeof device.attributes?.IPAddress === 'string' ? device.attributes.IPAddress : ''
  const savedBoardCode: FairyBoardCode = device.attributes?.boardCode === 'strip' ? 'strip' : 'command'

  const [address, setAddress] = useState(savedAddress)
  const [label, setLabel] = useState(device.label)
  const [boardCode, setBoardCode] = useState<FairyBoardCode | null>(savedBoardCode)
  const [errors, setErrors] = useState<StripFieldErrors>({})
  const [formKey, setFormKey] = useState(0)

  const dirty = address.trim() !== savedAddress || label.trim() !== device.label || boardCode !== savedBoardCode

  const saveMutation = useMutation({
    mutationFn: () =>
      api.hubitat.updateFairyStrip(device.id, {
        ...(label.trim() !== device.label ? { label: label.trim() } : {}),
        ...(address.trim() !== savedAddress ? { address: address.trim() } : {}),
        ...(boardCode && boardCode !== savedBoardCode ? { boardCode } : {}),
      }),
    onSuccess: updated => {
      queryClient.invalidateQueries({ queryKey: ['hubitat'] })
      queryClient.invalidateQueries({ queryKey: ['scenes'] })
      toast({ message: `${updated.label} saved` })
      setErrors({})
    },
    onError: err => {
      const fields = apiFieldErrors(err)
      setErrors(Object.keys(fields).length ? fields : { form: 'The changes could not be saved just now. Try again in a moment.' })
    },
  })

  function discard() {
    setAddress(savedAddress)
    setLabel(device.label)
    setBoardCode(savedBoardCode)
    setErrors({})
    setFormKey(k => k + 1)
  }

  return (
    <section aria-labelledby="strip-settings-heading" className="card rounded-xl border p-5">
      <h2 id="strip-settings-heading" className="text-heading mb-1 text-base font-semibold">Strip settings</h2>
      <p className="text-caption mb-5 text-xs">
        Where Home Fairy finds this strip, and which code it runs.
        {savedBoardCode === 'strip' && (typeof device.attributes?.mac === 'string'
          ? ' Home Fairy knows it by its network card, so if its address changes, it finds the strip again.'
          : ' Once the strip has answered, Home Fairy can find it again if its address changes.')}
      </p>
      <form
        noValidate
        onSubmit={e => {
          e.preventDefault()
          const next: StripFieldErrors = {}
          if (!address.trim()) next.address = 'Enter the strip’s address, like work-strip.fairy'
          if (!label.trim()) next.label = 'Give the strip a name'
          setErrors(next)
          if (Object.keys(next).length === 0) saveMutation.mutate()
        }}
        className="space-y-5"
      >
        <FairyStripFields
          key={formKey}
          address={address}
          onAddressChange={setAddress}
          label={label}
          onLabelChange={setLabel}
          boardCode={boardCode}
          onBoardCodeChange={setBoardCode}
          errors={errors}
          onErrorsChange={setErrors}
          onFound={({ boardCode: code }) => setBoardCode(code)}
          savedAddress={savedAddress}
          deviceId={device.id}
        />
        {errors.form && (
          <p role="alert" className="flex items-start gap-1.5 text-sm text-red-400">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            {errors.form}
          </p>
        )}
        {dirty && (
          <div className="flex flex-wrap justify-end gap-2">
            <button
              type="button"
              onClick={discard}
              className="text-body min-h-[44px] rounded-lg px-4 py-2 text-sm font-medium transition-colors hover:text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fairy-500"
            >
              Discard changes
            </button>
            <button
              type="submit"
              disabled={saveMutation.isPending}
              className="min-h-[44px] rounded-lg bg-fairy-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-fairy-600 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fairy-500"
            >
              {saveMutation.isPending ? 'Saving…' : 'Save changes'}
            </button>
          </div>
        )}
      </form>
    </section>
  )
}
