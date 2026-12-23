import type { Metadata } from "next";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { Logo } from "@/components/layout/Logo";
import { NotFoundGlitch } from "@/components/motion/not-found/glitch";
import { SITE } from "@/lib/site";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("errors");
  return {
    title: `${t("notFound")} | ${SITE.name}`,
    robots: { index: false, follow: false, noarchive: true },
  };
}

export default async function NotFound() {
  const t = await getTranslations("errors");
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-background px-4 py-16 text-foreground">
      <Link href="/" aria-label={SITE.name} className="mb-4 inline-flex">
        <Logo />
      </Link>
      <NotFoundGlitch
        code="404"
        title={t("notFound")}
        description={t("notFoundDesc")}
        homeHref="/"
        homeLabel={t("backHome")}
        browseHref="/app"
        browseLabel={t("openConsole")}
        className="min-h-0"
      />
    </div>
  );
}
