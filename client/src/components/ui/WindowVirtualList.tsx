import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useWindowVirtualizer } from '@tanstack/react-virtual'

/**
 * A long list scrolled with the page that renders only the rows in or near
 * the viewport. Long lists of stations, artists or albums slow scrolling on
 * iOS Safari when every row is in the DOM; the container is sized to the
 * whole list so the scrollbar still reflects its length.
 *
 * Rows are measured as they render (`estimateSize` is only the first guess).
 */
interface WindowVirtualListProps<T> {
  items: T[]
  /** A first guess at a row's height, in px. */
  estimateSize: number
  /** Rows rendered beyond the viewport, each way. */
  overscan: number
  getKey: (item: T, index: number) => string
  renderItem: (item: T, index: number) => ReactNode
  className?: string
  /** Set when the rows themselves are the list items (their content is not). */
  rowRole?: 'listitem'
}

export function WindowVirtualList<T>({
  items,
  estimateSize,
  overscan,
  getKey,
  renderItem,
  className,
  rowRole,
}: WindowVirtualListProps<T>) {
  const parentRef = useRef<HTMLDivElement>(null)

  // Where the list starts in the page, so row positions are counted from the
  // list's top rather than the window's. Re-measured whenever the page's size
  // changes (content above loading in); the first report comes straight away.
  const [scrollMargin, setScrollMargin] = useState(0)
  useEffect(() => {
    const el = parentRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setScrollMargin(el.offsetTop))
    observer.observe(document.documentElement)
    return () => observer.disconnect()
  }, [])

  // TanStack Virtual's hook returns functions the React Compiler cannot
  // memoise. This app does not use the compiler; if it ever does, the
  // compiler skips this one component, which is the right outcome.
  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useWindowVirtualizer({
    count: items.length,
    estimateSize: () => estimateSize,
    overscan,
    scrollMargin,
    getItemKey: i => getKey(items[i], i),
  })

  return (
    <div
      ref={parentRef}
      role="list"
      className={className}
      style={{ height: virtualizer.getTotalSize(), position: 'relative' }}
    >
      {virtualizer.getVirtualItems().map(row => (
        <div
          key={row.key}
          role={rowRole}
          data-index={row.index}
          ref={virtualizer.measureElement}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: '100%',
            transform: `translateY(${row.start - scrollMargin}px)`,
          }}
        >
          {renderItem(items[row.index], row.index)}
        </div>
      ))}
    </div>
  )
}
