import { sessionPortalContainer } from "@session/session-dom";

const pendingOpeners = new WeakMap<HTMLElement, HTMLButtonElement>();

export function requestProjectSidebarOpen(opener: HTMLButtonElement) {
  const root = opener.closest<HTMLElement>(".session-mode");
  if (root && !root.closest("[hidden], [inert]"))
    pendingOpeners.set(root, opener);
  window.dispatchEvent(new Event("session-open-projects"));
}

// The top navigation can receive input before the sidebar layout mounts.
export function takeProjectSidebarOpener() {
  const root = sessionPortalContainer();
  if (!root) return;
  const opener = pendingOpeners.get(root);
  pendingOpeners.delete(root);
  return opener?.isConnected ? opener : undefined;
}

export function cancelProjectSidebarOpen(opener: HTMLButtonElement) {
  const root = opener.closest<HTMLElement>(".session-mode");
  if (root && pendingOpeners.get(root) === opener) pendingOpeners.delete(root);
}
