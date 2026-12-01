"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  AnimatedSidebarProvider,
  type AnimatedSidebarProviderProps,
  useAnimatedSidebar,
  AnimatedSidebarTrigger,
} from "@/components/motion/animated-sidebar";
import { cn } from "@/lib/utils";

const MIN_DOCKED_WIDTH = 600;
const DEFAULT_SIDEBAR_WIDTH_PX = 272;
const MIN_SIDEBAR_WIDTH_PX = 216;
const MAX_SIDEBAR_WIDTH_PX = 460;
const SIDEBAR_WIDTH_STORAGE_KEY = "toolplane:chat-sidebar-width";

function clampSidebarWidth(width: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(width)));
}

function parseInitialWidthPx(sidebarWidth: string | undefined): number {
  if (!sidebarWidth) return DEFAULT_SIDEBAR_WIDTH_PX;
  const trimmed = sidebarWidth.trim();
  if (trimmed.endsWith("rem")) {
    const num = Number.parseFloat(trimmed);
    if (Number.isFinite(num) && num > 0) return Math.round(num * 16);
  }
  if (trimmed.endsWith("px")) {
    const num = Number.parseFloat(trimmed);
    if (Number.isFinite(num) && num > 0) return Math.round(num);
  }
  return DEFAULT_SIDEBAR_WIDTH_PX;
}

type ChatAppResizeContextValue = {
  widthPx: number;
  defaultWidthPx: number;
  minWidthPx: number;
  maxWidthPx: number;
  setLiveWidthPx: (next: number) => void;
  commitWidthPx: (next: number) => void;
};

const ChatAppResizeContext = createContext<ChatAppResizeContextValue | null>(
  null,
);

export interface ChatAppProps extends AnimatedSidebarProviderProps {
  sidebarWidth?: string;
  collapseSidebarBelow?: number;
  storageKey?: string;
  minSidebarWidthPx?: number;
  maxSidebarWidthPx?: number;
}

function ShellFit({ minWidth }: { minWidth: number }) {
  const { open, setOpen } = useAnimatedSidebar();
  const markerRef = useRef<HTMLDivElement>(null);
  const narrowRef = useRef<boolean | null>(null);
  const openRef = useRef(open);
  useEffect(() => {
    openRef.current = open;
  }, [open]);

  useEffect(() => {
    const shell = markerRef.current?.parentElement;
    if (!shell) return;
    const observer = new ResizeObserver(([entry]) => {
      const narrow = entry.contentRect.width < minWidth;
      if (narrowRef.current === narrow) return;
      const first = narrowRef.current === null;
      narrowRef.current = narrow;
      if (first && !narrow) return;
      const wanted = !narrow;
      if (openRef.current !== wanted) setOpen(wanted);
    });
    observer.observe(shell);
    return () => observer.disconnect();
  }, [minWidth, setOpen]);

  return <div ref={markerRef} className="hidden" />;
}

export function ChatApp({
  children,
  className,
  sidebarWidth = "17rem",
  collapseSidebarBelow = MIN_DOCKED_WIDTH,
  storageKey = SIDEBAR_WIDTH_STORAGE_KEY,
  minSidebarWidthPx = MIN_SIDEBAR_WIDTH_PX,
  maxSidebarWidthPx = MAX_SIDEBAR_WIDTH_PX,
  style,
  ...props
}: ChatAppProps) {
  const defaultWidthPx = clampSidebarWidth(
    parseInitialWidthPx(sidebarWidth),
    minSidebarWidthPx,
    maxSidebarWidthPx,
  );
  const [widthPx, setWidthPx] = useState(defaultWidthPx);

  useEffect(() => {
    try {
      const saved = Number(localStorage.getItem(storageKey));
      if (Number.isFinite(saved) && saved > 0) {
        setWidthPx(
          clampSidebarWidth(saved, minSidebarWidthPx, maxSidebarWidthPx),
        );
      }
    } catch {
      /* Ignore restricted browser storage. */
    }
  }, [storageKey, minSidebarWidthPx, maxSidebarWidthPx]);

  const setLiveWidthPx = useCallback(
    (next: number) => {
      setWidthPx(clampSidebarWidth(next, minSidebarWidthPx, maxSidebarWidthPx));
    },
    [minSidebarWidthPx, maxSidebarWidthPx],
  );

  const commitWidthPx = useCallback(
    (next: number) => {
      const clamped = clampSidebarWidth(
        next,
        minSidebarWidthPx,
        maxSidebarWidthPx,
      );
      setWidthPx(clamped);
      try {
        localStorage.setItem(storageKey, String(clamped));
      } catch {
        /* Ignore restricted browser storage. */
      }
    },
    [storageKey, minSidebarWidthPx, maxSidebarWidthPx],
  );

  const resizeContextValue = useMemo<ChatAppResizeContextValue>(
    () => ({
      widthPx,
      defaultWidthPx,
      minWidthPx: minSidebarWidthPx,
      maxWidthPx: maxSidebarWidthPx,
      setLiveWidthPx,
      commitWidthPx,
    }),
    [
      widthPx,
      defaultWidthPx,
      minSidebarWidthPx,
      maxSidebarWidthPx,
      setLiveWidthPx,
      commitWidthPx,
    ],
  );

  return (
    <ChatAppResizeContext.Provider value={resizeContextValue}>
      <AnimatedSidebarProvider
        {...props}
        style={{ ...style, "--sidebar-width": `${widthPx}px` }}
        className={cn(
          "min-h-0 w-full overflow-hidden bg-background",
          className,
        )}
      >
        {props.open === undefined ? (
          <ShellFit minWidth={collapseSidebarBelow} />
        ) : null}
        {children}
      </AnimatedSidebarProvider>
    </ChatAppResizeContext.Provider>
  );
}

export function ChatAppSidebarRail({
  label = "Resize sidebar",
  className,
}: {
  label?: string;
  className?: string;
}) {
  const { open, isMobile } = useAnimatedSidebar();
  const resize = useContext(ChatAppResizeContext);
  const widthRef = useRef(resize?.widthPx ?? DEFAULT_SIDEBAR_WIDTH_PX);
  if (resize) widthRef.current = resize.widthPx;

  const startResize = useCallback(
    (event: ReactPointerEvent<HTMLHRElement>) => {
      if (!resize) return;
      event.preventDefault();
      event.stopPropagation();
      const startX = event.clientX;
      const startWidth = widthRef.current;
      const aside = event.currentTarget.closest<HTMLElement>(
        '[data-slot="sidebar"]',
      );
      const previousCursor = document.body.style.cursor;
      const previousUserSelect = document.body.style.userSelect;
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";

      const onMove = (moveEvent: PointerEvent) => {
        const nextWidth = clampSidebarWidth(
          startWidth + (moveEvent.clientX - startX),
          resize.minWidthPx,
          resize.maxWidthPx,
        );
        widthRef.current = nextWidth;
        if (aside) aside.style.width = `${nextWidth}px`;
        resize.setLiveWidthPx(nextWidth);
      };

      const stop = () => {
        document.body.style.cursor = previousCursor;
        document.body.style.userSelect = previousUserSelect;
        if (aside) aside.style.width = "var(--sidebar-width)";
        resize.commitWidthPx(widthRef.current);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", stop);
        window.removeEventListener("pointercancel", stop);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", stop);
      window.addEventListener("pointercancel", stop);
    },
    [resize],
  );

  if (!resize || !open || isMobile) return null;

  return (
    <hr
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={resize.widthPx}
      aria-valuemin={resize.minWidthPx}
      aria-valuemax={resize.maxWidthPx}
      title={label}
      onPointerDown={startResize}
      onDoubleClick={() => {
        const aside = document.querySelector<HTMLElement>(
          '[data-slot="sidebar"]',
        );
        if (aside) aside.style.width = "var(--sidebar-width)";
        resize.commitWidthPx(resize.defaultWidthPx);
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowRight") {
          event.preventDefault();
          resize.commitWidthPx(resize.widthPx + 20);
        } else if (event.key === "ArrowLeft") {
          event.preventDefault();
          resize.commitWidthPx(resize.widthPx - 20);
        } else if (event.key === "Home") {
          event.preventDefault();
          resize.commitWidthPx(resize.defaultWidthPx);
        }
      }}
      className={cn(
        "absolute inset-y-0 right-0 z-30 m-0 hidden h-full w-2 cursor-col-resize border-0 bg-transparent outline-none md:block",
        "after:absolute after:inset-y-0 after:right-0 after:w-0.5 after:bg-transparent after:transition-colors hover:after:bg-primary/45 focus-visible:after:bg-primary/60",
        className,
      )}
    />
  );
}

export function ChatAppSidebarTrigger({
  openLabel,
  closeLabel,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  openLabel: string;
  closeLabel: string;
}) {
  const { isMobile, open, openMobile } = useAnimatedSidebar();
  const label = (isMobile ? openMobile : open) ? closeLabel : openLabel;

  return (
    <AnimatedSidebarTrigger
      {...props}
      aria-label={label}
      title={label}
      className={cn(
        "size-8 rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground",
        className,
      )}
    />
  );
}
