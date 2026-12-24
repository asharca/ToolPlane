import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const navigationState = {
  pathname: "/app/acme/work",
  routerPush: vi.fn(),
  routerRefresh: vi.fn(),
  routerReplace: vi.fn(),
};

vi.mock("next/navigation", () => ({
  usePathname: () => navigationState.pathname,
  useParams: () => ({ workspace: "acme" }),
  useRouter: () => ({
    push: navigationState.routerPush,
    refresh: navigationState.routerRefresh,
    replace: navigationState.routerReplace,
  }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/plugins/actions", () => ({
  pluginUpdateCountAction: vi.fn().mockResolvedValue(0),
}));

vi.mock("@/lib/auth/actions", () => ({
  createTokenAction: vi.fn().mockResolvedValue({}),
  revokeTokenAction: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/external-apps/actions", () => ({
  createExternalAppKeyAction: vi
    .fn()
    .mockResolvedValue({ ok: true, value: "ext_test" }),
  deleteExternalAppAction: vi.fn().mockResolvedValue({ ok: true, value: true }),
  revokeExternalAppKeyAction: vi
    .fn()
    .mockResolvedValue({ ok: true, value: true }),
  setExternalAppActiveAction: vi
    .fn()
    .mockResolvedValue({ ok: true, value: true }),
  updateExternalAppAction: vi.fn().mockResolvedValue({ ok: true, value: true }),
  updateExternalAppWidgetAction: vi
    .fn()
    .mockResolvedValue({ ok: true, value: true }),
  rotateExternalAppWidgetIdAction: vi
    .fn()
    .mockResolvedValue({ ok: true, value: "tpw_123" }),
}));

vi.mock("@/lib/agents/config-actions", () => ({
  prepareAgentRevisionAction: vi.fn().mockResolvedValue({
    expectedRevisionId: "rev-1",
    configJson: "{}",
  }),
  publishAgentRevisionAction: vi
    .fn()
    .mockResolvedValue({ revisionId: "rev-2" }),
  updateAgentAction: vi.fn().mockResolvedValue({ savedAt: 1 }),
}));

const personalSettingsMocks = vi.hoisted(() => ({
  listApiTokens: vi.fn(),
  listWorkspaceTokens: vi.fn(),
  resolveWorkspaceScope: vi.fn(),
  userFindUnique: vi.fn(),
}));

vi.mock("@/lib/auth/tokens", () => ({
  listApiTokens: personalSettingsMocks.listApiTokens,
  listWorkspaceTokens: personalSettingsMocks.listWorkspaceTokens,
}));

vi.mock("@/lib/workspace/scope", () => ({
  resolveWorkspaceScope: personalSettingsMocks.resolveWorkspaceScope,
}));

vi.mock("@/lib/db", () => ({
  db: {
    user: { findUnique: personalSettingsMocks.userFindUnique },
    deployment: { findMany: vi.fn().mockResolvedValue([]) },
    agent: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

vi.mock("@/components/timezone/TimeZoneSettings", () => ({
  TimeZoneSettings: () => null,
}));
vi.mock("@/components/layout/LocaleSwitcher", () => ({
  LocaleSwitcher: () => null,
}));
vi.mock("@/components/theme/ThemeToggle", () => ({
  ThemeToggle: () => null,
}));
vi.mock("@/components/auth/PasswordRecoveryForms", () => ({
  ChangePasswordForm: () => null,
}));

vi.mock("next-intl/server", () => ({
  getLocale: vi.fn().mockResolvedValue("en"),
  getTranslations: vi.fn(async (namespace: string) => {
    const parts = namespace.split(".");
    let node: unknown = messages;
    for (const part of parts) {
      node =
        node && typeof node === "object"
          ? (node as Record<string, unknown>)[part]
          : undefined;
    }
    const dict =
      node && typeof node === "object" ? (node as Record<string, unknown>) : {};
    return (key: string) => {
      const value = dict[key];
      return typeof value === "string" ? value : key;
    };
  }),
}));

import messages from "../../messages/en.json";
import { NextIntlClientProvider } from "next-intl";
import { AnimatedSidebarProvider } from "@/components/motion/animated-sidebar";
import { CenterMorphModal } from "@/components/motion/center-morph-modal";
import { DashboardSidebar } from "@/components/dashboard/DashboardSidebar";
import { AccessKeysHub } from "@/components/dashboard/AccessKeysHub";
import { PersonalSettingsContent } from "@/components/dashboard/PersonalSettingsContent";
import { TokenManager } from "@/components/dashboard/TokenManager";
import { safeRandomUUID } from "@/lib/client/uuid";
import { AgentSettings } from "@/components/dashboard/agents/AgentSettings";
import { ExternalAppDetailView } from "@/components/dashboard/external-apps/ExternalAppDetail";
import type { AgentRevisionConfig } from "@/lib/agents/revision-types";

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  navigationState.pathname = "/app/acme/work";
});

function renderWithIntl(ui: React.ReactElement) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

function renderSidebar(pathname: string) {
  navigationState.pathname = pathname;
  return render(
    <AnimatedSidebarProvider defaultOpen>
      <DashboardSidebar
        slug="acme"
        workspaceName="Acme"
        userLabel="Alice"
        workspaces={[{ id: "ws-1", slug: "acme", name: "Acme" }]}
        quota={{ used: 1, limit: 10 }}
      />
    </AnimatedSidebarProvider>,
  );
}

function makeAgentSettingsProps(
  overrides: Partial<React.ComponentProps<typeof AgentSettings>> = {},
): React.ComponentProps<typeof AgentSettings> {
  return {
    slug: "acme",
    agentId: "agent-1",
    agentName: "Ops Bot",
    ready: true,
    channelSettings: { connections: [] },
    settings: {
      workspaceId: "ws-1",
      name: "Ops Bot",
      description: "Helps ops",
      runtimeKind: "pi-sdk",
      systemPrompt: "Be concise.",
      contextFiles: true,
      disabledBuiltinTools: [],
      optionalBuiltinTools: [],
      providerId: "prov-1",
      model: "gpt-4o",
      reasoningEffort: null,
      toolApproval: { mode: "off" },
      secretObfuscation: true,
      advisor: null,
      maxSteps: 10,
      taskTimeoutSeconds: null,
      defaultTaskTimeoutSeconds: 300,
      mcpToolTimeoutSeconds: null,
      providers: [
        {
          id: "prov-1",
          name: "OpenAI",
          format: "openai",
          models: ["gpt-4o"],
        },
      ],
      deployments: [],
      skills: [],
      piPackages: [],
      pluginCatalog: [],
      pluginDeployments: [],
      ownSandbox: null,
      externalSandboxes: [],
      computer: null,
      desktop: { available: false, enabled: false },
      agentQuota: { used: 1, limit: 10 },
      publishedRevision: null,
      canManageCredentials: true,
      canManageAgents: true,
      canApprovePluginSync: true,
    },
    ...overrides,
  };
}

function makePublishedConfig(
  overrides: Partial<
    Extract<AgentRevisionConfig, { runtimeKind: "pi-sdk" }>
  > = {},
): Extract<AgentRevisionConfig, { runtimeKind: "pi-sdk" }> {
  return {
    schemaVersion: 1,
    runtimeKind: "pi-sdk",
    systemPrompt: "Be concise.",
    contextFiles: true,
    providerId: "prov-1",
    model: "gpt-4o",
    modelProviderIds: ["prov-1"],
    reasoningEffort: "medium",
    toolApproval: { mode: "off" },
    secretObfuscation: true,
    maxSteps: 10,
    disabledBuiltinTools: [],
    optionalBuiltinTools: [],
    sandboxTemplateId: null,
    environment: {
      kind: "docker",
      image: "node:22",
      network: "none",
      piVersion: "1.0.0",
      initialSnapshot: null,
      credentialReferences: [],
    },
    externalSandboxes: [],
    skills: [],
    nativeSubagentPolicy: { maxConcurrency: 1, maxDepth: 1 },
    knowledgeBaseIds: [],
    packages: [],
    mcpGrants: [],
    a2a: {
      inboundEnabled: false,
      outboundEnabled: false,
      policy: {
        schemaVersion: 1,
        targets: [],
      },
    },
    ...overrides,
  };
}

function stubAgentSettingsFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/stream-rules")) {
        return new Response(JSON.stringify({ streamRules: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/subagents")) {
        return new Response(
          JSON.stringify({
            native: false,
            nativePolicy: { maxConcurrency: 1, maxDepth: 1 },
            agents: [],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
}

describe("Console progressive disclosure & key consolidation", () => {
  it("hides secondary sidebar items by default, persists toggle, and highlights Access & Keys on settings/tokens", async () => {
    const user = userEvent.setup();
    const { unmount } = renderSidebar("/app/acme/settings");

    expect(
      screen.getByRole("link", { name: "Assistants" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Agents" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "MCP" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Plugins" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      screen.queryByRole("link", { name: "Access & Keys" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Sandboxes" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Manage/i }));
    expect(
      screen.getByRole("link", { name: "Access & Keys" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sandboxes" })).toBeInTheDocument();
    expect(localStorage.getItem("toolplane:sidebar-more:acme")).toBe("true");

    unmount();
    localStorage.clear();

    renderSidebar("/app/acme/settings/tokens");
    const accessLink = screen.getByRole("link", { name: "Access & Keys" });
    expect(accessLink).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Settings" })).not.toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("collapses AgentSettings advanced group by default and resolves both toolApproval and streamRules to merged governance view", async () => {
    stubAgentSettingsFetch();
    const user = userEvent.setup();

    const { unmount } = render(
      <CenterMorphModal open>
        <AgentSettings {...makeAgentSettingsProps()} />
      </CenterMorphModal>,
    );
    const nav = screen.getByRole("navigation", {
      name: "Agent configuration",
    });

    expect(nav.querySelector('button[aria-current="page"]')).toHaveTextContent(
      "Basic",
    );
    expect(
      screen.queryByRole("button", { name: "Sandboxes" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Tool Governance & Approvals" }),
    ).not.toBeInTheDocument();

    // Verify toolDiscoveryMode is exposed under MCP section
    await user.click(screen.getByRole("button", { name: "MCP" }));
    expect(screen.getByText("Tool discovery mode")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Basic" }));

    const toggle = screen.getByRole("button", {
      name: "Advanced Governance & Ops",
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByRole("button", { name: "Tool Governance & Approvals" }),
    ).toBeInTheDocument();

    unmount();

    render(
      <CenterMorphModal open>
        <AgentSettings
          {...makeAgentSettingsProps({ initialSettingsTab: "streamRules" })}
        />
      </CenterMorphModal>,
    );
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Advanced Governance & Ops" }),
      ).toHaveAttribute("aria-expanded", "true");
    });
    expect(
      screen.getByRole("button", { name: "Tool Governance & Approvals" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      screen.getByRole("heading", { name: "Tool Governance & Approvals" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Approval mode")).toBeInTheDocument();
    expect(screen.getByText("Streaming rules")).toBeInTheDocument();
  });

  it("auto-expands AgentSettings advanced group when an advanced field becomes dirty", async () => {
    stubAgentSettingsFetch();
    const user = userEvent.setup();
    render(
      <CenterMorphModal open>
        <AgentSettings {...makeAgentSettingsProps()} />
      </CenterMorphModal>,
    );

    const toggle = screen.getByRole("button", {
      name: "Advanced Governance & Ops",
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    // Open Advanced via mobile/hidden or expand, modify maxSteps, then collapse?
    // Even simpler: open Advanced, change maxSteps to dirty, toggle closed -> stays expanded!
    await user.click(toggle);
    await user.click(screen.getByRole("button", { name: "Advanced" }));
    const maxStepsInput = screen.getByLabelText(/Maximum tool-call rounds/i);
    await user.clear(maxStepsInput);
    await user.type(maxStepsInput, "25");
    await user.click(screen.getByRole("button", { name: "Basic" }));

    // Clicking toggle when dirty keeps advanced group expanded
    await user.click(toggle);
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Advanced Governance & Ops" }),
      ).toHaveAttribute("aria-expanded", "true");
    });
  });

  it("progressively discloses Scope & Quotas in TokenManager and renders AccessKeysHub inventory", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            token: "sk_tp_secret1234",
            record: {
              id: "tok-2",
              name: "CI runner",
              prefix: "sk_tp_secret",
              scopeKind: "scoped",
              deploymentIds: ["dep-1"],
              agentIds: ["agent-1"],
              toolMode: "readonly",
              allowedTools: [],
              rpmLimit: 30,
              expiresAt: null,
              lastUsedAt: null,
              createdAt: "2026-12-23T00:00:00.000Z",
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    renderWithIntl(
      <AccessKeysHub
        workspaceSlug="acme"
        tokens={[]}
        deployments={[{ id: "dep-1", name: "GitHub MCP" }]}
        agents={[{ id: "agent-1", name: "Ops Bot" }]}
        canManageExternalApps
        externalAppKeys={[
          {
            id: "k-1",
            appId: "app-1",
            appName: "Support Widget",
            targetKind: "agent",
            targetName: "Ops Bot",
            keyName: "Prod Key",
            prefix: "ext_abcd",
            lastUsedAt: null,
            createdAt: "Dec 23, 2026",
          },
        ]}
        sandboxGrants={[
          {
            id: "g-1",
            sandboxId: "sbx-1",
            sandboxName: "Dev Box",
            name: "Read Grant",
            prefix: "mcpsbx_1234",
            allowedTools: ["read_file"],
            expiresAt: "Dec 30, 2026",
            createdAt: "Dec 23, 2026",
          },
        ]}
      />,
    );

    // Scope & Quotas toggle is present for scoped preset and collapsed by default.
    const scopeToggle = screen.getByRole("button", { name: "Scope & Quotas" });
    expect(scopeToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("GitHub MCP")).not.toBeInTheDocument();

    await user.click(scopeToggle);
    expect(scopeToggle).toHaveAttribute("aria-expanded", "true");
    // Shows human-readable deployment/agent names, never raw CUIDs.
    expect(screen.getByText("GitHub MCP")).toBeInTheDocument();
    expect(screen.getByText("Ops Bot")).toBeInTheDocument();
    expect(screen.queryByText("dep-1")).not.toBeInTheDocument();

    await user.click(screen.getByLabelText("GitHub MCP"));
    await user.type(screen.getByLabelText(/Token name/i), "CI runner");
    await user.click(screen.getByRole("button", { name: "Create token" }));

    await waitFor(() => {
      expect(screen.getByText(/Copy this token now/i)).toBeInTheDocument();
    });
    expect(screen.getByText("GitHub MCP")).toBeInTheDocument();

    // Switch to External App Keys and Sandbox MCP Grants tabs
    await user.click(screen.getByRole("tab", { name: /External App Keys/i }));
    expect(screen.getByText("Support Widget")).toBeInTheDocument();
    expect(screen.getByText("Prod Key")).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: /Sandbox MCP Grants/i }));
    expect(screen.getByText("Dev Box")).toBeInTheDocument();
    expect(screen.getByText("Read Grant")).toBeInTheDocument();
  });

  it("hides Scope & Quotas when Personal Account preset is active in TokenManager", async () => {
    const user = userEvent.setup();
    renderWithIntl(
      <TokenManager
        tokens={[]}
        workspaceSlug="acme"
        defaultPreset="personal"
        deployments={[{ id: "dep-1", name: "GitHub MCP" }]}
        agents={[{ id: "agent-1", name: "Ops Bot" }]}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Scope & Quotas" }),
    ).not.toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Scoped Workspace Capability" }),
    );
    expect(
      screen.getByRole("button", { name: "Scope & Quotas" }),
    ).toBeInTheDocument();
  });

  it("collapses secondary panels on ExternalAppDetail and loads Usage Report on expand", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            appId: "app-1",
            appName: "Support Widget",
            targetKind: "agent",
            targetName: "Ops Bot",
            range: "30d",
            since: "2026-11-24T00:00:00.000Z",
            turns: {
              total: 12,
              completed: 11,
              failed: 1,
              cancelled: 0,
              running: 0,
              avgLatencyMs: 420,
            },
            usage: {
              inputTokens: 1200,
              outputTokens: 300,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costMicros: "2500000",
              costUsd: 2.5,
            },
            byEndUser: [],
            daily: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { container } = render(
      <ExternalAppDetailView
        slug="acme"
        endpoint="https://app.example.com/api/openai/v1"
        appOrigin="https://app.example.com"
        app={{
          id: "app-1",
          name: "Support Widget",
          active: true,
          target: { kind: "agent", name: "Ops Bot" },
          authorized: true,
          rpmLimit: 60,
          dailyTurnLimit: 1000,
          maxConcurrent: 5,
          requireUserMcpTokens: false,
          mcp: [],
          keys: [
            {
              id: "k-1",
              name: "Default Key",
              prefix: "ext_abcd",
              lastUsed: null,
            },
          ],
          widget: {
            enabled: false,
            publicId: null,
            allowedOrigins: [],
            visitorRpm: 10,
            visitorDaily: 100,
            maxConcurrent: 2,
            config: {
              title: "Support",
              welcomeMessage: "Hi",
              placeholder: "Ask...",
              starterPrompts: [],
              accentColor: "#111827",
              position: "bottom-right",
              theme: "auto",
            },
          },
          approvalWebhook: { url: null, hasSecret: false },
        }}
      />,
    );

    // Endpoint and keys visible above the fold
    expect(
      screen.getByDisplayValue("https://app.example.com/api/openai/v1"),
    ).toBeInTheDocument();
    expect(screen.getByText("Default Key")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Manage all keys in Access & Keys/i }),
    ).toHaveAttribute("href", "/app/acme/settings/tokens?tab=externalApps");

    // All 4 secondary panels are <details> collapsed by default
    const details = Array.from(container.querySelectorAll("details"));
    expect(details).toHaveLength(4);
    for (const el of details) {
      expect(el.open).toBe(false);
    }

    // Open Usage Report
    const usageDetails = details[3];
    usageDetails.open = true;
    fireEvent(usageDetails, new Event("toggle"));

    await waitFor(() => {
      expect(screen.getByText("$2.50")).toBeInTheDocument();
    });
    expect(screen.queryByText("2500000")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/workspaces/acme/external-apps/app-1/usage?range=30d",
      expect.anything(),
    );
  });

  it("keeps Save enabled for unapplied toolDiscoveryMode draft differences", async () => {
    stubAgentSettingsFetch();
    const publishedRevision = {
      id: "rev-1",
      version: 1,
      config: makePublishedConfig({ toolDiscoveryMode: "eager" }),
    };

    const { rerender } = render(
      <CenterMorphModal open>
        <AgentSettings
          {...makeAgentSettingsProps({
            settings: {
              ...makeAgentSettingsProps().settings,
              toolDiscoveryMode: "eager",
              publishedRevision,
            },
          })}
        />
      </CenterMorphModal>,
    );

    const saveButton = screen.getByRole("button", { name: "Save" });
    await waitFor(() => {
      expect(saveButton).toBeDisabled();
    });

    rerender(
      <CenterMorphModal open>
        <AgentSettings
          {...makeAgentSettingsProps({
            settings: {
              ...makeAgentSettingsProps().settings,
              toolDiscoveryMode: "deferred",
              publishedRevision,
            },
          })}
        />
      </CenterMorphModal>,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    });
  });

  it("normalizes streamRules to toolApproval from the unapplied-draft banner Review button", async () => {
    stubAgentSettingsFetch();
    const user = userEvent.setup();
    render(
      <CenterMorphModal open>
        <AgentSettings
          {...makeAgentSettingsProps({ initialSettingsTab: "toolApproval" })}
        />
      </CenterMorphModal>,
    );

    // Edit stream rules so dirtySections starts with "streamRules".
    await waitFor(() => {
      expect(screen.getByText("Streaming rules")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Add rule" }));

    // Switch to a non-form tab so the unapplied-draft alert banner renders.
    await user.click(screen.getByRole("button", { name: "Evolution" }));
    const reviewButton = await screen.findByRole("button", {
      name: "Complete setup",
    });
    await user.click(reviewButton);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /^Tool Governance & Approvals/i }),
      ).toHaveAttribute("aria-current", "page");
    });
    expect(
      screen.getByRole("heading", { name: "Tool Governance & Approvals" }),
    ).toBeInTheDocument();
  });

  it("filters out workspace-scoped tokens in PersonalSettingsContent when workspaceSlug is empty", async () => {
    personalSettingsMocks.resolveWorkspaceScope.mockResolvedValue(null);
    personalSettingsMocks.userFindUnique.mockResolvedValue({
      passwordHash: null,
      oidcIdentities: [],
    });
    personalSettingsMocks.listApiTokens.mockResolvedValue([
      {
        id: "tok-personal",
        name: "My Personal CLI",
        prefix: "tp_pers12",
        scopeKind: "personal",
        createdAt: new Date("2026-12-20T00:00:00.000Z"),
        lastUsedAt: null,
      },
      {
        id: "tok-scoped",
        name: "Acme Scoped Token",
        prefix: "sk_tp_scop",
        scopeKind: "scoped",
        createdAt: new Date("2026-12-21T00:00:00.000Z"),
        lastUsedAt: null,
      },
    ]);

    const element = await PersonalSettingsContent({
      user: {
        id: "user-1",
        email: "alice@example.com",
        name: "Alice",
        role: "user",
        status: "active",
        detectedTimeZone: "UTC",
        timeZoneOverride: null,
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
      },
      section: "tokens",
      workspaceSlug: "",
    });
    renderWithIntl(element);

    expect(screen.getByText("My Personal CLI")).toBeInTheDocument();
    expect(screen.queryByText("Acme Scoped Token")).not.toBeInTheDocument();
  });

  it("handles missing crypto.randomUUID in non-HTTPS contexts across AgentSettings and AgentStreamRulesEditor", async () => {
    stubAgentSettingsFetch();
    const user = userEvent.setup();
    const originalCrypto = globalThis.crypto;
    vi.stubGlobal("crypto", {
      getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto),
    });

    expect(safeRandomUUID()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );

    const publishedRevision = {
      id: "rev-1",
      version: 1,
      config: makePublishedConfig({
        fallbackModels: [{ providerId: "prov-1", model: "gpt-4o" }],
      }),
    };

    render(
      <CenterMorphModal open>
        <AgentSettings
          {...makeAgentSettingsProps({
            initialSettingsTab: "toolApproval",
            settings: {
              ...makeAgentSettingsProps().settings,
              publishedRevision,
            },
          })}
        />
      </CenterMorphModal>,
    );

    await waitFor(() => {
      expect(screen.getByText("Streaming rules")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Add rule" }));
    expect(screen.getByText("1 / 50 rules")).toBeInTheDocument();
  });
});
