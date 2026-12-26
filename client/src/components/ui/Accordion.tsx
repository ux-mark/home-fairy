import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'

interface AccordionProps {
  /** Unique ID prefix for a11y attributes */
  id: string
  /** Title shown in the header — accepts a string or a ReactNode (e.g. icon + text) */
  title: React.ReactNode
  /** Whether the accordion is currently open */
  open: boolean
  /** Toggle callback */
  onToggle: () => void
  /** Optional count badge shown next to the title */
  count?: number
  /** Wrap in a card container (default: true) */
  card?: boolean
  /** Optional trailing content in the header (e.g. action buttons, badges) */
  trailing?: React.ReactNode
  /** Content rendered inside the collapsible body */
  children: React.ReactNode
}

export function Accordion({
  id,
  title,
  open,
  onToggle,
  count,
  card = true,
  trailing,
  children,
}: AccordionProps) {
  const headingId = `${id}-heading`
  const panelId = `${id}-panel`

  return (
    <div className={card ? 'card rounded-xl border' : undefined}>
      {/* The toggle stretches over the whole header (its ::after), so the
          header still opens from anywhere, while a button in `trailing` sits
          beside it rather than inside it: no button inside a button. */}
      <div
        className={cn(
          'relative flex w-full min-h-[44px] items-center gap-3 px-4 py-3 transition-colors',
          card && 'rounded-xl hover:bg-white/5',
          !card && !open && 'border-b border-[var(--border-secondary)]',
        )}
      >
        <button
          id={headingId}
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={onToggle}
          className={cn(
            'inline-flex items-center gap-1.5 text-left text-heading text-sm font-semibold min-w-0 flex-wrap focus-visible:outline-none',
            "after:absolute after:inset-0 after:content-['']",
            'focus-visible:after:outline-2 focus-visible:after:outline-offset-2 focus-visible:after:outline-fairy-500',
            card && 'after:rounded-xl',
          )}
        >
          {title}
          {count !== undefined && count > 0 && (
            <span className="rounded-full bg-fairy-500/15 px-2 py-0.5 text-[10px] font-bold text-fairy-400">
              {count}
            </span>
          )}
        </button>
        {trailing && (
          // Above the stretched toggle; only its own buttons and links take a
          // tap, so tapping a summary here still opens the section.
          <span className="relative z-10 ml-auto flex items-center gap-1.5 shrink-0 pointer-events-none [&_a]:pointer-events-auto [&_button]:pointer-events-auto">
            {trailing}
          </span>
        )}
        <ChevronDown
          className={cn(
            'h-4 w-4 shrink-0 text-[var(--text-secondary)] transition-transform duration-300',
            open && 'rotate-180',
          )}
          aria-hidden="true"
        />
      </div>

      <div
        id={panelId}
        role="region"
        // Collapsed content stays out of the tab order and the screen reader.
        inert={!open}
        aria-labelledby={headingId}
        // Folded content stays in the page for the animation, but out of
        // reach of Tab and screen readers until it is opened.
        inert={!open}
        className="grid transition-all duration-300"
        style={{ gridTemplateRows: open ? '1fr' : '0fr' }}
      >
        <div className="overflow-hidden">
          <div className={cn(card ? 'px-4 pb-4' : 'pb-4')}>
            {children}
          </div>
        </div>
      </div>
    </div>
  )
}
