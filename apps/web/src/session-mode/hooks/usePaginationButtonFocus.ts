import { useLayoutEffect, useRef, useState } from "react";

/** Give a pager one layout commit to transfer focus before it disappears. */
export function usePaginationButtonFocus(
  hasMore: boolean,
  focusAfterRemoval: () => void,
) {
  const ref = useRef<HTMLButtonElement>(null);
  const [hadMore, setHadMore] = useState(hasMore);

  useLayoutEffect(() => {
    if (hasMore === hadMore) return;
    const button = ref.current;
    // The reader may have moved focus while waiting for the page.
    if (!hasMore && button && button.ownerDocument.activeElement === button)
      focusAfterRemoval();
    setHadMore(hasMore);
  }, [hasMore, hadMore, focusAfterRemoval]);

  return { mounted: hasMore || hadMore, ref };
}
