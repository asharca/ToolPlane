"use client";

import Link from "next/link";
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import type { AuthState } from "@/lib/auth/actions";
import type { OidcErrorCode } from "@/lib/auth/oidc";
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from "@/lib/auth/password-policy";
import { useDetectedClientTimeZone } from "@/components/timezone/UserTimeZoneContext";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import {
  Alert,
  AlertContent,
  AlertDescription,
  AlertIcon,
} from "@/components/motion/alert";
import { ButtonLink } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { PasswordInput } from "./PasswordInput";

type Action = (prev: AuthState, formData: FormData) => Promise<AuthState>;

export function AuthForm({
  mode,
  action,
  next,
  oidc,
  allowPasswordLogin = true,
  oidcError,
}: {
  mode: "login" | "signup";
  action: Action;
  next?: string;
  oidc?: { displayName: string };
  allowPasswordLogin?: boolean;
  oidcError?: OidcErrorCode;
}) {
  const [state, formAction] = useActionState<AuthState, FormData>(action, {});
  const t = useTranslations("auth");
  const isSignup = mode === "signup";
  const crossLinkQuery = next ? `?next=${encodeURIComponent(next)}` : "";
  const oidcStartHref = next
    ? `/api/v1/auth/oidc/start?next=${encodeURIComponent(next)}`
    : "/api/v1/auth/oidc/start";
  const detectedTimeZone = useDetectedClientTimeZone();

  return (
    <div className="mx-auto w-full max-w-sm px-4 py-12">
      <div className="rounded-xl border border-border bg-card p-6 sm:p-7">
        <h1 className="mb-1 text-2xl font-semibold tracking-tight text-foreground">
          {isSignup ? t("signupTitle") : t("loginTitle")}
        </h1>
        <p className="mb-6 text-sm text-muted-foreground">
          {isSignup ? t("signupSubtitle") : t("loginSubtitle")}
        </p>

        {oidcError ? (
          <Alert variant="destructive" className="mb-4">
            <AlertIcon />
            <AlertContent>
              <AlertDescription>
                {t(`oidcErrors.${oidcError}`)}
              </AlertDescription>
            </AlertContent>
          </Alert>
        ) : null}

        {oidc ? (
          <ButtonLink
            href={oidcStartHref}
            variant={allowPasswordLogin ? "secondary" : "primary"}
            className="w-full"
          >
            {t("continueWithOidc", { provider: oidc.displayName })}
          </ButtonLink>
        ) : null}

        {oidc && allowPasswordLogin ? (
          <div className="my-5 flex items-center gap-3 text-xs text-muted-foreground">
            <span className="h-px flex-1 bg-border" />
            <span>{t("orDivider")}</span>
            <span className="h-px flex-1 bg-border" />
          </div>
        ) : null}

        {allowPasswordLogin ? (
          <form action={formAction} className="space-y-4">
            {next ? <input type="hidden" name="next" value={next} /> : null}
            <input
              type="hidden"
              name="detectedTimeZone"
              value={detectedTimeZone ?? ""}
            />
            {isSignup && (
              <Input
                label={t("name")}
                id="name"
                name="name"
                type="text"
                autoComplete="name"
              />
            )}

            <Input
              label={t("email")}
              id="email"
              name="email"
              type="email"
              required
              autoComplete="email"
            />

            <div className="space-y-1.5">
              <PasswordInput
                label={t("password")}
                id="password"
                name="password"
                required
                minLength={isSignup ? PASSWORD_MIN_LENGTH : undefined}
                maxLength={PASSWORD_MAX_LENGTH}
                autoComplete={isSignup ? "new-password" : "current-password"}
              />
              {!isSignup ? (
                <div className="flex justify-end">
                  <Link
                    href={`/app/forgot-password${crossLinkQuery}`}
                    className="text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                  >
                    {t("forgotPasswordLink")}
                  </Link>
                </div>
              ) : null}
              {isSignup ? (
                <p className="text-xs text-muted-foreground">
                  {t("passwordHint", { min: PASSWORD_MIN_LENGTH })}
                </p>
              ) : null}
            </div>

            {state.error ? (
              <Alert variant="destructive">
                <AlertIcon />
                <AlertContent>
                  <AlertDescription>{state.error}</AlertDescription>
                </AlertContent>
              </Alert>
            ) : null}

            <SubmitButton
              pendingLabel={t("pending")}
              flash={false}
              className="w-full"
            >
              {isSignup ? t("createAccount") : t("signIn")}
            </SubmitButton>
            {isSignup ? (
              <p className="text-center text-xs leading-5 text-muted-foreground">
                {t("agreementPrefix")}{" "}
                <Link
                  href="/terms"
                  className="underline underline-offset-4 hover:text-foreground"
                >
                  {t("terms")}
                </Link>{" "}
                {t("agreementAnd")}{" "}
                <Link
                  href="/privacy"
                  className="underline underline-offset-4 hover:text-foreground"
                >
                  {t("privacy")}
                </Link>
                {t("agreementSuffix")}
              </p>
            ) : null}
          </form>
        ) : null}
      </div>

      {allowPasswordLogin ? (
        <p className="mt-6 text-center text-sm text-muted-foreground">
          {isSignup ? (
            <>
              {t("hasAccount")}{" "}
              <Link
                href={`/app/login${crossLinkQuery}`}
                className="font-medium text-foreground underline-offset-4 hover:underline"
              >
                {t("signInLink")}
              </Link>
            </>
          ) : (
            <>
              {t("noAccount")}{" "}
              <Link
                href={`/app/signup${crossLinkQuery}`}
                className="font-medium text-foreground underline-offset-4 hover:underline"
              >
                {t("signUpLink")}
              </Link>
            </>
          )}
        </p>
      ) : null}
    </div>
  );
}
