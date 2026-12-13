import { z } from "zod";
import { resolveRequestUser } from "@/lib/auth/request-user";
import { withRequestLogging } from "@/lib/observability/http";
import {
  CONTROL_DOMAINS,
  type ControlDomain,
  ControlError,
  resolveUserControlCaller,
} from "@/lib/control/types";
import {
  executeControlOperation,
  listControlCatalog,
} from "@/lib/control/registry";
import {
  controlJsonResponse,
  handleControlRouteError,
  readControlJsonBody,
} from "@/lib/control/http";

export const runtime = "nodejs";
export const maxDuration = 300;

type Context = { params: Promise<{ slug: string }> };

const ExecuteBodySchema = z
  .object({
    action: z.string().trim().min(1).max(120),
    input: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/control",
  async function GET(req: Request, { params }: Context) {
    const user = await resolveRequestUser(req);
    if (!user) {
      return controlJsonResponse(
        { error: "unauthorized", message: "Authentication required." },
        401,
      );
    }
    const { slug } = await params;
    const caller = await resolveUserControlCaller(user.id, slug);
    if (!caller) {
      return controlJsonResponse(
        { error: "not_found", message: "Workspace not found." },
        404,
      );
    }
    const rawDomain = new URL(req.url).searchParams.get("domain")?.trim();
    let domain: ControlDomain | undefined;
    if (rawDomain) {
      if (!(CONTROL_DOMAINS as readonly string[]).includes(rawDomain)) {
        return controlJsonResponse(
          {
            error: "invalid_domain",
            message: `Unknown domain: ${rawDomain}`,
            domains: CONTROL_DOMAINS,
          },
          400,
        );
      }
      domain = rawDomain as ControlDomain;
    }
    const actions = listControlCatalog({ domain, callerKind: "user" });
    return controlJsonResponse({
      workspaceSlug: caller.workspaceSlug,
      domains: CONTROL_DOMAINS,
      count: actions.length,
      actions,
    });
  },
);

export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/control",
  async function POST(req: Request, { params }: Context) {
    const user = await resolveRequestUser(req);
    if (!user) {
      return controlJsonResponse(
        { error: "unauthorized", message: "Authentication required." },
        401,
      );
    }
    const { slug } = await params;
    const caller = await resolveUserControlCaller(user.id, slug);
    if (!caller) {
      return controlJsonResponse(
        { error: "not_found", message: "Workspace not found." },
        404,
      );
    }
    try {
      const raw = await readControlJsonBody(req);
      const parsed = ExecuteBodySchema.safeParse(raw);
      if (!parsed.success) {
        throw new ControlError(
          "invalid_arguments",
          "Body must be { action: string, input?: object }.",
          400,
        );
      }
      const result = await executeControlOperation(
        caller,
        parsed.data.action,
        parsed.data.input,
      );
      return controlJsonResponse({
        ok: true,
        action: parsed.data.action,
        result,
      });
    } catch (error) {
      return handleControlRouteError(error, {
        route: "/api/v1/workspaces/[slug]/control",
        workspaceSlug: slug,
        actorId: user.id,
      });
    }
  },
);
