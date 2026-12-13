import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEventHandler,
  type FormEventHandler,
  type ReactNode,
  type TextareaHTMLAttributes,
} from "react";
import "./ui-refinement.css";

export const ComposerAccount = createContext("");
const Sizing = createContext<{ height?: number; maximum: number }>({
  maximum: 240,
});
export function composerHeightLimit(area: number, chrome: number) {
  return Math.max(
    40,
    Math.min(
      480,
      Math.floor(area / 2 - chrome),
      Math.floor(area - 220 - chrome),
    ),
  );
}
const finiteHeight = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= 40 &&
  value <= 1200;
/** Presentation and height preferences only. Drafts, uploads and sends stay with each caller. */
export function ComposerFrame({
  children,
  className = "",
  as = "form",
  onSubmit,
  onDrop,
  onDragOver,
  entry,
}: {
  children: ReactNode;
  className?: string;
  as?: "form" | "div";
  onSubmit?: FormEventHandler<HTMLFormElement>;
  onDrop?: DragEventHandler<HTMLFormElement>;
  onDragOver?: DragEventHandler<HTMLFormElement>;
  entry?: string;
}) {
  const account = useContext(ComposerAccount),
    kind =
      entry ??
      (className.includes("work-chat")
        ? "work"
        : className.includes("shared")
          ? "project"
          : className.includes("social")
            ? "social"
            : "personal");
  const key = account ? `tongzhou-composer-height:v1:${account}:${kind}` : "";
  const [saved, setSaved] = useState<{ key: string; height?: number }>({ key }),
    [maximum, setMaximum] = useState(240),
    [dragging, setDragging] = useState(false);
  const root = useRef<HTMLElement | null>(null),
    drag = useRef<{
      y: number;
      height: number;
      original?: number;
      pointerId: number;
      latest: number;
    } | null>(null);
  const height = saved.key === key ? saved.height : undefined;
  useLayoutEffect(() => {
    let value;
    try {
      value = key ? JSON.parse(localStorage.getItem(key) ?? "null") : null;
    } catch {}
    setSaved({ key, height: finiteHeight(value) ? value : undefined });
  }, [key]);
  const save = (value?: number) => {
    setSaved({ key, height: value });
    try {
      if (key) {
        if (value === undefined) localStorage.removeItem(key);
        else localStorage.setItem(key, String(value));
      }
    } catch {
      /* preference storage failure must not affect a draft */
    }
  };
  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    const area =
      node.closest(
        ".conversation-panel,.ai-work-conversation,.social-chat-pane",
      ) ?? node.parentElement;
    if (!area) return;
    const measure = () => {
      const input = node.querySelector("textarea[data-composer-input]");
      if (!input) return;
      const chrome =
        node.getBoundingClientRect().height -
        input.getBoundingClientRect().height;
      setMaximum(
        composerHeightLimit(
          area.getBoundingClientRect().height,
          Math.max(64, chrome),
        ),
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (dragging) document.documentElement.dataset.composerDragging = "true";
    return () => {
      delete document.documentElement.dataset.composerDragging;
    };
  }, [dragging]);
  useEffect(
    () => () => {
      drag.current = null;
    },
    [key],
  );
  useEffect(() => {
    if (!dragging) return;
    const cancel = () => {
      if (drag.current) save(drag.current.original);
      drag.current = null;
      setDragging(false);
    };
    window.addEventListener("blur", cancel);
    return () => window.removeEventListener("blur", cancel);
  }, [dragging, key]);
  const current =
    height === undefined ? undefined : Math.max(40, Math.min(maximum, height));
  const handle = (
    <div
      className="composer-resize-handle"
      role="separator"
      tabIndex={0}
      aria-label="调整输入框高度"
      aria-orientation="horizontal"
      aria-valuemin={40}
      aria-valuemax={maximum}
      aria-valuenow={Math.round(current ?? 40)}
      aria-valuetext={
        current === undefined ? "自动随文字增高" : `${Math.round(current)}像素`
      }
      title="上下拖动或方向键调整；双击恢复自动高度，Escape取消拖动"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        const input = root.current?.querySelector(
          "textarea[data-composer-input]",
        );
        if (!input) return;
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          y: event.clientY,
          height: input.getBoundingClientRect().height,
          original: height,
          pointerId: event.pointerId,
          latest: input.getBoundingClientRect().height,
        };
        setDragging(true);
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start?.pointerId !== event.pointerId) return;
        start.latest = Math.max(
          40,
          Math.min(maximum, start.height + start.y - event.clientY),
        );
        setSaved({ key, height: start.latest });
      }}
      onPointerUp={(event) => {
        if (drag.current?.pointerId !== event.pointerId) return;
        const finalHeight = drag.current.latest;
        drag.current = null;
        setDragging(false);
        save(finalHeight);
        if (event.currentTarget.hasPointerCapture(event.pointerId))
          event.currentTarget.releasePointerCapture(event.pointerId);
      }}
      onPointerCancel={() => {
        if (drag.current) save(drag.current.original);
        drag.current = null;
        setDragging(false);
      }}
      onLostPointerCapture={() => {
        if (drag.current) save(drag.current.original);
        drag.current = null;
        setDragging(false);
      }}
      onDoubleClick={() => save(undefined)}
      onKeyDown={(event) => {
        if (event.key === "Escape" && drag.current) {
          event.preventDefault();
          save(drag.current.original);
          drag.current = null;
          setDragging(false);
          return;
        }
        if (event.key === "Home") {
          event.preventDefault();
          save(undefined);
        } else if (["ArrowUp", "ArrowDown"].includes(event.key)) {
          event.preventDefault();
          save(
            Math.max(
              40,
              Math.min(
                maximum,
                (current ??
                  root.current
                    ?.querySelector("textarea")
                    ?.getBoundingClientRect().height ??
                  64) + (event.key === "ArrowUp" ? 16 : -16),
              ),
            ),
          );
        }
      }}
    >
      <span />
    </div>
  );
  const content = (
      <Sizing.Provider value={{ height: current, maximum }}>
        {handle}
        {children}
      </Sizing.Provider>
    ),
    classes = `composer-surface ${className}`;
  return as === "form" ? (
    <form
      ref={(node) => {
        root.current = node;
      }}
      className={classes}
      onSubmit={onSubmit}
      onDrop={onDrop}
      onDragOver={onDragOver}
    >
      {content}
    </form>
  ) : (
    <div
      ref={(node) => {
        root.current = node;
      }}
      className={classes}
    >
      {content}
    </div>
  );
}

/** Native input preserves IME, selection, form and existing caller behaviour. */
export const ComposerInput = forwardRef<
  HTMLTextAreaElement,
  TextareaHTMLAttributes<HTMLTextAreaElement>
>(function ComposerInput(props, forwarded) {
  const input = useRef<HTMLTextAreaElement | null>(null),
    composing = useRef(false),
    sizing = useContext(Sizing);
  const connect = useCallback(
    (node: HTMLTextAreaElement | null) => {
      input.current = node;
      if (typeof forwarded === "function") forwarded(node);
      else if (forwarded) forwarded.current = node;
    },
    [forwarded],
  );
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${sizing.height ?? Math.min(node.scrollHeight, sizing.maximum, 160)}px`;
  }, [props.value, sizing.height, sizing.maximum]);
  return (
    <textarea
      {...props}
      data-composer-input="true"
      ref={connect}
      onCompositionStart={(event) => {
        composing.current = true;
        props.onCompositionStart?.(event);
      }}
      onCompositionEnd={(event) => {
        composing.current = false;
        props.onCompositionEnd?.(event);
      }}
      onKeyDown={(event) => {
        if (
          composing.current ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229
        )
          return;
        props.onKeyDown?.(event);
      }}
    />
  );
});
