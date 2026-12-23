"use client";

import { useEffect, useMemo, useState } from "react";
import { QrCode } from "lucide-react";
import { encode } from "uqr";
import { AnimatedQrCode } from "@/components/motion/qr-code";

export function QrPairingDisplay({
  payload,
  label,
  emptyLabel,
  errorLabel,
}: {
  payload?: string | null;
  label: string;
  emptyLabel: string;
  errorLabel: string;
}) {
  const current = payload?.trim() ?? "";

  const valid = useMemo(() => {
    if (!current) return false;
    try {
      encode(current, { ecc: "M", border: 0 });
      return true;
    } catch {
      return false;
    }
  }, [current]);

  const [revealedPayload, setRevealedPayload] = useState("");
  useEffect(() => {
    if (!valid || !current) {
      setRevealedPayload("");
      return;
    }
    const frame = requestAnimationFrame(() => {
      setRevealedPayload(current);
    });
    return () => cancelAnimationFrame(frame);
  }, [current, valid]);

  const error = current && !valid ? errorLabel : null;

  return (
    <div className="flex min-h-56 items-center justify-center rounded-xl border border-border bg-card p-3">
      {current && valid ? (
        <div className="space-y-2 text-center">
          <AnimatedQrCode
            key={current}
            value={current}
            shown={revealedPayload === current}
            variant="swarm"
            size={184}
            ink="#18181b"
            paper="#ffffff"
            labels={{ label }}
            className="mx-auto rounded-xl"
          />
          <div className="text-[11px] font-medium text-muted-foreground">
            {label}
          </div>
        </div>
      ) : (
        <div className="flex size-[184px] flex-col items-center justify-center rounded-xl border border-dashed border-border text-center text-xs text-muted-foreground">
          <QrCode className="mb-2 size-8 text-muted-foreground" />
          {error ?? emptyLabel}
        </div>
      )}
    </div>
  );
}
