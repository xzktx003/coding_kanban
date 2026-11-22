import { useLayoutEffect, useRef, useState } from "react";

import { resolveMobileTerminalLayout } from "./mobile-terminal-layout";

type SegmentedWindow = Window & {
  viewport?: { segments?: readonly DOMRect[] | null };
};

const SIDEBAR_KEY = "coding-kanban:mobile-terminal-sidebar";

export function useMobileTerminalLayout(active = true) {
  const pageRef = useRef<HTMLElement>(null);
  const readLayout = () =>
    resolveMobileTerminalLayout(
      typeof window === "undefined" ? 0 : window.innerWidth,
      typeof window === "undefined"
        ? []
        : ((window as SegmentedWindow).viewport?.segments ?? []),
    );
  const [layout, setLayout] = useState(readLayout);
  const [sidePreference, setSidePreference] = useState(() => {
    try {
      return window.localStorage.getItem(SIDEBAR_KEY) !== "closed";
    } catch {
      return true;
    }
  });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  useLayoutEffect(() => {
    if (!active) {
      setDrawerOpen(false);
      setKeyboardOpen(false);
      return;
    }
    document.documentElement.classList.add(
      "mobile-terminal-route",
      "narrow-mobile-terminal-route",
    );
    document.body.classList.add(
      "mobile-terminal-route",
      "narrow-mobile-terminal-route",
    );
    const page = pageRef.current!;
    const viewport = window.visualViewport;
    const segmentQueries = [
      window.matchMedia("(horizontal-viewport-segments: 2)"),
      window.matchMedia("(vertical-viewport-segments: 2)"),
    ];
    let previousLayout = "";
    let viewportWidth = window.innerWidth;
    let fullHeight = window.innerHeight;
    const sync = () => {
      const height = Math.min(
        window.innerHeight,
        viewport?.height ?? window.innerHeight,
      );
      if (viewportWidth !== window.innerWidth) {
        viewportWidth = window.innerWidth;
        fullHeight = window.innerHeight;
      }
      const unzoomed = !viewport || Math.abs(viewport.scale - 1) < 0.01;
      const editing =
        page.contains(document.activeElement) &&
        document.activeElement?.matches(".mobile-agent-composer-input");
      if (unzoomed)
        fullHeight = editing
          ? Math.max(height, fullHeight)
          : window.innerHeight;
      setKeyboardOpen(
        Boolean(editing && unzoomed && fullHeight - height > 120),
      );

      const nextLayout = readLayout();
      const serialized = JSON.stringify(nextLayout);
      if (serialized !== previousLayout) {
        if (previousLayout) setDrawerOpen(false);
        previousLayout = serialized;
        setLayout(nextLayout);
      }
    };
    // Focusout fires before activeElement has settled on WebKit.
    const syncAfterFocus = () => queueMicrotask(sync);
    sync();
    page.addEventListener("focusin", syncAfterFocus);
    page.addEventListener("focusout", syncAfterFocus);
    window.addEventListener("resize", sync);
    viewport?.addEventListener("resize", sync);
    viewport?.addEventListener("scroll", sync);
    for (const query of segmentQueries) query.addEventListener("change", sync);
    return () => {
      page.removeEventListener("focusin", syncAfterFocus);
      page.removeEventListener("focusout", syncAfterFocus);
      window.removeEventListener("resize", sync);
      viewport?.removeEventListener("resize", sync);
      viewport?.removeEventListener("scroll", sync);
      for (const query of segmentQueries)
        query.removeEventListener("change", sync);
      document.documentElement.classList.remove(
        "mobile-terminal-route",
        "narrow-mobile-terminal-route",
      );
      document.body.classList.remove(
        "mobile-terminal-route",
        "narrow-mobile-terminal-route",
      );
    };
  }, [active]);

  const toggle = () => {
    if (layout.dockable) {
      const open = !sidePreference;
      setSidePreference(open);
      try {
        window.localStorage.setItem(SIDEBAR_KEY, open ? "open" : "closed");
      } catch {
        // Keep the current tab's preference when storage is unavailable.
      }
    } else {
      setDrawerOpen((open) => !open);
    }
  };

  return {
    pageRef,
    layout,
    keyboardOpen,
    sidebarOpen: layout.dockable ? sidePreference : drawerOpen,
    closeDrawer: () => setDrawerOpen(false),
    toggle,
  };
}
