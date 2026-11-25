import type { ReadingPosition } from "@session/services/sessionTranscriptCache";

export function followingWouldHideFocus(element: HTMLElement, nextTop?: number) {
  const focused = element.ownerDocument.activeElement;
  if (
    !focused ||
    focused === element ||
    !element.contains(focused) ||
    !focused.matches(":focus-visible")
  )
    return false;

  const bottom = nextTop ?? element.scrollHeight - element.clientHeight;
  const move = bottom - element.scrollTop;
  if (move <= 1) return false;

  const viewport = element.getBoundingClientRect();
  const list = element.closest(".session-card-list")?.getBoundingClientRect();
  const visibleTop = Math.max(0, viewport.top, list?.top ?? viewport.top);
  const visibleBottom = Math.min(
    viewport.top + element.clientHeight,
    list?.bottom ?? viewport.bottom,
    element.ownerDocument.documentElement.clientHeight,
  );
  const bounds = focused.getBoundingClientRect();
  return (
    visibleBottom > visibleTop &&
    bounds.height > 0 &&
    bounds.bottom > visibleTop &&
    bounds.top < visibleBottom &&
    bounds.bottom - move <= visibleTop
  );
}

/** Capture one reading point; positions within messages use physical row boxes. */
export function captureTranscriptReadingPosition(
  element: HTMLElement,
  atBottom: boolean,
  previous?: ReadingPosition,
): ReadingPosition | undefined {
  // Following latest is authoritative even while rows leave the layout. A row
  // anchor is needed only after the user detaches from that position.
  if (atBottom)
    return {
      atBottom: true,
      offset: 0,
      // Latest restoration follows the current range, never this old offset.
      scrollTop: 0,
      format: "row",
    };
  const top = element.getBoundingClientRect().top;
  const bottom = top + element.clientHeight;
  for (const node of element.querySelectorAll<HTMLElement>(
    "[data-codex-row]",
  )) {
    const rect = node.getBoundingClientRect();
    if (rect.bottom > top && rect.top < bottom)
      return {
        atBottom: false,
        anchor: node.dataset.codexRow ?? previous?.anchor,
        offset: top - rect.top,
        scrollTop: element.scrollTop,
        format: "row",
      };
  }
}
