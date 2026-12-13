"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import {
  CenterMorphModal,
  CenterMorphModalContent,
} from "@/components/motion/center-morph-modal";
import { DialogHeader } from "@/components/dashboard/dialog";

export function AdminFeedbackScreenshot({
  src,
  alt,
}: {
  src: string;
  alt: string;
}) {
  const common = useTranslations("common");
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="block overflow-hidden rounded-lg border border-border bg-muted/20 p-1 transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {/* biome-ignore lint/performance/noImgElement: Inline data URL screenshot cannot use next/image optimizer. */}
        <img
          src={src}
          alt={alt}
          className="max-h-96 w-auto max-w-full rounded object-contain"
        />
      </button>

      <CenterMorphModal open={open} onOpenChange={setOpen}>
        <CenterMorphModalContent
          ariaLabel={alt}
          closeButtonLabel={common("close")}
          className="flex max-h-[calc(100dvh-2rem)] w-full max-w-6xl flex-col overflow-hidden"
        >
          <DialogHeader title={alt} className="border-b border-border" />
          <div className="min-h-0 flex-1 overflow-auto bg-muted/20 p-4">
            {/* biome-ignore lint/performance/noImgElement: Inline data URL screenshot cannot use next/image optimizer. */}
            <img
              src={src}
              alt={alt}
              className="mx-auto block h-auto max-w-none rounded-lg border border-border object-contain"
            />
          </div>
        </CenterMorphModalContent>
      </CenterMorphModal>
    </>
  );
}
