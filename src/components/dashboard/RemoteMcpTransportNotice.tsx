"use client";

import { useTranslations } from "next-intl";
import {
  Alert,
  AlertContent,
  AlertDescription,
  AlertIcon,
  AlertTitle,
} from "@/components/motion/alert";
import { isInsecureRemoteMcpUrl } from "@/lib/remote-mcp/url";

export function RemoteMcpTransportNotice({
  url,
  showHelp = false,
}: {
  url: string | null | undefined;
  showHelp?: boolean;
}) {
  const t = useTranslations("console.mcp");
  const insecure = isInsecureRemoteMcpUrl(url ?? "");

  if (!insecure && !showHelp) return null;

  return (
    <div className="space-y-2" data-testid="remote-mcp-transport-notice">
      {showHelp ? (
        <p className="text-xs leading-5 text-muted-foreground">
          {t("remoteTransportHelp")}
        </p>
      ) : null}
      {insecure ? (
        <Alert variant="warning">
          <AlertIcon />
          <AlertContent>
            <AlertTitle className="text-sm">
              {t("remoteTransportHttpTitle")}
            </AlertTitle>
            <AlertDescription className="text-xs leading-5 text-foreground/90">
              {t("remoteTransportHttpRisk")}
            </AlertDescription>
          </AlertContent>
        </Alert>
      ) : null}
    </div>
  );
}
