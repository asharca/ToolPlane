// @vitest-environment node
import { randomUUID } from "node:crypto";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { beginSub2apiLink, finishSub2apiLink } from "@/lib/agents/sub2api/link";
import { db } from "@/lib/db";
import { oauthRequest } from "@/lib/remote-mcp/oauth/http";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      jar.has(name) ? { name, value: jar.get(name) } : undefined,
    set: (name: string, value: string) =>
      value ? jar.set(name, value) : jar.delete(name),
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/remote-mcp/oauth/http", () => ({ oauthRequest: vi.fn() }));

const run = randomUUID();
const slug = `link-${run}`;
const origin = `https://${run}.models.test`;
const accountId = 7;
let owner: string;
let member: string;
let outsider: string;
let workspaceId: string;
let nextKeyId = 1;
/** Keys that exist on the fake Sub2API instance, by ID. */
const keys = new Map<number, { key: string; groupId: number }>();
let grant: { readOnly: boolean; revoked: boolean };

const groups = [
  { id: 1, name: "GPT", platform: "openai", status: "active" },
  { id: 2, name: "Claude", platform: "anthropic", status: "active" },
  { id: 3, name: "Jev", platform: "typesafe", status: "active" },
  { id: 4, name: "Broken", platform: "zhipu", status: "active" },
  { id: 5, name: "Off", platform: "openai", status: "inactive" },
];

function callTool(name: string, args: Record<string, never>) {
  if (name === "user_get_profile") return { id: accountId };
  if (name === "user_list_groups") return groups;
  if (name === "user_delete_api_key") {
    keys.delete(args.id);
    return { message: "deleted" };
  }
  const body = args.body as { group_id: number };
  const id = nextKeyId++;
  keys.set(id, { key: `sk-${run}-${id}`, groupId: body.group_id });
  return { id, key: `sk-${run}-${id}` };
}

vi.mocked(oauthRequest).mockImplementation(async (target, options = {}) => {
  const url = new URL(target);
  const ok = (data: Record<string, unknown>, status = 200) => ({
    status,
    challenge: undefined,
    data,
  });
  const form = new URLSearchParams(options.body);
  switch (url.pathname) {
    case "/.well-known/oauth-authorization-server":
      return ok({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        revocation_endpoint: `${origin}/revoke`,
        code_challenge_methods_supported: ["S256"],
      });
    case "/register":
      return ok({ client_id: "client" }, 201);
    case "/token":
      return form.get("code") === "good"
        ? ok({ access_token: "account-token" })
        : ok({}, 400);
    case "/revoke":
      grant.revoked = form.get("token") === "account-token";
      return ok({});
  }
  expect(grant.revoked).toBe(false);
  const { method, params } = JSON.parse(options.body ?? "");
  const result =
    method === "tools/list"
      ? {
          tools: [
            { name: "user_get_profile" },
            ...(grant.readOnly ? [] : [{ name: "user_create_api_key" }]),
          ],
        }
      : {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                http_status: 200,
                result: {
                  code: 0,
                  data: callTool(params.name, params.arguments),
                },
              }),
            },
          ],
        };
  return ok({ jsonrpc: "2.0", id: 1, result });
});

async function begin(userId: string) {
  const response = await beginSub2apiLink(userId, slug);
  return new URL(response.headers.get("location") ?? "");
}

async function finish(userId: string, params: Record<string, string>) {
  const response = await finishSub2apiLink(
    userId,
    slug,
    new URLSearchParams(params),
  );
  return new URL(response.headers.get("location") ?? "");
}

async function link(userId: string) {
  const state = (await begin(userId)).searchParams.get("state") ?? "";
  return finish(userId, { state, code: "good" });
}

const providers = () =>
  db.modelProvider.findMany({
    where: { workspaceId },
    orderBy: { name: "asc" },
  });

beforeAll(async () => {
  vi.stubEnv("TOOLPLANE_SUB2API_URL", origin);
  vi.stubEnv("TOOLPLANE_SUB2API_NAME", "Models");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      const secret =
        headers.get("x-api-key") ??
        headers.get("authorization")?.replace("Bearer ", "");
      const key = [...keys.values()].find((item) => item.key === secret);
      return key && key.groupId !== 4
        ? Response.json({ data: [{ id: `model-${key.groupId}` }] })
        : new Response(null, { status: 503 });
    }),
  );
  const users = await Promise.all(
    ["owner", "member", "outsider"].map((name) =>
      db.user.create({ data: { email: `${name}-${run}@example.com` } }),
    ),
  );
  [owner, member, outsider] = users.map(({ id }) => id);
  workspaceId = (
    await db.workspace.create({
      data: {
        slug,
        name: "Link",
        ownerId: owner,
        members: {
          create: [
            { userId: owner, role: "owner" },
            { userId: member, role: "member" },
          ],
        },
      },
    })
  ).id;
});

beforeEach(async () => {
  jar.clear();
  keys.clear();
  grant = { readOnly: false, revoked: false };
  await db.modelProvider.deleteMany({ where: { workspaceId } });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await db.workspace.deleteMany({ where: { id: workspaceId } });
  await db.user.deleteMany({
    where: { id: { in: [owner, member, outsider] } },
  });
});

describe("Sub2API account linking", () => {
  it("adds one provider per usable group and keeps no other key or grant", async () => {
    const result = await link(owner);
    expect(result.searchParams.get("linked")).toBe("2");
    expect(await providers()).toMatchObject([
      {
        name: "Claude · Models",
        format: "anthropic",
        baseUrl: origin,
        models: ["model-2"],
      },
      {
        name: "GPT · Models",
        format: "openai-responses",
        baseUrl: `${origin}/v1`,
        models: ["model-1"],
      },
    ]);
    expect([...keys.values()].map(({ groupId }) => groupId).sort()).toEqual([
      1, 2,
    ]);
    expect(grant.revoked).toBe(true);
  });

  it("replaces the keys of the same account and keeps its renamed providers", async () => {
    await link(owner);
    const before = await providers();
    await db.modelProvider.update({
      where: { id: before[0].id },
      data: { name: "Renamed" },
    });
    grant.revoked = false;
    await link(member);
    const after = await providers();
    expect(after.map(({ id }) => id).sort()).toEqual(
      before.map(({ id }) => id).sort(),
    );
    expect(after.find(({ id }) => id === before[0].id)?.name).toBe("Renamed");
    expect(after.map(({ apiKey }) => apiKey).sort()).toEqual(
      [...keys.values()].map(({ key }) => key).sort(),
    );
    expect(after[0].apiKey).not.toBe(before[0].apiKey);
  });

  it("reports a read-only grant, revokes it and creates nothing", async () => {
    grant.readOnly = true;
    const result = await link(owner);
    expect(result.searchParams.get("linkError")).toBe("link_read_only");
    expect(grant.revoked).toBe(true);
    expect(keys.size).toBe(0);
    expect(await providers()).toEqual([]);
  });

  it("rejects outsiders and callbacks that this user did not start", async () => {
    expect((await begin(outsider)).pathname).toBe("/app");

    const state = (await begin(owner)).searchParams.get("state") ?? "";
    const started = new Map(jar);
    const attempts: Array<[string, Record<string, string>]> = [
      [member, { state, code: "good" }],
      [owner, { state: "forged", code: "good" }],
    ];
    for (const [userId, params] of attempts) {
      for (const [name, value] of started) jar.set(name, value);
      const result = await finish(userId, params);
      expect(result.searchParams.get("linkError")).toBe("link_expired");
    }
    // The first callback consumed the pending authorization.
    const replay = await finish(owner, { state, code: "good" });
    expect(replay.searchParams.get("linkError")).toBe("link_expired");
    expect(keys.size).toBe(0);
    expect(await providers()).toEqual([]);
  });
});
