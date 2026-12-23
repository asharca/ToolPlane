import type { Metadata } from "next";
import { NextIntlClientProvider } from "next-intl";
import { getMessages, getTranslations } from "next-intl/server";
import { EmbedChatWidget } from "@/components/embed/EmbedChatWidget";
import { getPublicWidgetView } from "@/lib/external-apps/widget";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export default async function EmbedAppPage({
  params,
  searchParams,
}: {
  params: Promise<{ publicId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ publicId }, query, messages, t] = await Promise.all([
    params,
    searchParams,
    getMessages(),
    getTranslations("embed"),
  ]);
  const widget = await getPublicWidgetView(publicId);
  if (!widget) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-background p-6 text-foreground">
        <div className="max-w-sm space-y-2 text-center">
          <h1 className="text-base font-medium">{t("unavailableTitle")}</h1>
          <p className="text-sm text-muted-foreground">
            {t("unavailableDescription")}
          </p>
        </div>
      </main>
    );
  }
  const modeParam = Array.isArray(query.mode) ? query.mode[0] : query.mode;
  const themeParam = Array.isArray(query.theme) ? query.theme[0] : query.theme;
  const accentParam = Array.isArray(query.accent)
    ? query.accent[0]
    : query.accent;
  const mode = modeParam === "inline" ? "inline" : "floating";
  const theme =
    themeParam === "light" || themeParam === "dark" || themeParam === "auto"
      ? themeParam
      : widget.theme;
  const accentColor =
    typeof accentParam === "string" && HEX_COLOR.test(accentParam)
      ? accentParam
      : widget.accentColor;

  return (
    <NextIntlClientProvider
      messages={{ common: messages.common, embed: messages.embed }}
    >
      <EmbedChatWidget
        widget={{
          ...widget,
          theme,
          accentColor,
        }}
        mode={mode}
      />
    </NextIntlClientProvider>
  );
}
