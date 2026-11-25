import { useEffect, useRef, type ReactNode } from "react";
import { useNativeActivityMotion } from "./useNativeActivityMotion";

export function NativeCadencedShimmer({
  children,
  startWithSweep = false,
  onSweepChange,
}: {
  children: ReactNode;
  startWithSweep?: boolean;
  onSweepChange?: (sweeping: boolean) => void;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const enabled = useNativeActivityMotion(ref, true);
  useEffect(() => {
    const element = ref.current;
    if (!element || !enabled) return;
    let next: ReturnType<typeof setTimeout> | undefined;
    let finish: ReturnType<typeof setTimeout> | undefined;
    const end = () => {
      element.classList.remove("is-sweeping");
      finish = undefined;
      onSweepChange?.(false);
    };
    const sweep = () => {
      element.classList.add("is-sweeping");
      onSweepChange?.(true);
      finish = setTimeout(end, 1000);
      next = setTimeout(sweep, 4000);
    };
    if (startWithSweep) sweep();
    else next = setTimeout(sweep, 600);
    return () => {
      clearTimeout(next);
      if (finish !== undefined) {
        clearTimeout(finish);
        end();
      }
    };
  }, [enabled, onSweepChange, startWithSweep]);
  return (
    <span ref={ref} className="codex-cadenced-shimmer">
      {children}
      <span aria-hidden="true" className="codex-cadenced-sweep">
        <span className="codex-cadenced-highlight">{children}</span>
      </span>
    </span>
  );
}
