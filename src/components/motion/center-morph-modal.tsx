"use client";
// asharca.github.io/ui/components/motion/center-morph-modal

import { X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useTranslations } from "next-intl";
import {
  cloneElement,
  createContext,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { EASE_OUT } from "@/lib/ease";
import { type Layer, openLayer, ownsEscape } from "@/lib/layers";
import { PresenceGate } from "@/lib/presence-gate";
import { cn } from "@/lib/utils";

type CenterMorphModalContextValue = {
  open: boolean;
  setOpen: (open: boolean) => void;
  triggerId: string;
  contentId: string;
};

const CenterMorphModalContext =
  createContext<CenterMorphModalContextValue | null>(null);

function useCenterMorphModalContext(component: string) {
  const context = useContext(CenterMorphModalContext);
  if (!context) {
    throw new Error(`${component} must be used within <CenterMorphModal>`);
  }
  return context;
}

export interface CenterMorphModalProps {
  children: ReactNode;
  /** Controlled open state. */
  open?: boolean;
  /** Initial state when used uncontrolled. */
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * A modal whose full-size surface unfolds outward from its exact center.
 * Supports controlled and uncontrolled state through composable primitives.
 */
export function CenterMorphModal({
  children,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
}: CenterMorphModalProps) {
  const id = useId();
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const controlled = controlledOpen !== undefined;
  const open = controlled ? controlledOpen : internalOpen;

  const setOpen = useCallback(
    (next: boolean) => {
      if (!controlled) setInternalOpen(next);
      onOpenChange?.(next);
    },
    [controlled, onOpenChange],
  );

  const value = useMemo<CenterMorphModalContextValue>(
    () => ({
      open,
      setOpen,
      triggerId: `${id}-trigger`,
      contentId: `${id}-content`,
    }),
    [id, open, setOpen],
  );

  return (
    <CenterMorphModalContext.Provider value={value}>
      {children}
    </CenterMorphModalContext.Provider>
  );
}

export interface CenterMorphModalTriggerProps {
  children: ReactElement;
}

/** Wraps one interactive element and opens or closes the modal. */
export function CenterMorphModalTrigger({
  children,
}: CenterMorphModalTriggerProps) {
  const context = useCenterMorphModalContext("CenterMorphModalTrigger");
  if (!isValidElement(children)) return children;

  const child = children as ReactElement<Record<string, unknown>>;
  const childOnClick = child.props.onClick as
    | ((event: React.MouseEvent<HTMLElement>) => void)
    | undefined;

  return cloneElement(child, {
    id: context.triggerId,
    onClick: (event: React.MouseEvent<HTMLElement>) => {
      childOnClick?.(event);
      if (!event.defaultPrevented) context.setOpen(!context.open);
    },
    "aria-haspopup": "dialog",
    "aria-expanded": context.open,
    "aria-controls": context.open ? context.contentId : undefined,
  });
}

export interface CenterMorphModalCloseProps {
  children: ReactElement;
}

/** Wraps one interactive element and closes the modal. */
export function CenterMorphModalClose({
  children,
}: CenterMorphModalCloseProps) {
  const context = useCenterMorphModalContext("CenterMorphModalClose");
  if (!isValidElement(children)) return children;

  const child = children as ReactElement<Record<string, unknown>>;
  const childOnClick = child.props.onClick as
    | ((event: React.MouseEvent<HTMLElement>) => void)
    | undefined;

  return cloneElement(child, {
    onClick: (event: React.MouseEvent<HTMLElement>) => {
      childOnClick?.(event);
      if (!event.defaultPrevented) context.setOpen(false);
    },
  });
}

export interface CenterMorphModalContentProps {
  children: ReactNode;
  /** Accessible name announced by screen readers. */
  ariaLabel: string;
  /** Optional id of descriptive content inside the modal. */
  ariaDescribedBy?: string;
  /** Close on Escape or backdrop press. Default true. */
  dismissible?: boolean;
  /** Render the close control inside the panel's top-right corner. Default true. */
  showCloseButton?: boolean;
  closeButtonLabel?: string;
  /** Accessible name of the backdrop dismiss control. */
  dismissLabel?: string;
  /** Called after the exit animation finishes. */
  onExitComplete?: () => void;
  /** Focus the panel itself or its first control when opening. Defaults to the first control. */
  initialFocus?: "first-control" | "panel";
  /** Surface and unfolding-clip corner radius in px. Defaults to 30. */
  radius?: number;
  /** Paint the panel's drop shadow. Defaults to true. */
  shadow?: boolean;
  className?: string;
  backdropClassName?: string;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

// Complex clip-path strings can snap when a spring resolves its final distance.
// Keep the radius constant so the whole duration reads as surface unfolding,
// rather than finishing early and spending its last frames rounding corners.
const CENTER_UNFOLD_EASE = [0.2, 0, 0.2, 1] as const;
const CENTER_UNFOLD_TRANSITION = {
  duration: 0.43,
  ease: CENTER_UNFOLD_EASE,
} as const;

function getFocusableElements(root: HTMLElement | null) {
  if (!root) return [];
  return Array.from(
    root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.closest('[hidden], [inert], [aria-hidden="true"]'),
  );
}

export function CenterMorphModalContent({
  children,
  ariaLabel,
  ariaDescribedBy,
  dismissible = true,
  showCloseButton = true,
  closeButtonLabel,
  dismissLabel,
  onExitComplete,
  initialFocus = "first-control",
  radius = 30,
  shadow = true,
  className,
  backdropClassName,
}: CenterMorphModalContentProps) {
  const common = useTranslations("common");
  const resolvedCloseButtonLabel = closeButtonLabel ?? common("closeModal");
  const resolvedDismissLabel = dismissLabel ?? common("dismissModal");
  const context = useCenterMorphModalContext("CenterMorphModalContent");
  const reduce = useReducedMotion() ?? false;
  const [mounted, setMounted] = useState(false);
  const [backgroundScrollLocked, setBackgroundScrollLocked] = useState(
    context.open,
  );
  const panelRef = useRef<HTMLDivElement>(null);
  // A zero-area endpoint avoids flashing a visible center tile on mount/unmount.
  const [foldedClip, openClip] = useMemo(
    () =>
      [
        `inset(50% 50% 50% 50% round ${radius}px)`,
        `inset(0% 0% 0% 0% round ${radius}px)`,
      ] as const,
    [radius],
  );

  useEffect(() => setMounted(true), []);

  useEffect(() => {
    if (!backgroundScrollLocked) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [backgroundScrollLocked]);

  useEffect(() => {
    if (!mounted || !context.open) return;

    setBackgroundScrollLocked(true);
    const previousActive =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const focusFrame = requestAnimationFrame(() => {
      const target =
        initialFocus === "panel"
          ? panelRef.current
          : (getFocusableElements(panelRef.current)[0] ?? panelRef.current);
      target?.focus({ preventScroll: true });
    });

    return () => {
      cancelAnimationFrame(focusFrame);
      // Controlled modals have no trigger, so fall back to where focus was.
      const target =
        document.getElementById(context.triggerId) ??
        (previousActive?.isConnected ? previousActive : null);
      target?.focus({ preventScroll: true });
    };
  }, [mounted, context.open, context.triggerId, initialFocus]);

  useEffect(() => {
    if (!context.open) return;

    const layer: Layer = {
      contains: (target) => Boolean(panelRef.current?.contains(target)),
      traps: true,
      escape: dismissible,
    };
    const closeLayer = openLayer(layer);

    const onKeyDown = (event: KeyboardEvent) => {
      // Only the topmost dialog reacts, so Escape closes one layer at a time.
      const dialogs = document.querySelectorAll(
        '[role="dialog"][aria-modal="true"]',
      );
      const topmost = dialogs[dialogs.length - 1];
      if (topmost && panelRef.current && topmost !== panelRef.current) return;
      if (event.key === "Escape" && dismissible) {
        if (!ownsEscape(layer, event)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        context.setOpen(false);
        return;
      }

      if (event.key !== "Tab") return;
      const focusable = getFocusableElements(panelRef.current);
      if (focusable.length === 0) {
        event.preventDefault();
        panelRef.current?.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (
        event.shiftKey &&
        (document.activeElement === first ||
          document.activeElement === panelRef.current)
      ) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (document.activeElement === last ||
          document.activeElement === panelRef.current)
      ) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      closeLayer();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [context.open, context.setOpen, dismissible]);

  if (!mounted) return null;

  return createPortal(
    <AnimatePresence
      onExitComplete={() => {
        if (!context.open) {
          setBackgroundScrollLocked(false);
          onExitComplete?.();
        }
      }}
    >
      {context.open ? (
        <PresenceGate>
          {({ isPresent, gate }) => (
            <>
              {/* Animate CSS variables to avoid Motion 11's WAAPI cancellation
                  exposing the pre-exit inline styles for one frame in Chrome. */}
              <motion.button
                type="button"
                aria-label={resolvedDismissLabel}
                tabIndex={-1}
                disabled={!dismissible}
                initial={{ "--modal-opacity": 0 }}
                animate={{ "--modal-opacity": 1 }}
                exit={{ "--modal-opacity": 0 }}
                {...gate}
                transition={{
                  duration: reduce ? 0.1 : 0.28,
                  ease: EASE_OUT,
                }}
                onClick={() => context.setOpen(false)}
                className={cn(
                  "pointer-events-auto fixed inset-0 z-(--z-modal) h-full w-full cursor-default bg-background/10 backdrop-blur-sm [opacity:var(--modal-opacity)]",
                  backdropClassName,
                )}
              />

              {/* `inset-4` rather than `inset-0 p-4`: same content box, but the
                  layer stays off the viewport edges. It never takes pointer
                  events, so it carries `inert` alone. See
                  tests/fixed-overlay-edge-sampling.test.tsx. */}
              <div
                inert={!isPresent}
                className="pointer-events-none fixed inset-4 z-(--z-modal) flex items-center justify-center overflow-y-auto"
              >
                <div
                  className={cn(
                    "flex w-full flex-col items-center py-8",
                    shadow && "drop-shadow-2xl",
                  )}
                >
                  <motion.div
                    ref={panelRef}
                    id={context.contentId}
                    role="dialog"
                    aria-modal="true"
                    aria-label={ariaLabel}
                    aria-describedby={ariaDescribedBy}
                    tabIndex={-1}
                    initial={
                      reduce
                        ? { "--modal-opacity": 0, "--modal-clip": openClip }
                        : { "--modal-opacity": 1, "--modal-clip": foldedClip }
                    }
                    animate={{
                      "--modal-opacity": 1,
                      "--modal-clip": openClip,
                    }}
                    exit={
                      reduce
                        ? {
                            "--modal-opacity": 0,
                            "--modal-clip": openClip,
                          }
                        : {
                            "--modal-opacity": 1,
                            "--modal-clip": foldedClip,
                          }
                    }
                    {...gate}
                    transition={
                      reduce
                        ? { duration: 0.14, ease: EASE_OUT }
                        : CENTER_UNFOLD_TRANSITION
                    }
                    className={cn(
                      "pointer-events-auto relative w-full max-w-[26rem] origin-center overflow-hidden rounded-[30px] border border-border bg-popover [opacity:var(--modal-opacity)] [clip-path:var(--modal-clip)]",
                      className,
                    )}
                    style={{ ...gate.style, borderRadius: radius }}
                  >
                    {children}

                    {showCloseButton ? (
                      <motion.button
                        type="button"
                        aria-label={resolvedCloseButtonLabel}
                        onClick={() => context.setOpen(false)}
                        initial={
                          reduce
                            ? { "--modal-opacity": 0 }
                            : { "--modal-opacity": 0, scale: 0.8 }
                        }
                        animate={{ "--modal-opacity": 1, scale: 1 }}
                        exit={{
                          "--modal-opacity": 0,
                          scale: reduce ? 1 : 0.88,
                          transition: { duration: 0.1, ease: EASE_OUT },
                        }}
                        transition={{
                          delay: reduce ? 0 : 0.16,
                          duration: reduce ? 0.12 : 0.2,
                          ease: EASE_OUT,
                        }}
                        className="absolute right-4 top-4 inline-flex h-8 w-8 items-center justify-center rounded-full bg-foreground/[0.05] text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [opacity:var(--modal-opacity)]"
                      >
                        <X className="h-4 w-4" aria-hidden="true" />
                      </motion.button>
                    ) : null}
                  </motion.div>
                </div>
              </div>
            </>
          )}
        </PresenceGate>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}
