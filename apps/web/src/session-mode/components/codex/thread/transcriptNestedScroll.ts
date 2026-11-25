/** Leave the transcript's reading position alone while a child owns the input. */
export function nestedScrollerOwnsInput(
  event: Event,
  viewport: HTMLElement,
  direction: "up" | "down",
): boolean {
  const view = viewport.ownerDocument.defaultView;
  if (!view) return false;
  for (const target of event.composedPath()) {
    if (target === viewport) break;
    if (!(target instanceof view.HTMLElement)) continue;
    const style = view.getComputedStyle(target);
    const scrollable =
      style.overflowY === "auto" || style.overflowY === "scroll";
    if (!scrollable && style.overflowY !== "hidden") continue;
    if (
      style.overscrollBehaviorY === "contain" ||
      style.overscrollBehaviorY === "none"
    )
      return true;
    if (!scrollable) continue;
    const range = target.scrollHeight - target.clientHeight;
    if (range <= 0) continue;
    // Shell output starts at the bottom of a column-reverse scroller.
    const reversed =
      (style.display === "flex" || style.display === "inline-flex") &&
      style.flexDirection === "column-reverse";
    const end = reversed ? 0 : range;
    if (
      direction === "up"
        ? target.scrollTop > end - range
        : target.scrollTop < end
    )
      return true;
  }
  return false;
}
