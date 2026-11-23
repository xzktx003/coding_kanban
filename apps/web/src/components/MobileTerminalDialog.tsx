import { useLayoutEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";

export function MobileTerminalDialog({
  title,
  drawer = false,
  headerContent,
  onClose,
  children,
}: {
  title: string;
  drawer?: boolean;
  headerContent?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    if (drawer) closeButton.current?.focus({ preventScroll: true });
    return () => dialog.close();
  }, [drawer]);

  return (
    <dialog
      aria-label={title}
      className={
        drawer
          ? "phone-terminal-dialog phone-terminal-dialog--drawer"
          : "phone-terminal-dialog"
      }
      ref={dialogRef}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < rect.left ||
          event.clientX >= rect.right ||
          event.clientY < rect.top ||
          event.clientY >= rect.bottom
        ) {
          onClose();
        }
      }}
    >
      <div className="phone-terminal-panel-header">
        {headerContent ?? <strong>{title}</strong>}
        <button
          aria-label={drawer ? "关闭会话列表" : `关闭${title}`}
          className="phone-terminal-icon"
          onClick={onClose}
          ref={closeButton}
          type="button"
        >
          <X size={20} aria-hidden />
        </button>
      </div>
      {children}
    </dialog>
  );
}
