import { z } from "zod";
import { saveAuditedSetting } from "@/lib/admin/audited-setting";
import { resolveRequestUser } from "@/lib/auth/request-user";
import { withRequestLogging } from "@/lib/observability/http";
import {
  flushOtlpNow,
  getOtlpExporter,
  enqueueOtlpLogSpan,
} from "@/lib/observability/otel";
import { authorizeLogs, LogAccessError } from "@/lib/observability/queries";
import {
  getOtlpSettings,
  invalidateOtlpSettings,
  maskOtlpHeaders,
  OTEL_SETTINGS_KEY,
  otelSettingsSchema,
} from "@/lib/observability/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ActionSchema = z
  .object({
    action: z.enum(["flush", "test"]),
  })
  .strict();

export const GET = withRequestLogging(
  "/api/v1/admin/observability/otel",
  async function GET(req: Request) {
    const user = await resolveRequestUser(req);
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
    try {
      await authorizeLogs({ adminId: user.id });
    } catch (error) {
      if (error instanceof LogAccessError) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }
      throw error;
    }

    const settings = await getOtlpSettings();
    const stats = getOtlpExporter().getStats();
    return Response.json(
      {
        settings: {
          ...settings,
          headers: maskOtlpHeaders(settings.headers),
        },
        stats,
      },
      { headers: { "cache-control": "no-store" } },
    );
  },
);

export const PUT = withRequestLogging(
  "/api/v1/admin/observability/otel",
  async function PUT(req: Request) {
    const user = await resolveRequestUser(req);
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
    try {
      await authorizeLogs({ adminId: user.id });
    } catch (error) {
      if (error instanceof LogAccessError) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }
      throw error;
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }
    const parsed = otelSettingsSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid OTel settings", issues: parsed.error.issues },
        { status: 400 },
      );
    }

    await saveAuditedSetting(
      OTEL_SETTINGS_KEY,
      JSON.stringify(parsed.data),
      user.id,
    );
    invalidateOtlpSettings();

    return Response.json(
      {
        settings: {
          ...parsed.data,
          headers: maskOtlpHeaders(parsed.data.headers),
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  },
);

export const POST = withRequestLogging(
  "/api/v1/admin/observability/otel",
  async function POST(req: Request) {
    const user = await resolveRequestUser(req);
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
    try {
      await authorizeLogs({ adminId: user.id });
    } catch (error) {
      if (error instanceof LogAccessError) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }
      throw error;
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }
    const parsed = ActionSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json({ error: "Invalid action" }, { status: 400 });
    }

    if (parsed.data.action === "test") {
      await enqueueOtlpLogSpan({
        domain: "system",
        eventName: "observability.otel.test",
        outcome: "success",
        durationMs: 1,
        occurredAt: new Date(),
      });
    }
    const result = await flushOtlpNow();
    return Response.json(
      {
        action: parsed.data.action,
        ...result,
        stats: getOtlpExporter().getStats(),
      },
      {
        status: result.error ? 502 : 200,
        headers: { "cache-control": "no-store" },
      },
    );
  },
);
