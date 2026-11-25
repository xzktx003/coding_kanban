import { useEffect, useState, type RefObject } from "react";
import { useAgentInteractionVisible } from "@session/session-dom";

/** Visibility gates presentation only, including when a transcript stays mounted. */
export function useNativeActivityMotion(
  ref: RefObject<HTMLElement | null>,
  enabled: boolean,
  requireFocus = false,
) {
  const agentVisible = useAgentInteractionVisible();
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const node = ref.current;
    const doc = node?.ownerDocument;
    const win = doc?.defaultView;
    if (!enabled || !agentVisible || !node || !doc || !win) {
      setVisible(false);
      return;
    }
    const reduce = win.matchMedia?.("(prefers-reduced-motion: reduce)");
    let intersecting = typeof IntersectionObserver !== "function";
    const update = () =>
      setVisible(
        intersecting &&
          !doc.hidden &&
          !node.closest("[hidden], [inert]") &&
          !reduce?.matches &&
          (!requireFocus || doc.hasFocus()),
      );
    const observer = intersecting
      ? undefined
      : new IntersectionObserver(([entry]) => {
          intersecting = !!entry?.isIntersecting;
          update();
        });
    observer?.observe(node);
    doc.addEventListener("visibilitychange", update);
    reduce?.addEventListener?.("change", update);
    if (requireFocus) {
      win.addEventListener("focus", update);
      win.addEventListener("blur", update);
    }
    update();
    return () => {
      observer?.disconnect();
      doc.removeEventListener("visibilitychange", update);
      reduce?.removeEventListener?.("change", update);
      if (requireFocus) {
        win.removeEventListener("focus", update);
        win.removeEventListener("blur", update);
      }
    };
  }, [agentVisible, enabled, ref, requireFocus]);
  return agentVisible && enabled && visible;
}
