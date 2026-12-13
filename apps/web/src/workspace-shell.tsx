import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { ComposerAccount } from "./composer-ui.js";
import "./workspace-shell.css";
const Sidebar = createContext<{
  target: HTMLElement | null;
  open: () => void;
  close: () => void;
} | null>(null);
export function SidebarContent({
  children,
  active = true,
}: {
  children: ReactNode;
  active?: boolean;
}) {
  const context = useContext(Sidebar);
  if (!context) return <>{children}</>;
  return active && context.target
    ? createPortal(children, context.target)
    : null;
}
export function useWorkspaceSidebar() {
  return useContext(Sidebar);
}
/** One sidebar; module lists remain owned by their existing components. */
export function WorkspaceShell({
  userId,
  page,
  navigation,
  footer,
  children,
}: {
  userId: string;
  page: string;
  navigation: ReactNode;
  footer: ReactNode;
  children: ReactNode;
}) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null),
    [width, setWidth] = useState(260),
    [closed, setClosed] = useState(() => window.innerWidth <= 720),
    [dragging, setDragging] = useState(false);
  const drag = useRef<{
    x: number;
    width: number;
    pointerId: number;
    latest: number;
  } | null>(null);
  const widthKey = `tongzhou-shell-width:v1:${userId}`,
    closedKey = `tongzhou-shell-closed:v1:${userId}`;
  const limit = (value: number) =>
    Math.round(Math.max(220, Math.min(360, window.innerWidth - 480, value)));
  useEffect(() => {
    try {
      const value = Number(localStorage.getItem(widthKey));
      if (value >= 220 && value <= 360) setWidth(limit(value));
      const saved = localStorage.getItem(closedKey);
      if (window.innerWidth > 720 && saved !== null) setClosed(saved === "1");
    } catch {}
  }, [widthKey, closedKey]);
  const persistWidth = (value: number) => {
    setWidth(value);
    try {
      localStorage.setItem(widthKey, String(value));
    } catch {}
  };
  const setHidden = (value: boolean) => {
    setClosed(value);
    if (window.innerWidth > 720)
      try {
        localStorage.setItem(closedKey, value ? "1" : "0");
      } catch {}
  };
  useEffect(() => {
    if (window.innerWidth <= 720)
      setClosed(!["friends", "messages", "connections"].includes(page));
  }, [page]);
  useEffect(() => {
    const resize = () => setWidth((w) => limit(w));
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  useEffect(() => {
    if (dragging) document.documentElement.dataset.paneDragging = "true";
    return () => {
      delete document.documentElement.dataset.paneDragging;
    };
  }, [dragging]);
  useEffect(() => {
    if (!dragging) return;
    const cancel = () => {
      if (drag.current) setWidth(drag.current.width);
      drag.current = null;
      setDragging(false);
    };
    window.addEventListener("blur", cancel);
    return () => window.removeEventListener("blur", cancel);
  }, [dragging]);
  return (
    <ComposerAccount.Provider value={userId}>
      <Sidebar.Provider
        value={{
          target,
          open: () => setHidden(false),
          close: () => {
            if (window.innerWidth <= 720) setHidden(true);
          },
        }}
      >
        <div
          className={`workspace-shell${closed ? " nav-closed" : ""}`}
          style={{ "--shell-sidebar-width": `${width}px` } as CSSProperties}
        >
          {!closed && (
            <button
              className="shell-scrim"
              aria-label="收起导航"
              onClick={() => setHidden(true)}
            />
          )}
          <aside
            className="shell-sidebar"
            aria-label="同舟导航"
            hidden={closed}
          >
            <header className="shell-brand">
              <strong>
                同舟<span>一起聊，一起做</span>
              </strong>
              <button
                className="icon-button"
                title="收起侧边栏"
                aria-label="收起侧边栏"
                onClick={() => setHidden(true)}
              >
                <PanelLeftClose size={18} />
              </button>
            </header>
            {navigation}
            <div className="shell-module-list" ref={setTarget} />
            <footer className="shell-account">{footer}</footer>
          </aside>
          {!closed && (
            <div
              className="shell-resizer"
              role="separator"
              tabIndex={0}
              aria-label="调整导航宽度"
              aria-orientation="vertical"
              aria-valuemin={220}
              aria-valuemax={360}
              aria-valuenow={width}
              title="拖动或方向键调宽；双击还原；Escape取消"
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.currentTarget.focus();
                event.currentTarget.setPointerCapture(event.pointerId);
                drag.current = {
                  x: event.clientX,
                  width,
                  pointerId: event.pointerId,
                  latest: width,
                };
                setDragging(true);
              }}
              onPointerMove={(event) => {
                const start = drag.current;
                if (start?.pointerId === event.pointerId) {
                  start.latest = limit(start.width + event.clientX - start.x);
                  setWidth(start.latest);
                }
              }}
              onPointerUp={(event) => {
                if (drag.current?.pointerId !== event.pointerId) return;
                const finalWidth = drag.current.latest;
                drag.current = null;
                setDragging(false);
                persistWidth(finalWidth);
                if (event.currentTarget.hasPointerCapture(event.pointerId))
                  event.currentTarget.releasePointerCapture(event.pointerId);
              }}
              onPointerCancel={() => {
                if (drag.current) setWidth(drag.current.width);
                drag.current = null;
                setDragging(false);
              }}
              onLostPointerCapture={() => {
                if (drag.current) setWidth(drag.current.width);
                drag.current = null;
                setDragging(false);
              }}
              onDoubleClick={() => persistWidth(260)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && drag.current) {
                  setWidth(drag.current.width);
                  drag.current = null;
                  setDragging(false);
                  event.preventDefault();
                } else if (["ArrowLeft", "ArrowRight"].includes(event.key)) {
                  event.preventDefault();
                  persistWidth(
                    limit(width + (event.key === "ArrowRight" ? 16 : -16)),
                  );
                } else if (event.key === "Home") {
                  event.preventDefault();
                  persistWidth(260);
                }
              }}
            />
          )}
          <div className="shell-content">
            {closed && (
              <button
                className="shell-open icon-button"
                aria-label="展开侧边栏"
                title="展开侧边栏"
                onClick={() => setHidden(false)}
              >
                <PanelLeftOpen size={18} />
              </button>
            )}
            {children}
          </div>
        </div>
      </Sidebar.Provider>
    </ComposerAccount.Provider>
  );
}
