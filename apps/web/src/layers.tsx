import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

/** Native top-layer surfaces escape pane overflow and stacking contexts. */
export function Popover({
  open,
  onClose,
  anchor,
  label,
  children,
  className = "",
}: {
  open: boolean;
  onClose: () => void;
  anchor: RefObject<HTMLElement | null>;
  label: string;
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const node = ref.current;
    if (!open || !node) return;
    const position = () => {
      const target = anchor.current?.getBoundingClientRect();
      if (!target) return;
      const margin = 12,
        width = node.getBoundingClientRect().width;
      node.style.left = `${Math.max(margin, Math.min(target.left, window.innerWidth - width - margin))}px`;
      const height = node.getBoundingClientRect().height;
      node.style.top = `${Math.max(
        margin,
        target.top >= height + margin
          ? target.top - height - 8
          : Math.min(target.bottom + 8, window.innerHeight - height - margin),
      )}px`;
    };
    node.showPopover();
    position();
    const onToggle = () => {
      if (!node.matches(":popover-open")) close.current();
    };
    node.addEventListener("toggle", onToggle);
    const resize = new ResizeObserver(position);
    resize.observe(node);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      node.removeEventListener("toggle", onToggle);
      resize.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      if (node.matches(":popover-open")) node.hidePopover();
    };
  }, [open, anchor]);
  return open
    ? createPortal(
        <div
          ref={ref}
          popover="auto"
          role="region"
          aria-label={label}
          className={`top-layer-popover ${className}`}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              close.current();
              anchor.current?.focus();
            }
          }}
        >
          {children}
        </div>,
        document.body,
      )
    : null;
}

export function ModalPanel({
  label,
  onClose,
  children,
  className = "",
}: {
  label: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.showModal();
    return () => {
      ref.current?.close();
      previous?.focus();
    };
  }, []);
  return createPortal(
    <dialog
      ref={ref}
      className={`project-info-modal ${className}`}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        close.current();
      }}
      onClick={(e) => {
        if (e.target !== e.currentTarget) return;
        const r = e.currentTarget.getBoundingClientRect();
        if (
          e.clientX < r.left ||
          e.clientX > r.right ||
          e.clientY < r.top ||
          e.clientY > r.bottom
        )
          close.current();
      }}
    >
      <aside className="project-drawer" aria-label={label}>
        {children}
      </aside>
    </dialog>,
    document.body,
  );
}
