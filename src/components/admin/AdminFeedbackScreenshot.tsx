"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import {
  ImageViewer,
  ImageViewerClose,
  ImageViewerContent,
  ImageViewerThumbnail,
} from "@/components/motion/morphing-lightbox";

const DEFAULT_SIZE = { width: 1280, height: 800 };

export function AdminFeedbackScreenshot({
  src,
  alt,
}: {
  src: string;
  alt: string;
}) {
  const common = useTranslations("common");
  const [size, setSize] = useState(DEFAULT_SIZE);

  useEffect(() => {
    let active = true;
    const probe = new window.Image();
    probe.onload = () => {
      if (active && probe.naturalWidth > 0 && probe.naturalHeight > 0) {
        setSize({ width: probe.naturalWidth, height: probe.naturalHeight });
      }
    };
    probe.src = src;
    return () => {
      active = false;
    };
  }, [src]);

  const images = [
    {
      id: "feedback-screenshot",
      src,
      alt,
      width: size.width,
      height: size.height,
    },
  ];

  return (
    <ImageViewer images={images} label={alt}>
      <ImageViewerThumbnail
        imageId="feedback-screenshot"
        aria-label={alt}
        className="block rounded-lg border border-border bg-muted/20 p-1 transition-opacity hover:opacity-90"
        imageClassName="max-h-96 w-auto max-w-full rounded object-contain"
      />
      <ImageViewerContent
        header={
          <>
            <span className="min-w-0 truncate text-sm font-medium">{alt}</span>
            <ImageViewerClose aria-label={common("close")} />
          </>
        }
      >
        {null}
      </ImageViewerContent>
    </ImageViewer>
  );
}
