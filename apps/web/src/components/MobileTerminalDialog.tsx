import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";

export function MobileTerminalDialog({
  title,
  drawer = false,
  onClose,
  children,
}: {
  title: string;
  drawer?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      aria-labelledby={titleId}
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
        <strong id={titleId}>{title}</strong>
        <button
          aria-label={drawer ? "关闭会话列表" : `关闭${title}`}
          className="phone-terminal-icon"
          onClick={onClose}
          type="button"
        >
          <X size={20} aria-hidden />
        </button>
      </div>
      {children}
    </dialog>
  );
}
