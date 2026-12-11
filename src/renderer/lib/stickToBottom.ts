import { useCallback, useEffect, useRef, type RefObject } from 'react'

/** How close to the bottom still counts as "following along". */
const SLACK = 48

/**
 * Keeps a scrolling log pinned to its newest line — while, and only while, the
 * reader is already there.
 *
 * The views used to decide after each update, by measuring how far from the
 * bottom they now were. A large chunk of output (a long tool result, a whole
 * paragraph arriving at once) grew the content past the threshold before the
 * check ran, and following stopped; the code view went the other way and
 * jumped to the bottom on every update, out from under whatever was being
 * read. Here the decision is made from the reader's own scrolling, and the
 * content's size changes — whatever caused them, including markdown that
 * re-renders on a timer — keep the pinned view at the bottom.
 *
 * `follow()` re-pins, for the moments the reader obviously wants the end: they
 * just sent something, or switched to another conversation.
 */
export function useStickToBottom(
  scrollRef: RefObject<HTMLElement | null>,
  contentRef: RefObject<HTMLElement | null>
): { follow: () => void } {
  const pinned = useRef(true)
  const attached = useRef<{ scroller: HTMLElement; content: HTMLElement; detach: () => void } | null>(null)

  // Runs after every render but only re-attaches when the elements change —
  // the log can mount later than the view (an empty state comes first).
  useEffect(() => {
    const scroller = scrollRef.current
    const content = contentRef.current
    const current = attached.current
    if (current && current.scroller === scroller && current.content === content) return
    current?.detach()
    attached.current = null
    if (!scroller || !content) return
    const onScroll = (): void => {
      pinned.current = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= SLACK
    }
    const observer = new ResizeObserver(() => {
      if (pinned.current) scroller.scrollTop = scroller.scrollHeight
    })
    scroller.addEventListener('scroll', onScroll, { passive: true })
    observer.observe(content)
    pinned.current = true
    scroller.scrollTop = scroller.scrollHeight
    attached.current = {
      scroller,
      content,
      detach: () => {
        scroller.removeEventListener('scroll', onScroll)
        observer.disconnect()
      }
    }
  })

  useEffect(() => () => attached.current?.detach(), [])

  const follow = useCallback(() => {
    pinned.current = true
    const scroller = scrollRef.current
    if (scroller) scroller.scrollTop = scroller.scrollHeight
  }, [scrollRef])

  return { follow }
}
