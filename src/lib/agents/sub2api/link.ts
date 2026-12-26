import "server-only";
import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import { z } from "zod";
import { resolvePrivateHostsSettings } from "@/lib/admin/settings";
import { fetchProviderModels } from "@/lib/agents/models-fetch";
import { revalidateProviderViews } from "@/lib/agents/provider-model-refresh";
import {
  createProvider,
  setProviderModels,
  updateProvider,
} from "@/lib/agents/provider-mutations";
import { secureSessionCookie } from "@/lib/auth/session-cookie";
import { db } from "@/lib/db";
import { logSystemEvent } from "@/lib/observability/system";
import {
  discoverAuthorizationServer,
  type AuthorizationServer,
} from "@/lib/remote-mcp/oauth/discovery";
import { oauthRequest } from "@/lib/remote-mcp/oauth/http";
import {
  makeAuthorizationProof,
  metadataDocument,
  oauthLocations,
} from "@/lib/remote-mcp/oauth/protocol";
import { decryptSecretText, encryptSecretText } from "@/lib/security/secrets";
import {
  resolveWorkspaceScope,
  type WorkspaceScope,
} from "@/lib/workspace/scope";
import {
  parseRemoteMcpPrivateHosts,
  type PrivateHostsPolicy,
} from "../../../../scripts/remote-mcp-private-hosts.mjs";
import type { AccountLinkFailureCode } from "./link-types";
import { sub2apiLinkPath, sub2apiService } from "./service";

const COOKIE = "tp_sub2api_link";
const PENDING_TTL_MS = 10 * 60_000;
const LINK_TIMEOUT_MS = 60_000;
const CREATE_KEY_TOOL = "user_create_api_key";
// Sub2API bounds a tool result to 2 MiB before the JSON-RPC envelope escapes it.
const MAX_RESULT_BYTES = 5 * 1024 * 1024;

class LinkFailure extends Error {
  constructor(readonly code: AccountLinkFailureCode) {
    super(code);
  }
}

const pendingSchema = z.object({
  state: z.string(),
  verifier: z.string(),
  clientId: z.string(),
  origin: z.string(),
  redirectUri: z.string(),
  userId: z.string(),
  workspaceId: z.string(),
  expiresAt: z.number(),
});
const profileSchema = z.object({ id: z.number().int().positive() });
const groupSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1),
  platform: z.string(),
  status: z.string(),
});
const keySchema = z.object({
  id: z.number().int().positive(),
  key: z.string().min(1),
});
type Group = z.infer<typeof groupSchema>;
type Transport = {
  signal: AbortSignal;
  privateHosts: PrivateHostsPolicy | null;
};
/** A group with a working key and the models that key can use. */
type IssuedGroup = {
  group: Group;
  connection: { format: string; baseUrl: string };
  key: z.infer<typeof keySchema>;
  models: string[];
};

/** How ToolPlane talks to a group's platform; null when it has no chat protocol. */
function groupConnection(platform: string, origin: string) {
  if (platform === "typesafe") return null;
  // The Anthropic client appends /v1/messages itself.
  if (platform === "anthropic") return { format: "anthropic", baseUrl: origin };
  return {
    format: platform === "openai" ? "openai-responses" : "openai",
    baseUrl: `${origin}/v1`,
  };
}

function providersPage(slug: string, params: Record<string, string>) {
  const url = new URL(
    `/app/${encodeURIComponent(slug)}/providers`,
    oauthLocations().origin,
  );
  url.search = new URLSearchParams(params).toString();
  return redirect(url.href);
}

function redirect(location: string) {
  return new Response(null, {
    status: 302,
    headers: {
      location,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

async function transport(timeoutMs: number): Promise<Transport> {
  return {
    signal: AbortSignal.timeout(timeoutMs),
    privateHosts: parseRemoteMcpPrivateHosts(
      (await resolvePrivateHostsSettings()).value,
    ),
  };
}

function fail(scope: WorkspaceScope, event: string, error: unknown) {
  const code = error instanceof LinkFailure ? error.code : "link_failed";
  logSystemEvent(event, {
    workspaceId: scope.id,
    actorId: scope.actorUserId,
    errorCode: code,
    error,
  });
  return providersPage(scope.slug, { linkError: code });
}

export async function beginSub2apiLink(userId: string, slug: string) {
  const scope = await resolveWorkspaceScope({ slug }, userId);
  if (!scope) return redirect(`${oauthLocations().origin}/app`);
  try {
    const service = sub2apiService();
    if (!service) throw new LinkFailure("link_unavailable");
    const network = await transport(12_000);
    const server = await discoverAuthorizationServer(
      service.origin,
      network.signal,
      network.privateHosts,
    );
    if (!server.registration) throw new LinkFailure("link_unavailable");
    const redirectUri = `${oauthLocations().origin}${sub2apiLinkPath(slug)}/callback`;
    // Sub2API client IDs are self-contained, so there is no registration to keep.
    const { data } = await oauthRequest(server.registration, {
      ...network,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: metadataDocument().client_name,
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    const clientId = z.string().min(1).parse(data.client_id);
    const { state, verifier, challenge } = makeAuthorizationProof();
    const url = new URL(server.authorize);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: resourceUrl(service.origin),
      scope: "mcp",
      state,
      code_challenge_method: "S256",
      code_challenge: challenge,
    }).toString();
    const pending: z.infer<typeof pendingSchema> = {
      state,
      verifier,
      clientId,
      origin: service.origin,
      redirectUri,
      userId,
      workspaceId: scope.id,
      expiresAt: Date.now() + PENDING_TTL_MS,
    };
    (await cookies()).set(
      COOKIE,
      Buffer.from(
        JSON.stringify(encryptSecretText(JSON.stringify(pending))),
      ).toString("base64url"),
      {
        httpOnly: true,
        secure: secureSessionCookie(oauthLocations().origin),
        sameSite: "lax",
        path: sub2apiLinkPath(slug),
        maxAge: PENDING_TTL_MS / 1000,
      },
    );
    return redirect(url.href);
  } catch (error) {
    return fail(scope, "providers.account_link.start_failed", error);
  }
}

export async function finishSub2apiLink(
  userId: string,
  slug: string,
  params: URLSearchParams,
) {
  const scope = await resolveWorkspaceScope({ slug }, userId);
  if (!scope) return redirect(`${oauthLocations().origin}/app`);
  try {
    const pending = await takePending(slug);
    if (
      pending?.userId !== userId ||
      pending.workspaceId !== scope.id ||
      pending.expiresAt <= Date.now() ||
      pending.origin !== sub2apiService()?.origin ||
      pending.state !== params.get("state")
    )
      throw new LinkFailure("link_expired");
    if (params.has("error"))
      throw new LinkFailure(
        params.get("error") === "access_denied" ? "link_denied" : "link_failed",
      );
    const code = params.get("code");
    if (!code || code.length > 8192) throw new LinkFailure("link_failed");
    const network = await transport(LINK_TIMEOUT_MS);
    const server = await discoverAuthorizationServer(
      pending.origin,
      network.signal,
      network.privateHosts,
    );
    const resource = resourceUrl(pending.origin);
    const { data } = await oauthRequest(
      server.token,
      formRequest(network, {
        grant_type: "authorization_code",
        client_id: pending.clientId,
        code,
        code_verifier: pending.verifier,
        redirect_uri: pending.redirectUri,
        resource,
      }),
    );
    const token = z.string().min(1).safeParse(data.access_token).data;
    if (!token) throw new LinkFailure("link_expired");
    let providerIds: string[];
    try {
      providerIds = await linkGroups(
        scope,
        pending.origin,
        new AccountClient(resource, token, network),
      );
    } finally {
      await revoke(scope, server, pending.clientId, token);
    }
    revalidateProviderViews(slug);
    return providersPage(slug, {
      provider: providerIds[0],
      linked: String(providerIds.length),
    });
  } catch (error) {
    return fail(scope, "providers.account_link.failed", error);
  }
}

function resourceUrl(origin: string) {
  return `${origin}/api/v1/mcp`;
}

function formRequest(network: Transport, fields: Record<string, string>) {
  return {
    ...network,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  };
}

/** Reads the pending authorization and clears it, so each one is used once. */
async function takePending(slug: string) {
  const store = await cookies();
  const raw = store.get(COOKIE)?.value;
  if (!raw) return null;
  store.set(COOKIE, "", { path: sub2apiLinkPath(slug), maxAge: 0 });
  try {
    return pendingSchema.parse(
      JSON.parse(
        decryptSecretText(JSON.parse(Buffer.from(raw, "base64url").toString())),
      ),
    );
  } catch {
    return null;
  }
}

/** Ends the grant: ToolPlane keeps only the keys it created. */
async function revoke(
  scope: WorkspaceScope,
  server: AuthorizationServer,
  clientId: string,
  token: string,
) {
  try {
    if (!server.revoke) throw new Error("No revocation endpoint");
    const { status } = await oauthRequest(
      server.revoke,
      formRequest(await transport(8_000), { client_id: clientId, token }),
    );
    if (status !== 200) throw new Error(`Revocation returned HTTP ${status}`);
  } catch (error) {
    logSystemEvent("providers.account_link.revoke_failed", {
      workspaceId: scope.id,
      actorId: scope.actorUserId,
      error,
    });
  }
}

/** Sub2API's stateless management MCP, called as the consenting user. */
class AccountClient {
  constructor(
    private readonly resource: string,
    private readonly token: string,
    private readonly network: Transport,
  ) {}

  async tools(): Promise<string[]> {
    const result = z
      .object({ tools: z.array(z.object({ name: z.string() })) })
      .parse(await this.rpc("tools/list", {}));
    return result.tools.map(({ name }) => name);
  }

  async call<T>(
    schema: z.ZodType<T>,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const result = z
      .object({
        isError: z.boolean().optional(),
        content: z.array(z.object({ text: z.string() })).min(1),
      })
      .parse(await this.rpc("tools/call", { name, arguments: args }));
    // Result text can hold a new key, so it never reaches an error message.
    if (result.isError) throw new Error(`${name} was rejected`);
    const { result: envelope } = z
      .object({ result: z.object({ data: z.unknown() }) })
      .parse(JSON.parse(result.content[0].text));
    return schema.parse(envelope.data);
  }

  async deleteKey(id: number | string) {
    await this.call(z.unknown(), "user_delete_api_key", { id: Number(id) });
  }

  private async rpc(method: string, params: Record<string, unknown>) {
    const { status, data } = await oauthRequest(this.resource, {
      ...this.network,
      maxBytes: MAX_RESULT_BYTES,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (status !== 200 || !data.result)
      throw new Error(`${method} failed with HTTP ${status}`);
    return data.result;
  }
}

/** Gives every usable group its own key and model provider. */
async function linkGroups(
  scope: WorkspaceScope,
  origin: string,
  account: AccountClient,
): Promise<string[]> {
  // Checked first so a read-only grant gets its own message.
  if (!(await account.tools()).includes(CREATE_KEY_TOOL))
    throw new LinkFailure("link_read_only");
  const [profile, groups] = await Promise.all([
    account.call(profileSchema, "user_get_profile"),
    account.call(z.array(groupSchema), "user_list_groups"),
  ]);
  const issued = await Promise.all(
    groups
      .filter(({ status }) => status === "active")
      .map((group) => issueKey(scope, origin, account, group)),
  );
  const providerIds: string[] = [];
  for (const item of issued) {
    if (!item) continue;
    const id = await saveProvider(scope, account, {
      ...item,
      linkKey: `${origin}#${profile.id}:${item.group.id}`,
    });
    if (id) providerIds.push(id);
  }
  if (!providerIds.length)
    throw new LinkFailure(
      issued.some(Boolean) ? "link_failed" : "link_no_models",
    );
  return providerIds;
}

async function discardKey(
  scope: WorkspaceScope,
  account: AccountClient,
  id: number | string,
) {
  try {
    await account.deleteKey(id);
  } catch (error) {
    logSystemEvent("providers.account_link.key_cleanup_failed", {
      workspaceId: scope.id,
      actorId: scope.actorUserId,
      error,
    });
  }
}

async function issueKey(
  scope: WorkspaceScope,
  origin: string,
  account: AccountClient,
  group: Group,
): Promise<IssuedGroup | null> {
  const connection = groupConnection(group.platform, origin);
  if (!connection) return null;
  try {
    const key = await account.call(keySchema, CREATE_KEY_TOOL, {
      idempotency_key: randomUUID(),
      body: {
        name: `ToolPlane · ${scope.name}`.slice(0, 100),
        group_id: group.id,
      },
    });
    const result = await fetchProviderModels({
      ...connection,
      apiKey: key.key,
    });
    if (result.ok) return { group, connection, key, models: result.models };
    await discardKey(scope, account, key.id);
    logSystemEvent("providers.account_link.group_skipped", {
      workspaceId: scope.id,
      actorId: scope.actorUserId,
      attributes: { groupId: group.id, reason: result.reason },
    });
  } catch (error) {
    logSystemEvent("providers.account_link.group_failed", {
      workspaceId: scope.id,
      actorId: scope.actorUserId,
      error,
      attributes: { groupId: group.id },
    });
  }
  return null;
}

async function saveProvider(
  scope: WorkspaceScope,
  account: AccountClient,
  {
    group,
    connection,
    key,
    models,
    linkKey,
  }: IssuedGroup & { linkKey: string },
): Promise<string | null> {
  const credential = {
    ...connection,
    apiKey: key.key,
    linkedKeyId: String(key.id),
  };
  try {
    // Linking the same account again replaces its key and keeps the provider,
    // so Agents and assistants that use it are unaffected.
    const existing = await db.modelProvider.findFirst({
      where: { workspaceId: scope.id, linkKey },
      select: { id: true, name: true, linkedKeyId: true },
    });
    let id = existing?.id;
    if (existing)
      await updateProvider(scope, existing.id, {
        name: existing.name,
        ...credential,
      });
    else
      id = (
        await createProvider(scope, {
          name: await availableName(
            scope.id,
            // Group first: the model picker labels providers by their first letters.
            `${group.name} · ${sub2apiService()?.name}`,
          ),
          linkKey,
          ...credential,
        })
      ).id;
    if (!id) return null;
    if (existing?.linkedKeyId)
      await discardKey(scope, account, existing.linkedKeyId);
    await setProviderModels(scope.id, id, models);
    return id;
  } catch (error) {
    const saved = await db.modelProvider.findFirst({
      where: { workspaceId: scope.id, linkKey, linkedKeyId: String(key.id) },
      select: { id: true },
    });
    if (!saved) await discardKey(scope, account, key.id);
    logSystemEvent("providers.account_link.group_failed", {
      workspaceId: scope.id,
      actorId: scope.actorUserId,
      error,
      attributes: { groupId: group.id },
    });
    return saved?.id ?? null;
  }
}

/** Another member may have linked an account with the same group names. */
async function availableName(workspaceId: string, base: string) {
  const taken = new Set(
    (
      await db.modelProvider.findMany({
        where: { workspaceId, name: { startsWith: base } },
        select: { name: true },
      })
    ).map(({ name }) => name),
  );
  let name = base;
  for (let suffix = 2; taken.has(name); suffix++) name = `${base} (${suffix})`;
  return name;
}
