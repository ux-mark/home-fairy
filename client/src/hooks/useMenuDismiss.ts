import { useEffect, type RefObject } from 'react'

/**
 * Closes an open menu when the person presses outside it (and outside the
 * button that opened it), moves focus out of it, or presses Escape — which
 * also hands focus back to the button.
 *
 * Replaces closing on the button's blur after a timer: Safari does not focus
 * a button when it is clicked, so that blur never came there and the menu
 * stayed open; and a timer still running from the last choice could close the
 * menu the person had just opened again.
 */
export function useMenuDismiss(
  open: boolean,
  close: () => void,
  button: RefObject<HTMLElement | null>,
  menu: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!open) return
    const inside = (target: EventTarget | null) =>
      target instanceof Node &&
      (!!button.current?.contains(target) || !!menu.current?.contains(target))

    const onPointerDown = (e: PointerEvent) => {
      if (!inside(e.target)) close()
    }
    const onFocusIn = (e: FocusEvent) => {
      if (!inside(e.target)) close()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      close()
      button.current?.focus()
    }

    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, close, button, menu])
}
