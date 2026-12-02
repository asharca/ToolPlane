import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { AuthForm } from "@/components/auth/AuthForm";
import { loginAction } from "@/lib/auth/actions";
import { getCurrentUser } from "@/lib/auth/current-user";
import { parseOidcError } from "@/lib/auth/oidc";
import { getPublicOidcAuthState } from "@/lib/auth/oidc-settings";
import { safeRelativePath } from "@/lib/auth/safe-redirect";
import { getTranslations } from "next-intl/server";

export const dynamic = "force-dynamic";
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("auth");
  return { title: t("loginMetadata"), robots: { index: false, follow: true } };
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{
    next?: string | string[];
    oidc_error?: string | string[];
  }>;
}) {
  const params = await searchParams;
  const next = safeRelativePath(params.next) ?? undefined;
  if (await getCurrentUser()) redirect(next ?? "/app");
  const oidc = await getPublicOidcAuthState();
  const oidcError = parseOidcError(params.oidc_error) ?? undefined;
  return (
    <AuthForm
      mode="login"
      action={loginAction}
      next={next}
      oidc={oidc.enabled ? { displayName: oidc.displayName } : undefined}
      allowPasswordLogin={oidc.allowPasswordLogin}
      oidcError={oidcError}
    />
  );
}
