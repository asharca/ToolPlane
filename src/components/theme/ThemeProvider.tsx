"use client";

import { MotionConfig } from "motion/react";
import { ThemeProvider as NextThemesProvider } from "next-themes";
import type { ComponentProps } from "react";
import { type LocaleMessages, LocaleProvider } from "@/lib/i18n";
import { SoundProvider } from "@/lib/sound";

export function ThemeProvider({
  children,
  locale = "en",
  messages,
  ...props
}: ComponentProps<typeof NextThemesProvider> & {
  locale?: string;
  messages?: LocaleMessages;
}) {
  return (
    <NextThemesProvider
      attribute="class"
      defaultTheme="dark"
      enableSystem={false}
      enableColorScheme={false}
      {...props}
      scriptProps={{
        ...props.scriptProps,
        // The bootstrap runs during SSR; client mounts apply the theme through effects.
        type:
          typeof window === "undefined"
            ? "text/javascript"
            : "application/json",
      }}
    >
      <LocaleProvider locale={locale} messages={messages}>
        <SoundProvider enabled={false}>
          <MotionConfig reducedMotion="user">{children}</MotionConfig>
        </SoundProvider>
      </LocaleProvider>
    </NextThemesProvider>
  );
}
