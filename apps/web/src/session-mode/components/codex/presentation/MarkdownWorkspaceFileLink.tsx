import type { ComponentPropsWithoutRef, SyntheticEvent } from "react";
import { openWorkspaceFileReference } from "@session/services/openWorkspaceFileReference";
import { parseFileReference, type FileReference } from "./fileReference";

const filePrefix = "#codex-file=";

/** Keep local references out of browser navigation, even before the owner loads. */
export function markdownFileHref(href: string): string {
  return !href.trimStart().startsWith("//") && parseFileReference(href, "/")
    ? filePrefix + encodeURIComponent(href)
    : href;
}

export function markdownFileReference(
  href: string | undefined,
  cwd?: string | null,
): FileReference | null {
  if (!href?.startsWith(filePrefix)) return null;
  try {
    const source = decodeURIComponent(href.slice(filePrefix.length));
    if (source.trimStart().startsWith("//")) return null;
    return (
      parseFileReference(source, cwd) ??
      (!cwd && parseFileReference(source, "/") ? { path: source } : null)
    );
  } catch {
    return null;
  }
}

export function MarkdownWorkspaceFileLink({
  file,
  cwd,
  ...props
}: ComponentPropsWithoutRef<"a"> & {
  file: FileReference;
  cwd?: string | null;
}) {
  const open = (event: SyntheticEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    event.stopPropagation();
    void openWorkspaceFileReference(file, cwd);
  };
  return (
    <a
      {...props}
      title={file.path}
      target={undefined}
      onClick={open}
      onKeyDown={(event) => {
        if (event.key === " " && !event.repeat) open(event);
      }}
      onAuxClick={(event) => {
        if (event.button === 1) open(event);
      }}
    />
  );
}
