import { beginOidcLogin } from "@/lib/auth/oidc";
import { withRequestLogging } from "@/lib/observability/http";

export const GET = withRequestLogging(
  "/api/v1/auth/oidc/start",
  (req: Request) => beginOidcLogin(req),
);
