"use client";

import { useRouter } from "next/navigation";
import { Tabs, TabsList, TabsTrigger } from "@/components/motion/tabs";

export type SubTabItem = {
  key: string;
  label: string;
};

/** Gliding segment sub-tabs that preserve shared log filters across sibling views. */
export function ObservabilitySubTabs({
  tabs,
  current,
  basePath,
  preservedQuery = {},
  ariaLabel,
}: {
  tabs: SubTabItem[];
  current: string;
  basePath: string;
  preservedQuery?: Record<string, string | undefined>;
  ariaLabel?: string;
}) {
  const router = useRouter();
  if (tabs.length <= 1) return null;

  return (
    <Tabs
      value={current}
      variant="segment"
      onValueChange={(nextKey) => {
        if (nextKey === current) return;
        const params = new URLSearchParams();
        params.set("tab", nextKey);
        for (const [key, value] of Object.entries(preservedQuery)) {
          if (value) params.set(key, value);
        }
        router.push(`${basePath}?${params.toString()}`, { scroll: false });
      }}
    >
      <TabsList aria-label={ariaLabel} className="border border-border">
        {tabs.map((item) => (
          <TabsTrigger
            key={item.key}
            value={item.key}
            className="px-3 py-1 text-xs"
          >
            {item.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}
