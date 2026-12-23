"use client";

import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/utils";

/** How long the thumbs linger after the last scroll before fading out. */
const HIDE_DELAY = 800;
const MIN_THUMB = 24;
/** Gap between a thumb and the edges of its track. */
const EDGE = 2;
/** Room the horizontal thumb leaves for the vertical one at the corner. */
const CORNER = 8;

type Axis = "x" | "y";

/**
 * Overlay thumbs for a scroller whose native scrollbars are hidden. They take
 * no layout space, so a classic scrollbar can no longer push a gutter beside
 * the table; they show on hover, while scrolling or dragging, then fade out.
 * Wheel, touch and keyboard scrolling stay native; the thumbs add dragging.
 * The parent must be `relative` and carry `group/scroller`.
 */
export function OverlayScrollbars({
  scrollRef,
  topInset = 0,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Keeps the vertical thumb clear of a sticky header of this height. */
  topInset?: number;
}) {
  const yRef = useRef<HTMLDivElement>(null);
  const xRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState({ x: false, y: false });
  const [scrolling, setScrolling] = useState(false);
  const [dragging, setDragging] = useState(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const drag = useRef<{
    axis: Axis;
    start: number;
    origin: number;
    ratio: number;
  } | null>(null);

  const tracks = useCallback(
    (el: HTMLDivElement, bothAxes: boolean) => ({
      y: el.clientHeight - topInset - EDGE * 2,
      x: el.clientWidth - EDGE * 2 - (bothAxes ? CORNER : 0),
    }),
    [topInset],
  );

  // Thumb geometry is written straight to the DOM: scrolling must not re-render.
  const layout = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const next = {
      x: el.scrollWidth > el.clientWidth + 1,
      y: el.scrollHeight > el.clientHeight + 1,
    };
    setOverflow((prev) =>
      prev.x === next.x && prev.y === next.y ? prev : next,
    );
    const track = tracks(el, next.x && next.y);
    const y = yRef.current;
    if (y && next.y) {
      const size = Math.max(
        MIN_THUMB,
        (track.y * el.clientHeight) / el.scrollHeight,
      );
      const offset =
        ((track.y - size) * el.scrollTop) / (el.scrollHeight - el.clientHeight);
      y.style.height = `${size}px`;
      y.style.transform = `translateY(${offset}px)`;
    }
    const x = xRef.current;
    if (x && next.x) {
      const size = Math.max(
        MIN_THUMB,
        (track.x * el.clientWidth) / el.scrollWidth,
      );
      const offset =
        ((track.x - size) * el.scrollLeft) / (el.scrollWidth - el.clientWidth);
      x.style.width = `${size}px`;
      x.style.transform = `translateX(${offset}px)`;
    }
  }, [scrollRef, tracks]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      layout();
      setScrolling(true);
      clearTimeout(hideTimer.current ?? undefined);
      hideTimer.current = setTimeout(() => setScrolling(false), HIDE_DELAY);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    // The table grows as rows load and shrinks as columns resize.
    const observer = new ResizeObserver(layout);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    layout();
    return () => {
      el.removeEventListener("scroll", onScroll);
      observer.disconnect();
      clearTimeout(hideTimer.current ?? undefined);
    };
  }, [layout, scrollRef]);

  // Overflow flipping on adds or drops a thumb; size it in the same frame.
  useEffect(() => {
    if (overflow.x || overflow.y) layout();
  }, [layout, overflow]);

  const startDrag =
    (axis: Axis) => (event: ReactPointerEvent<HTMLDivElement>) => {
      const el = scrollRef.current;
      const thumb = event.currentTarget;
      if (!el || event.button !== 0) return;
      event.preventDefault();
      thumb.setPointerCapture(event.pointerId);
      const track = tracks(el, overflow.x && overflow.y)[axis];
      const size = axis === "y" ? thumb.offsetHeight : thumb.offsetWidth;
      const range =
        axis === "y"
          ? el.scrollHeight - el.clientHeight
          : el.scrollWidth - el.clientWidth;
      drag.current = {
        axis,
        start: axis === "y" ? event.clientY : event.clientX,
        origin: axis === "y" ? el.scrollTop : el.scrollLeft,
        ratio: range / Math.max(1, track - size),
      };
      setDragging(true);
    };
  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    const current = drag.current;
    if (!el || !current) return;
    const delta =
      (current.axis === "y" ? event.clientY : event.clientX) - current.start;
    if (current.axis === "y")
      el.scrollTop = current.origin + delta * current.ratio;
    else el.scrollLeft = current.origin + delta * current.ratio;
  };
  const endDrag = () => {
    drag.current = null;
    setDragging(false);
  };

  const visible = scrolling || dragging;
  const thumb = cn(
    "absolute z-20 rounded-full bg-foreground/25 opacity-35 transition-opacity duration-200 hover:bg-foreground/40",
    "touch-none select-none before:absolute before:content-['']",
    "group-hover/scroller:opacity-100 data-[visible=true]:opacity-100",
  );
  return (
    <>
      {overflow.y ? (
        <div
          ref={yRef}
          aria-hidden
          data-visible={visible}
          onPointerDown={startDrag("y")}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          className={cn(
            thumb,
            "right-0.5 w-1.5 before:-inset-x-1 before:inset-y-0",
          )}
          style={{ top: topInset + EDGE }}
        />
      ) : null}
      {overflow.x ? (
        <div
          ref={xRef}
          aria-hidden
          data-visible={visible}
          onPointerDown={startDrag("x")}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          className={cn(
            thumb,
            "bottom-0.5 h-1.5 before:-inset-y-1 before:inset-x-0",
          )}
          style={{ left: EDGE }}
        />
      ) : null}
    </>
  );
}
