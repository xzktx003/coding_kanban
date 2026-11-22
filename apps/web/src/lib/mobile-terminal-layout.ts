const SIDEBAR_WIDTH = 224;
const MIN_TERMINAL_WIDTH = 416;

type Segment = Pick<
  DOMRectReadOnly,
  "left" | "right" | "top" | "bottom" | "width" | "height"
>;

export function resolveMobileTerminalLayout(
  width: number,
  segments: readonly Segment[] = [],
) {
  const [left, right] = [...segments].sort((a, b) => a.left - b.left);
  const dockable = width >= SIDEBAR_WIDTH + MIN_TERMINAL_WIDTH;
  if (!left || !right) {
    return {
      dockable,
      sidebarWidth: SIDEBAR_WIDTH,
      gap: 0,
      frame: null,
      terminal: null,
    };
  }

  if (
    segments.length === 2 &&
    left.right <= right.left &&
    left.top === right.top &&
    left.bottom === right.bottom &&
    left.width >= SIDEBAR_WIDTH &&
    right.width >= MIN_TERMINAL_WIDTH
  ) {
    return {
      dockable: true,
      sidebarWidth: left.width,
      gap: right.left - left.right,
      frame: {
        left: left.left,
        right: right.right,
        width: right.right - left.left,
        top: left.top,
        bottom: left.bottom,
        height: left.height,
      },
      terminal: right,
    };
  }

  const largest = segments.reduce((a, b) =>
    a.width * a.height >= b.width * b.height ? a : b,
  );
  return {
    dockable: false,
    sidebarWidth: SIDEBAR_WIDTH,
    gap: 0,
    frame: largest,
    terminal: largest,
  };
}
