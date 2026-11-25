import { ArrowDown } from "lucide-react";
import { useLayoutEffect, useRef, type MouseEventHandler } from "react";
import { Button } from "@session/components/ui/button";

interface ScrollToBottomButtonProps {
  onActivate: MouseEventHandler<HTMLButtonElement>;
  label: string;
  newMessagesAriaLabel?: string;
}

export function ScrollToBottomButton({
  onActivate,
  label,
  newMessagesAriaLabel,
}: ScrollToBottomButtonProps) {
  const ref = useRef<HTMLButtonElement>(null);
  const touchStart = useRef<{ pointerId: number; x: number; y: number } | null>(
    null,
  );
  const touchSequence = useRef(false);
  useLayoutEffect(() => {
    const button = ref.current;
    const container = button?.parentElement;
    const layout = container?.closest(
      ".session-agent-view, .session-side-chat, .session-subagent-dock",
    );
    const composer = layout?.querySelector(".session-composer-width");
    const cardList = container?.closest(".session-card-list");
    if (!button || !container || !layout || (!composer && !cardList)) return;

    let rail: Element | null = null;
    const positionButton = () => {
      const bounds = container.getBoundingClientRect();
      const listBounds = cardList?.getBoundingClientRect();
      const visibleTop = Math.max(bounds.top, listBounds?.top ?? bounds.top);
      const visibleBottom = Math.min(
        bounds.bottom,
        listBounds?.bottom ?? bounds.bottom,
      );
      if (visibleBottom <= visibleTop) {
        button.style.removeProperty("margin-bottom");
        button.removeAttribute("data-over-composer-rail");
        return;
      }

      const buttonBox = button.getBoundingClientRect();
      const inset = parseFloat(getComputedStyle(button).bottom);
      const defaultBottom = bounds.bottom - inset;
      // A card can extend under the composer when the keyboard shortens the list.
      const minimumBottom = Math.min(
        visibleTop + buttonBox.height,
        visibleBottom,
      );
      const anchorBottom = Math.max(minimumBottom, visibleBottom - inset);
      const railBox = rail?.getBoundingClientRect();
      const gap = 8;
      const overlaps =
        railBox?.height &&
        buttonBox.left < railBox.right &&
        buttonBox.right > railBox.left &&
        anchorBottom > railBox.top - gap &&
        anchorBottom - buttonBox.height < railBox.bottom + gap;
      const railLimit = overlaps ? railBox.top - gap : anchorBottom;
      const buttonBottom = Math.max(minimumBottom, railLimit);
      button.style.marginBottom = `${defaultBottom - buttonBottom}px`;
      button.toggleAttribute(
        "data-over-composer-rail",
        railLimit < minimumBottom,
      );
    };

    const resize = new ResizeObserver(positionButton);
    const observeRail = () => {
      const next = composer?.querySelector("[data-composer-rail]") ?? null;
      if (next === rail) return;
      if (rail) resize.unobserve(rail);
      rail = next;
      if (rail) resize.observe(rail);
      positionButton();
    };
    observeRail();
    resize.observe(button);
    resize.observe(container);
    if (composer) resize.observe(composer);
    if (cardList) resize.observe(cardList);
    const replacement = new MutationObserver(() => {
      if (!rail || !composer?.contains(rail)) observeRail();
    });
    if (composer)
      replacement.observe(composer, { childList: true, subtree: true });
    const paneMoved = (event: Event) => {
      if (event.target instanceof Element && event.target.contains(container))
        positionButton();
    };
    layout.addEventListener("scroll", paneMoved, true);
    return () => {
      layout.removeEventListener("scroll", paneMoved, true);
      replacement.disconnect();
      resize.disconnect();
    };
  }, []);

  return (
    <Button
      ref={ref}
      type="button"
      variant="outline"
      size="sm"
      onPointerDown={(event) => {
        touchSequence.current = event.pointerType === "touch";
        touchStart.current =
          touchSequence.current && event.isPrimary
            ? { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
            : null;
      }}
      onPointerMove={(event) => {
        const start = touchStart.current;
        if (
          start?.pointerId === event.pointerId &&
          Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8
        )
          touchStart.current = null;
      }}
      onPointerCancel={() => {
        touchStart.current = null;
      }}
      onContextMenu={() => {
        touchStart.current = null;
      }}
      onPointerUp={(event) => {
        if (touchStart.current?.pointerId !== event.pointerId) return;
        touchStart.current = null;
        const button = event.currentTarget;
        const target = button.ownerDocument.elementFromPoint(
          event.clientX,
          event.clientY,
        );
        // Browsers can suppress click when the tap interrupts a scrolling fling.
        if (button.contains(target)) onActivate(event);
      }}
      onClick={(event) => {
        if (event.detail !== 0 && touchSequence.current) {
          touchSequence.current = false;
          return;
        }
        onActivate(event);
      }}
      aria-label={newMessagesAriaLabel}
      data-new-messages={newMessagesAriaLabel !== undefined ? "" : undefined}
      className="codex-scroll-to-bottom absolute bottom-4 left-1/2 z-10 -translate-x-1/2 rounded-full shadow-md transition-colors pointer-coarse:min-h-11 data-[over-composer-rail]:z-30"
    >
      <ArrowDown aria-hidden="true" className="size-4" />
      <span>{label}</span>
    </Button>
  );
}
