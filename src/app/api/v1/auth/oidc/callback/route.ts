import { completeOidcLogin } from "@/lib/auth/oidc";
import { withRequestLogging } from "@/lib/observability/http";

export const GET = withRequestLogging(
  "/api/v1/auth/oidc/callback",
  (req: Request) => completeOidcLogin(req),
);
