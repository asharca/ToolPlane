import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { AuthForm } from "@/components/auth/AuthForm";
import { signupAction } from "@/lib/auth/actions";
import { getCurrentUser } from "@/lib/auth/current-user";
import { getPublicOidcAuthState } from "@/lib/auth/oidc-settings";
import { safeRelativePath } from "@/lib/auth/safe-redirect";
import { getTranslations } from "next-intl/server";

export const dynamic = "force-dynamic";
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("auth");
  return { title: t("signupMetadata"), robots: { index: false, follow: true } };
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const next = safeRelativePath((await searchParams).next) ?? undefined;
  if (await getCurrentUser()) redirect(next ?? "/app");
  const oidc = await getPublicOidcAuthState();
  if (!oidc.allowPasswordLogin) {
    redirect(
      next ? `/app/login?next=${encodeURIComponent(next)}` : "/app/login",
    );
  }
  return (
    <AuthForm
      mode="signup"
      action={signupAction}
      next={next}
      oidc={oidc.enabled ? { displayName: oidc.displayName } : undefined}
    />
  );
}
