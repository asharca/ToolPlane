"use client";

import { Tabs, TabsList, TabsTrigger } from "@/components/motion/tabs";

import { useState, type ComponentProps } from "react";
import { useTranslations } from "next-intl";
import {
  Folder,
  Globe2,
  ListChecks,
  Monitor,
  Radio,
  TerminalIcon,
} from "lucide-react";
import type {
  ComputerEgressView,
  ComputerSetupView,
} from "@/lib/sandboxes/vm/computer-contract";
import { SandboxConsole } from "./SandboxConsole";
import { SandboxScreen, type SandboxDisplay } from "./SandboxScreen";
import { ComputerScreen } from "./ComputerScreen";
import { ComputerSetupPanel } from "./ComputerSetupPanel";
import { ComputerEgressPanel } from "./ComputerEgressPanel";
import { AgentMessagingPanel } from "../agents/AgentMessagingPanel";

type View = "terminal" | "files" | "screen" | "setup" | "network" | "channels";
type ConsoleProps = Omit<
  ComponentProps<typeof SandboxConsole>,
  "compact" | "filesOnly" | "terminalOnly"
>;

/** Management views of a KVM computer the viewer may manage. */
export type ComputerWorkspace = {
  setup: ComputerSetupView;
  egress: ComputerEgressView | null;
  timeZone: string;
};

export function SandboxWorkspace({
  workspace,
  sandboxId,
  displays,
  computer,
  initialView,
  ...consoleProps
}: ConsoleProps & {
  workspace: string;
  sandboxId: string;
  displays: SandboxDisplay[];
  computer?: ComputerWorkspace | null;
  /** Requested tab (e.g. `?tab=setup`); ignored when unavailable. */
  initialView?: string;
}) {
  const t = useTranslations("console.sandboxes");
  const tabs = [
    { id: "terminal" as const, label: t("terminal"), icon: TerminalIcon },
    { id: "files" as const, label: t("files"), icon: Folder },
    ...(displays.length
      ? [{ id: "screen" as const, label: t("screen"), icon: Monitor }]
      : []),
    ...(computer
      ? [{ id: "setup" as const, label: t("setupTab"), icon: ListChecks }]
      : []),
    ...(computer?.egress
      ? [{ id: "network" as const, label: t("networkTab"), icon: Globe2 }]
      : []),
    { id: "channels" as const, label: t("channels"), icon: Radio },
  ];
  const [view, setView] = useState<View>(
    () => tabs.find((tab) => tab.id === initialView)?.id ?? "terminal",
  );

  return (
    <Tabs
      value={view}
      onValueChange={(next) => setView(next as View)}
      className="flex h-[calc(100dvh-13rem)] min-h-[34rem] flex-col overflow-hidden"
    >
      <nav aria-label={t("sandboxViews")} className="shrink-0">
        <TabsList>
          {tabs.map((tab) => {
            const Icon = tab.icon;
            return (
              <TabsTrigger key={tab.id} value={tab.id}>
                <span className="flex items-center gap-2">
                  <Icon className="size-4" />
                  {tab.label}
                </span>
              </TabsTrigger>
            );
          })}
        </TabsList>
      </nav>
      <div
        role="tabpanel"
        aria-label={tabs.find((tab) => tab.id === view)?.label}
        className="min-h-0 flex-1 overflow-hidden"
      >
        <div className={view === "terminal" ? "h-full" : "hidden h-full"}>
          <SandboxConsole {...consoleProps} terminalOnly compact />
        </div>
        <div className={view === "files" ? "h-full" : "hidden h-full"}>
          <SandboxConsole {...consoleProps} filesOnly compact />
        </div>
        {view === "channels" ? (
          <AgentMessagingPanel
            slug={workspace}
            sandboxId={sandboxId}
            connections={[]}
          />
        ) : null}
        {view === "screen" && displays.length ? (
          computer ? (
            <ComputerScreen
              workspace={workspace}
              sandboxId={sandboxId}
              displays={displays}
              running={consoleProps.running}
              setup={computer.setup}
              onOpenSetup={() => setView("setup")}
            />
          ) : (
            <SandboxScreen
              workspace={workspace}
              sandboxId={sandboxId}
              displays={displays}
              running={consoleProps.running}
            />
          )
        ) : null}
        {computer ? (
          <div className={view === "setup" ? "h-full" : "hidden h-full"}>
            <ComputerSetupPanel
              workspace={workspace}
              sandboxId={sandboxId}
              initial={computer.setup}
              timeZone={computer.timeZone}
            />
          </div>
        ) : null}
        {computer?.egress ? (
          <div className={view === "network" ? "h-full" : "hidden h-full"}>
            <ComputerEgressPanel
              workspace={workspace}
              sandboxId={sandboxId}
              initial={computer.egress}
            />
          </div>
        ) : null}
      </div>
    </Tabs>
  );
}
