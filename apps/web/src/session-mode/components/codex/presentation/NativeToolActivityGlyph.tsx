import { BookOpenText, CodeXml, ScanSearch } from "lucide-react";
import { useRef, type ReactNode } from "react";
import { useNativeActivityMotion } from "./useNativeActivityMotion";

const toolMotionIcons = {
  command: CodeXml,
  search: ScanSearch,
  read: BookOpenText,
};
export type ToolActivityMotion = keyof typeof toolMotionIcons;

export function NativeToolActivityGlyph({
  motion,
  active,
  children,
}: {
  motion: ToolActivityMotion;
  active: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const playing = useNativeActivityMotion(ref, active, true);
  const AlternateIcon = toolMotionIcons[motion];
  return (
    <span
      ref={ref}
      className="codex-tool-activity-glyph"
      aria-hidden="true"
      data-activity-motion={motion}
      data-playing={playing}
    >
      {children}
      <AlternateIcon className="codex-activity-icon codex-tool-activity-alternate" />
    </span>
  );
}
