"use client";
// asharca.github.io/ui/components/motion/animated-sidebar

import { motion, useReducedMotion } from "motion/react";
import { PanelLeft, X } from "lucide-react";
import { Tooltip, TooltipProvider } from "@/components/motion/tooltip";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  AnimatedSidebar,
  AnimatedSidebarClose,
  AnimatedSidebarContent,
  AnimatedSidebarFooter,
  AnimatedSidebarGroup,
  AnimatedSidebarHeader,
  AnimatedSidebarMenu,
  AnimatedSidebarMenuButton,
  AnimatedSidebarMenuItem,
  AnimatedSidebarMenuSub,
  AnimatedSidebarMenuSubButton,
  AnimatedSidebarMenuSubItem,
  AnimatedSidebarTrigger,
  useAnimatedSidebar,
} from "@/components/motion/animated-sidebar";
import { EASE_OUT, SPRING_LAYOUT } from "@/lib/ease";
import { useHoverCapable } from "@/lib/hooks/use-hover-capable";
import { useOnOpen } from "@/lib/hooks/use-on-open";
import { cn } from "@/lib/utils";

export interface WorkspaceSidebarItem {
  id: string;
  label: string;
  icon?: ReactNode;
  badge?: ReactNode;
  href?: string;
  disabled?: boolean;
  /** Exactly one nested level. Parents toggle their children instead of navigating. */
  children?: Omit<WorkspaceSidebarItem, "children">[];
}
export interface WorkspaceSidebarGroup {
  id: string;
  title?: string;
  items: WorkspaceSidebarItem[];
}
export interface WorkspaceSidebarLabels {
  navigation?: string;
  closeNavigation?: string;
  expandSidebar?: string;
  collapseSidebar?: string;
}
export interface WorkspaceSidebarProps {
  groups: WorkspaceSidebarGroup[];
  activeId?: string;
  onSelect?: (id: string) => void;
  title?: string;
  /** Brand mark rendered in the header instead of the plain title text. */
  logo?: ReactNode;
  labels?: WorkspaceSidebarLabels;
  footer?: ReactNode;
  className?: string;
}

function WorkspaceNavigationItem({
  item,
  activeId,
  onSelect,
  compact,
}: {
  item: WorkspaceSidebarItem;
  activeId?: string;
  onSelect?: (id: string) => void;
  compact: boolean;
}) {
  const children = item.children?.length ? item.children : undefined;
  const activeChild = children?.some((child) => child.id === activeId) ?? false;
  const [expanded, setExpanded] = useState(activeChild);
  const [previousActive, setPreviousActive] = useState(activeId);
  if (previousActive !== activeId) {
    setPreviousActive(activeId);
    if (activeChild) setExpanded(true);
  }
  return (
    <AnimatedSidebarMenuItem>
      <AnimatedSidebarMenuButton
        isActive={activeId === item.id || (compact && activeChild)}
        ariaExpanded={children ? !compact && expanded : undefined}
        onSelect={() =>
          children
            ? setExpanded((current) => compact || !current)
            : onSelect?.(item.id)
        }
        href={children ? undefined : item.href}
        icon={item.icon}
        badge={item.badge}
        disabled={item.disabled}
        className={cn(
          "min-h-9 gap-2 overflow-visible rounded-lg px-2 text-xs [&>span:first-child:not([aria-hidden])]:rounded-lg [&>span[aria-hidden=true]]:size-5 [&_svg]:size-[18px] [&>span.absolute]:bg-[var(--workspace-surface,var(--background))]",
          activeChild && !compact && "bg-foreground/5 text-foreground",
        )}
      >
        {item.label}
      </AnimatedSidebarMenuButton>
      {children && (
        <div
          inert={compact || !expanded || item.disabled}
          aria-hidden={compact || !expanded || item.disabled}
        >
          <AnimatedSidebarMenuSub
            open={expanded}
            className="ml-4 gap-1 border-foreground/10 pl-3"
          >
            {children.map((child) => (
              <AnimatedSidebarMenuSubItem key={child.id}>
                <AnimatedSidebarMenuSubButton
                  href={child.href}
                  icon={child.icon}
                  disabled={item.disabled || child.disabled}
                  isActive={activeId === child.id}
                  onSelect={() => onSelect?.(child.id)}
                  className={cn(
                    "min-h-9 [&_svg]:size-3.5",
                    !child.icon &&
                      "[&>span[aria-hidden=true]:first-child]:hidden",
                    activeId === child.id &&
                      "bg-[var(--workspace-surface,var(--background))] font-medium hover:bg-[var(--workspace-surface,var(--background))]",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate">{child.label}</span>
                    {child.badge != null && (
                      <span className="ml-auto shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground">
                        {child.badge}
                      </span>
                    )}
                  </span>
                </AnimatedSidebarMenuSubButton>
              </AnimatedSidebarMenuSubItem>
            ))}
          </AnimatedSidebarMenuSub>
        </div>
      )}
    </AnimatedSidebarMenuItem>
  );
}

/** Composition of beUI primitives, not a second copy of the sidebar engine.
 *  The footer stays mounted and interactive while collapsed: hosts put their
 *  icon-sized workspace/avatar popovers there and manage their own visibility. */
export function WorkspaceSidebar({
  groups,
  activeId,
  onSelect,
  title = "Workspace",
  logo,
  labels,
  footer,
  className,
}: WorkspaceSidebarProps) {
  const { open, isMobile } = useAnimatedSidebar();
  const reduced = useReducedMotion() ?? false;
  const compact = !open && !isMobile;
  const navLabel = labels?.navigation ?? `${title} navigation`;
  const closeLabel = labels?.closeNavigation ?? "Close navigation";
  const expandLabel = labels?.expandSidebar ?? "Expand sidebar";
  const collapseLabel = labels?.collapseSidebar ?? "Collapse sidebar";
  const canHover = useHoverCapable();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  useOnOpen(compact, () => setHovered(false));
  const showToggle = !compact || !logo || (canHover && hovered) || focused;
  const toggleRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (compact && document.activeElement instanceof HTMLElement) {
      const panel = toggleRef.current?.closest('[data-slot="sidebar"]');
      if (
        panel?.getAttribute("data-state") === "collapsed" &&
        panel.contains(document.activeElement)
      ) {
        const footer = panel.querySelector('[data-slot="sidebar-footer"]');
        if (
          !(
            footer instanceof HTMLElement &&
            footer.contains(document.activeElement)
          )
        )
          toggleRef.current?.focus();
      }
    }
  }, [compact]);
  // Opacity must not inherit spring velocity when hover reverses mid-flight.
  const transition = reduced
    ? { duration: 0 }
    : {
        ...SPRING_LAYOUT,
        opacity: { type: "tween" as const, duration: 0.14, ease: EASE_OUT },
      };
  return (
    <TooltipProvider delay={280} skipDelay={0}>
      <AnimatedSidebar
        ariaLabel={navLabel}
        variant="inset"
        className={cn(!isMobile && "h-full", className)}
        panelClassName="static m-0 h-full rounded-none bg-transparent"
      >
        <AnimatedSidebarHeader className="px-3.5 pt-2 pb-0">
          <motion.div
            initial={false}
            animate={{ height: compact ? 36 : 64 }}
            transition={transition}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            onFocusCapture={(event) =>
              setFocused(event.target.matches(":focus-visible"))
            }
            onBlurCapture={() => setFocused(false)}
            className="relative flex w-full flex-row items-center"
          >
            {isMobile ? (
              <>
                <span className="flex min-w-0 flex-1 items-center gap-2 text-xs font-semibold">
                  {logo && (
                    <span className="grid size-7 shrink-0 place-items-center">
                      {logo}
                    </span>
                  )}
                  <span className="truncate">{title}</span>
                </span>
                <AnimatedSidebarClose
                  aria-label={closeLabel}
                  className="size-9 shrink-0"
                >
                  <X className="size-4" />
                </AnimatedSidebarClose>
              </>
            ) : (
              <>
                {logo && (
                  <motion.span
                    initial={false}
                    animate={{
                      y: compact && showToggle && !reduced ? 20 : 0,
                      opacity: compact && showToggle ? 0 : 1,
                    }}
                    transition={transition}
                    aria-hidden="true"
                    className="pointer-events-none absolute left-0 grid size-9 place-items-center"
                  >
                    <span className="grid size-7 place-items-center">
                      {logo}
                    </span>
                  </motion.span>
                )}
                {/* The reveal edge and trigger share the sidebar's actual width.
                No measured-width spring chasing the sidebar's own spring. */}
                <div
                  aria-hidden={compact}
                  className="pointer-events-none absolute inset-y-0 left-0 right-9 overflow-hidden"
                >
                  <motion.span
                    initial={false}
                    animate={{ x: compact && !reduced ? -8 : 0 }}
                    transition={transition}
                    className={cn(
                      "flex h-full items-center whitespace-nowrap text-xs font-semibold",
                      logo ? "pl-11" : "pl-2",
                    )}
                  >
                    {title}
                  </motion.span>
                </div>
                <Tooltip
                  content={compact ? expandLabel : collapseLabel}
                  side="right"
                >
                  <AnimatedSidebarTrigger
                    ref={toggleRef}
                    aria-label={compact ? expandLabel : collapseLabel}
                    className="absolute right-0 z-10 size-9 overflow-hidden rounded-lg focus-visible:ring-inset"
                  >
                    <motion.span
                      initial={false}
                      animate={{
                        x: showToggle || reduced ? 0 : 36,
                        opacity: showToggle ? 1 : 0,
                      }}
                      transition={transition}
                      className="grid size-9 shrink-0 place-items-center"
                    >
                      <PanelLeft className="size-[18px]" />
                    </motion.span>
                  </AnimatedSidebarTrigger>
                </Tooltip>
              </>
            )}
          </motion.div>
        </AnimatedSidebarHeader>
        <AnimatedSidebarContent className="gap-1 px-3.5 py-3 [scrollbar-width:none]">
          {groups.map((group) => (
            <AnimatedSidebarGroup
              key={group.id}
              role="group"
              aria-label={group.title}
              className="px-0 py-0"
            >
              <AnimatedSidebarMenu className="gap-1">
                {group.items.map((item) => (
                  <WorkspaceNavigationItem
                    key={item.id}
                    item={item}
                    activeId={activeId}
                    onSelect={onSelect}
                    compact={compact}
                  />
                ))}
              </AnimatedSidebarMenu>
            </AnimatedSidebarGroup>
          ))}
        </AnimatedSidebarContent>
        {footer && (
          <AnimatedSidebarFooter className="mx-3.5 w-auto border-t border-border/60 px-0 pt-3 pb-3">
            {footer}
          </AnimatedSidebarFooter>
        )}
      </AnimatedSidebar>
    </TooltipProvider>
  );
}
