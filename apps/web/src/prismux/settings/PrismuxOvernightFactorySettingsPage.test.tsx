import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@prismux/core-contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@prismux/core-contracts/settings";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => () => Promise.resolve(),
  useLocation: (opts?: {
    select?: (loc: { pathname: string; hash: string; state: Record<string, unknown> }) => unknown;
  }) => {
    const loc = {
      pathname: "/settings/overnight-factory",
      hash: "",
      state: {},
    };
    return opts?.select ? opts.select(loc) : loc;
  },
}));

import type {
  DaemonOvernightConfigSnapshot,
  DaemonOvernightRunRecordDto,
  DaemonOvernightTaskDto,
} from "../daemonClient";
import type { SubscriptionWaiverState } from "../SubscriptionRiskWaiverSection";
import {
  GMAIL_APP_PASSWORD_LINKS,
  GMAIL_OAUTH_QUICK_LINKS,
  GMAIL_OAUTH_SCOPES_TEXT,
  GMAIL_OAUTH_TUTORIAL_STEPS,
  OVERNIGHT_MAIL_PRESETS,
  applyOvernightMailPreset,
  buildOvernightEmailPolicySavePayload,
  buildOvernightLiveProviderOptions,
  buildOvernightMailSavePayload,
  buildOvernightModelOptions,
  buildOvernightStrategySavePayload,
  createDefaultOvernightDraft,
  evaluateGmailOAuthReadiness,
  evaluateOvernightAgyCompliance,
  hasSavedGmailOAuthConfig,
  hydrateOvernightDraftFromSnapshot,
  isObsoleteOvernightProvider,
  isSafeHttpsUrl,
  normalizeOvernightAgentProviderId,
  parseAllowedSendersInput,
  resolveGmailOAuthRedirectUri,
  shouldDefaultExpandMailChannel,
  shouldDefaultExpandStrategy,
  toggleTutorialStepCompletion,
} from "./overnightFactory.logic";
import { PrismuxOvernightFactorySettingsPage } from "./PrismuxOvernightFactorySettingsPage";

const UNSIGNED_WAIVER: SubscriptionWaiverState = {
  signed: false,
  waiverVersion: null,
  signedAt: null,
  allowAntigravityAsControlledAgent: false,
  allowExternalSubscriptionAgentsInSwarm: false,
  defaultLocked: true,
};

function makeMockProvider(input: {
  instanceId: string;
  driver: string;
  displayName?: string;
  enabled?: boolean;
  models: ServerProvider["models"];
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    ...(input.displayName ? { displayName: input.displayName } : {}),
    enabled: input.enabled ?? true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-25T00:00:00.000Z",
    models: input.models,
    slashCommands: [],
    skills: [],
  } as unknown as ServerProvider;
}

const SAMPLE_LIVE_PROVIDERS: ServerProvider[] = [
  makeMockProvider({
    instanceId: "codex",
    driver: "codex",
    displayName: "Codex",
    enabled: true,
    models: [
      {
        slug: "gpt-5.4-codex",
        name: "GPT-5.4 Codex",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
      { slug: "gpt-5.3-codex", name: "GPT-5.3 Codex", isCustom: false, capabilities: null },
    ],
  }),
  makeMockProvider({
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    displayName: "Claude",
    enabled: false, // Disabled provider MUST be skipped!
    models: [
      { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", isCustom: false, capabilities: null },
    ],
  }),
  makeMockProvider({
    instanceId: "acp-dsh",
    driver: "acpRegistry",
    displayName: "DeepSeek Harness",
    enabled: true,
    models: [
      {
        slug: "deepseek-reasoner",
        name: "DeepSeek Reasoner",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
      { slug: "deepseek-chat", name: "DeepSeek Chat", isCustom: false, capabilities: null },
    ],
  }),
  // Duplicate acpRegistry entry for dsh MUST deduplicate into one DeepSeek Harness (dsh) pill!
  makeMockProvider({
    instanceId: "acp-deepseek-harness",
    driver: "acpRegistry",
    displayName: "DeepSeek Harness (dsh)",
    enabled: true,
    models: [{ slug: "deepseek-chat", name: "DeepSeek Chat", isCustom: false, capabilities: null }],
  }),
  makeMockProvider({
    instanceId: "antigravity",
    driver: "antigravity",
    displayName: "Antigravity",
    enabled: true,
    models: [
      { slug: "gemini-3-pro", name: "Gemini 3 Pro", isCustom: false, capabilities: null },
      { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", isCustom: false, capabilities: null },
    ],
  }),
];

function makeSnapshot(
  overrides?: Partial<DaemonOvernightConfigSnapshot["config"]>,
  secrets?: Partial<DaemonOvernightConfigSnapshot["secrets"]>,
): DaemonOvernightConfigSnapshot {
  return {
    ok: true,
    config: {
      schemaVersion: 1,
      updatedAt: 1_763_000_000_000,
      enabled: false,
      mode: "imap",
      gmail: {
        clientId: "",
        redirectUri: "",
        boundEmail: "",
        connected: false,
        connectedAt: null,
      },
      imapSmtp: {
        preset: "qq",
        email: "",
        imapHost: "imap.qq.com",
        imapPort: 993,
        imapSecure: true,
        imapUsername: "",
        mailbox: "INBOX",
        smtpHost: "smtp.qq.com",
        smtpPort: 465,
        smtpSecure: true,
        smtpUsername: "",
        fromName: "Prismux Overnight Factory",
      },
      strategy: {
        triggerTag: "#factory",
        allowedSenders: [],
        windowMode: "scheduled",
        windowStart: "23:00",
        windowEnd: "07:00",
        pollIntervalMinutes: 5,
        targetWorkspaceDir: "",
        agentProvider: "codex",
        agentModel: "",
        oracleReviewEnabled: true,
        localWorktreeOnlyNoPush: true,
      },
      ...overrides,
    },
    secrets: {
      hasGmailClientSecret: false,
      hasGmailRefreshToken: false,
      hasImapPassword: false,
      hasSmtpPassword: false,
      ...secrets,
    },
    credentialsFile: "~/.prismux/credentials/overnight-factory.enc",
    runtime: {
      pollerActive: false,
      inAllowedWindow: false,
      oauthPending: false,
      lastPollAt: null,
      lastPollError: null,
      lastTestResult: null,
      runsCount: 0,
    },
  };
}

describe("PrismuxOvernightFactorySettingsPage & overnightFactory.logic", () => {
  it("applies Gmail, QQ, Agent Mail, Outlook, NetEase (163 / 126), and Custom presets accurately", () => {
    const base = createDefaultOvernightDraft();
    expect(base.mode).toBe("imap");
    expect(OVERNIGHT_MAIL_PRESETS.map((p) => p.id)).toEqual([
      "gmail",
      "qq",
      "agent_mail",
      "outlook",
      "netease",
      "custom",
    ]);
    expect(OVERNIGHT_MAIL_PRESETS.map((p) => p.label)).toEqual([
      "谷歌邮箱 (Gmail)",
      "QQ 邮箱",
      "Agent 邮箱",
      "Outlook / Exchange",
      "网易邮箱（163 / 126）",
      "自定义",
    ]);

    const gmail = applyOvernightMailPreset(base, "gmail");
    expect(gmail.preset).toBe("gmail");
    expect(gmail.emailProvider).toBe("imap_smtp");
    expect(gmail.imapHost).toBe("imap.gmail.com");
    expect(gmail.imapPort).toBe("993");
    expect(gmail.imapSecure).toBe(true);
    expect(gmail.smtpHost).toBe("smtp.gmail.com");
    expect(gmail.smtpPort).toBe("465");
    expect(gmail.smtpSecure).toBe(true);

    const qq = applyOvernightMailPreset(gmail, "qq");
    expect(qq.preset).toBe("qq");
    expect(qq.imapHost).toBe("imap.qq.com");
    expect(qq.imapPort).toBe("993");
    expect(qq.imapSecure).toBe(true);
    expect(qq.smtpHost).toBe("smtp.qq.com");
    expect(qq.smtpPort).toBe("465");
    expect(qq.smtpSecure).toBe(true);

    const agentMail = applyOvernightMailPreset(qq, "agent_mail");
    expect(agentMail.preset).toBe("agent_mail");
    expect(agentMail.emailProvider).toBe("agent_mail");
    expect(agentMail.mode).toBe("imap");

    const outlook = applyOvernightMailPreset(agentMail, "outlook");
    expect(outlook.preset).toBe("outlook");
    expect(outlook.emailProvider).toBe("imap_smtp");
    expect(outlook.imapHost).toBe("outlook.office365.com");
    expect(outlook.imapPort).toBe("993");
    expect(outlook.smtpHost).toBe("smtp.office365.com");
    expect(outlook.smtpPort).toBe("587");
    expect(outlook.smtpSecure).toBe(false);

    const netease = applyOvernightMailPreset(outlook, "netease");
    expect(netease.preset).toBe("netease");
    expect(netease.neteaseDomain).toBe("163.com");
    expect(netease.imapHost).toBe("imap.163.com");
    expect(netease.smtpHost).toBe("smtp.163.com");
    expect(netease.smtpPort).toBe("465");

    const netease126 = applyOvernightMailPreset(netease, "126");
    expect(netease126.preset).toBe("netease");
    expect(netease126.neteaseDomain).toBe("126.com");
    expect(netease126.imapHost).toBe("imap.126.com");
    expect(netease126.smtpHost).toBe("smtp.126.com");

    // Legacy "163" alias maps cleanly onto NetEase 163.com hosts
    const legacy163 = applyOvernightMailPreset(netease126, "163");
    expect(legacy163.preset).toBe("netease");
    expect(legacy163.neteaseDomain).toBe("163.com");
    expect(legacy163.imapHost).toBe("imap.163.com");

    // Custom keeps current values editable without wiping user entries
    const custom = applyOvernightMailPreset(outlook, "custom");
    expect(custom.preset).toBe("custom");
    expect(custom.imapHost).toBe("outlook.office365.com");
  });

  it("derives ONLY enabled live configured providers (zero hardcoded list, zero OMP, deduplicated dsh) and live models", () => {
    expect(isObsoleteOvernightProvider("omp")).toBe(true);
    expect(normalizeOvernightAgentProviderId("omp")).toBe("chief");
    expect(normalizeOvernightAgentProviderId("claude")).toBe("claude-code");
    expect(normalizeOvernightAgentProviderId("agy")).toBe("antigravity");

    const options = buildOvernightLiveProviderOptions({
      serverProviders: SAMPLE_LIVE_PROVIDERS,
    });

    // Disabled claudeAgent MUST NOT appear; duplicate dsh entries MUST merge into ONE; chief always appended
    expect(options.map((p) => p.id)).toEqual(["codex", "dsh", "antigravity", "chief"]);
    expect(options.some((p) => p.id === "omp")).toBe(false);
    expect(options.some((p) => p.id === "claude-code")).toBe(false);

    const dsh = options.find((p) => p.id === "dsh");
    expect(dsh?.brandProvider).toBe("dsh");
    expect(dsh?.label).toBe("DeepSeek Harness (dsh)");
    expect(dsh?.models.map((m) => m.slug)).toEqual(["deepseek-reasoner", "deepseek-chat"]);

    // Live model selector preserves legacy saved value only when absent from live catalog
    const dshModels = buildOvernightModelOptions({
      selectedProvider: dsh,
      currentModel: "deepseek-chat",
    });
    expect(dshModels.map((m) => m.slug)).toEqual(["deepseek-reasoner", "deepseek-chat"]);

    const legacyModels = buildOvernightModelOptions({
      selectedProvider: dsh,
      currentModel: "legacy-saved-model",
    });
    expect(legacyModels.map((m) => m.slug)).toEqual([
      "deepseek-reasoner",
      "deepseek-chat",
      "legacy-saved-model",
    ]);
    expect(legacyModels[2]?.isLegacyFallback).toBe(true);

    // Empty live providers list keeps only `chief` (never dumps static Codex/Claude/OMP!)
    const emptyOptions = buildOvernightLiveProviderOptions({ serverProviders: [] });
    expect(emptyOptions.map((p) => p.id)).toEqual(["chief"]);

    // 2026-12-01 Section 6: AGY + first-party Gemini is exempt without waiver (third-party models hidden/locked)
    const agyOptUnsigned = options.find((p) => p.id === "antigravity");
    expect(agyOptUnsigned?.models.map((m) => m.slug)).toEqual(["gemini-3-pro"]);

    const directAgyGeminiCheck = evaluateOvernightAgyCompliance({
      agentProvider: "antigravity",
      agentModel: "gemini-3-pro",
      waiver: UNSIGNED_WAIVER,
    });
    expect(directAgyGeminiCheck.blocked).toBe(false);
    expect(directAgyGeminiCheck.isAgyActive).toBe(true);
    expect(directAgyGeminiCheck.badgeLabel).toBe("官方 agy · Gemini 免签");

    const directAgyClaudeCheck = evaluateOvernightAgyCompliance({
      agentProvider: "antigravity",
      agentModel: "claude-sonnet-4-6",
      waiver: UNSIGNED_WAIVER,
    });
    expect(directAgyClaudeCheck.blocked).toBe(true);
    expect(directAgyClaudeCheck.reason).toBe("third_party_model_locked");
    expect(directAgyClaudeCheck.badgeLabel).toBe("第三方模型需签署免责");

    const chiefAgyClaudeCheck = evaluateOvernightAgyCompliance({
      agentProvider: "chief",
      agentModel: "claude-sonnet-4-6",
      chiefProvider: "antigravity",
      waiver: UNSIGNED_WAIVER,
    });
    expect(chiefAgyClaudeCheck.blocked).toBe(true);
    expect(chiefAgyClaudeCheck.reason).toBe("third_party_model_locked");

    const wildcardSenderCheck = evaluateOvernightAgyCompliance({
      agentProvider: "antigravity",
      agentModel: "gemini-3-pro",
      allowedSenders: ["*@team.dev"],
      waiver: UNSIGNED_WAIVER,
    });
    expect(wildcardSenderCheck.blocked).toBe(false);
    expect(wildcardSenderCheck.hasWildcardSenders).toBe(true);
    expect(wildcardSenderCheck.senderWhitelistWarning).toContain("*@domain");

    const codexCheck = evaluateOvernightAgyCompliance({
      agentProvider: "codex",
      chiefProvider: "codex",
      waiver: UNSIGNED_WAIVER,
    });
    expect(codexCheck.blocked).toBe(false);
  });

  it("orders live Overnight providers by settings.providerOrder and honors custom display names over DeepSeek Harness (dsh)", () => {
    const codexId = ProviderInstanceId.make("codex");
    const dshId = ProviderInstanceId.make("acp-dsh");
    const agyId = ProviderInstanceId.make("antigravity");

    const options = buildOvernightLiveProviderOptions({
      serverProviders: SAMPLE_LIVE_PROVIDERS,
      settings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        providerOrder: [agyId, dshId, codexId],
        providerInstances: {
          [dshId]: {
            driver: ProviderDriverKind.make("acpRegistry"),
            enabled: true,
            displayName: "夜间深度求索",
            config: { agentId: "dsh" },
          },
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            displayName: "主力 Codex",
          },
          [agyId]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            displayName: "个人 AGY",
          },
        },
      },
    });

    expect(options.map((p) => p.id)).toEqual(["antigravity", "dsh", "codex", "chief"]);
    expect(options.find((p) => p.id === "dsh")?.label).toBe("夜间深度求索");
    expect(options.find((p) => p.id === "codex")?.label).toBe("主力 Codex");
    expect(options.find((p) => p.id === "antigravity")?.label).toBe("个人 AGY");
  });

  it("validates external https links, resolves live redirect URIs, and tracks OAuth tutorial progress & readiness", () => {
    for (const link of [...GMAIL_APP_PASSWORD_LINKS, ...GMAIL_OAUTH_QUICK_LINKS]) {
      expect(isSafeHttpsUrl(link.url)).toBe(true);
    }
    expect(isSafeHttpsUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpsUrl("http://example.com")).toBe(false);

    expect(GMAIL_OAUTH_TUTORIAL_STEPS).toHaveLength(5);
    expect(GMAIL_OAUTH_SCOPES_TEXT).toBe(
      "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send",
    );

    expect(resolveGmailOAuthRedirectUri({})).toBe(
      "http://127.0.0.1:47777/v1/overnight/oauth/gmail/callback",
    );
    expect(resolveGmailOAuthRedirectUri({ daemonBaseUrl: "http://127.0.0.1:43999/" })).toBe(
      "http://127.0.0.1:43999/v1/overnight/oauth/gmail/callback",
    );
    expect(
      resolveGmailOAuthRedirectUri({
        draftRedirectUri: "http://127.0.0.1:51234/v1/overnight/oauth/gmail/callback",
        daemonBaseUrl: "http://127.0.0.1:43999",
      }),
    ).toBe("http://127.0.0.1:51234/v1/overnight/oauth/gmail/callback");

    const stepAdded = toggleTutorialStepCompletion([], 3);
    expect(stepAdded).toEqual([3]);
    expect(toggleTutorialStepCompletion(stepAdded, 1)).toEqual([1, 3]);
    expect(toggleTutorialStepCompletion([1, 3], 3)).toEqual([1]);

    expect(
      evaluateGmailOAuthReadiness({
        gmailClientId: "",
        gmailClientSecretInput: "",
        hasGmailClientSecret: false,
      }),
    ).toEqual({
      clientIdReady: false,
      clientSecretReady: false,
      canStartOAuth: false,
    });
    expect(
      evaluateGmailOAuthReadiness({
        gmailClientId: "abc.apps.googleusercontent.com",
        gmailClientSecretInput: "",
        hasGmailClientSecret: true,
      }),
    ).toEqual({
      clientIdReady: true,
      clientSecretReady: true,
      canStartOAuth: true,
    });
  });

  it("defaults unconfigured snapshots to imap while keeping saved gmail-oauth2 mode untouched", () => {
    const legacyUnconfiguredGmail = makeSnapshot({ mode: "gmail-oauth2" });
    expect(hasSavedGmailOAuthConfig(legacyUnconfiguredGmail)).toBe(false);
    expect(hydrateOvernightDraftFromSnapshot(legacyUnconfiguredGmail).mode).toBe("imap");

    const savedGmailWithClientId = makeSnapshot({
      mode: "gmail-oauth2",
      gmail: {
        clientId: "saved-client.apps.googleusercontent.com",
        redirectUri: "",
        boundEmail: "",
        connected: false,
        connectedAt: null,
      },
    });
    expect(hasSavedGmailOAuthConfig(savedGmailWithClientId)).toBe(true);
    expect(hydrateOvernightDraftFromSnapshot(savedGmailWithClientId).mode).toBe("gmail-oauth2");
  });

  it("sanitizes write-only secrets on save and never hydrates password fields from server responses", () => {
    const sealedSnapshot = makeSnapshot(
      {
        mode: "imap",
        imapSmtp: {
          preset: "qq",
          email: "owner@qq.com",
          imapHost: "imap.qq.com",
          imapPort: 993,
          imapSecure: true,
          imapUsername: "owner@qq.com",
          mailbox: "INBOX",
          smtpHost: "smtp.qq.com",
          smtpPort: 465,
          smtpSecure: true,
          smtpUsername: "owner@qq.com",
          fromName: "Prismux Overnight Factory",
        },
      },
      { hasImapPassword: true, hasSmtpPassword: true, hasGmailClientSecret: true },
    );

    const draft = hydrateOvernightDraftFromSnapshot(sealedSnapshot);
    expect(draft.imapPasswordInput).toBe("");
    expect(draft.smtpPasswordInput).toBe("");
    expect(draft.gmailClientSecretInput).toBe("");
    expect(draft.hasImapPassword).toBe(true);
    expect(draft.hasGmailClientSecret).toBe(true);

    // Saving with empty password inputs omits `secrets` entirely so sealed secrets stay intact
    const payloadWithoutSecret = buildOvernightMailSavePayload(draft);
    expect(payloadWithoutSecret.secrets).toBeUndefined();
    expect(payloadWithoutSecret.imapSmtp?.email).toBe("owner@qq.com");

    // Typing a new auth code sends only that non-empty secret key
    const payloadWithSecret = buildOvernightMailSavePayload({
      ...draft,
      imapPasswordInput: "  new-qq-auth-code  ",
    });
    expect(payloadWithSecret.secrets).toEqual({ imapPassword: "new-qq-auth-code" });

    // Whitelist & strategy payload normalization
    const strategyPayload = buildOvernightStrategySavePayload({
      ...draft,
      enabled: true,
      triggerTag: " #factory ",
      allowedSendersText: "Boss@QQ.com\nboss@qq.com\ninvalid-line\n*@team.dev",
      pollIntervalMinutes: "15",
      targetWorkspaceDir: " D:\\Projects\\Prismux ",
      oracleReviewEnabled: true,
      localWorktreeOnlyNoPush: true,
    });
    expect(strategyPayload.enabled).toBe(true);
    expect(strategyPayload.strategy?.triggerTag).toBe("#factory");
    expect(strategyPayload.strategy?.allowedSenders).toEqual(["boss@qq.com", "*@team.dev"]);
    expect(strategyPayload.strategy?.pollIntervalMinutes).toBe(15);
    expect(strategyPayload.strategy?.targetWorkspaceDir).toBe("D:\\Projects\\Prismux");
    expect(strategyPayload.strategy?.oracleReviewEnabled).toBe(true);
    expect(strategyPayload.strategy?.localWorktreeOnlyNoPush).toBe(true);
    expect(parseAllowedSendersInput("a@b.com; c@d.com, a@b.com")).toEqual(["a@b.com", "c@d.com"]);
  });

  it("decouples Email Management and Nightly Factory panels cleanly with independent switches, top mode tabs, and full-bleed layouts", () => {
    const emptySnap = makeSnapshot();
    expect(shouldDefaultExpandMailChannel(emptySnap, false)).toBe(false);
    expect(shouldDefaultExpandMailChannel(emptySnap, true)).toBe(true);
    expect(shouldDefaultExpandStrategy(emptySnap)).toBe(false);

    // Email policy save payload is strictly decoupled from Nightly Factory `enabled`
    const emailOnlyPayload = buildOvernightEmailPolicySavePayload({
      ...createDefaultOvernightDraft(),
      emailEnabled: true,
      enabled: false,
      emailIntakeMode: "unified_chief",
      allowedSendersText: "Boss@QQ.com\nboss@qq.com",
      pollIntervalMinutes: "3",
    });
    expect(emailOnlyPayload.emailEnabled).toBe(true);
    expect(emailOnlyPayload.enabled).toBeUndefined();
    expect(emailOnlyPayload.strategy?.emailIntakeMode).toBe("unified_chief");
    expect(emailOnlyPayload.strategy?.allowedSenders).toEqual(["boss@qq.com"]);
    expect(emailOnlyPayload.strategy?.pollIntervalMinutes).toBe(3);

    // Default embedded Factory view renders decoupled Factory panel + mode switcher without raw mail form
    const factoryEmbeddedHtml = renderToStaticMarkup(
      <PrismuxOvernightFactorySettingsPage
        daemonReadyOverride
        serverProvidersOverride={SAMPLE_LIVE_PROVIDERS}
        settingsOverride={null}
        waiverOverride={UNSIGNED_WAIVER}
        initialSnapshotOverride={emptySnap}
        initialRunsOverride={[]}
        workspaceOptionsOverride={[]}
      />,
    );
    expect(factoryEmbeddedHtml).toContain("夜间自动调度总控");
    expect(factoryEmbeddedHtml).toContain('data-testid="prismux-factory-panel"');
    expect(factoryEmbeddedHtml).toContain('data-testid="factory-goto-email-btn"');
    expect(factoryEmbeddedHtml).toContain("默认关闭 · 待命");
    expect(factoryEmbeddedHtml).toContain("归属工场");
    expect(factoryEmbeddedHtml).toContain("归属主秘书");
    // Only a single master toggle exists on the Nightly Factory page (zero duplicate switches!)
    expect(factoryEmbeddedHtml.match(/data-testid="overnight-enabled-switch"/g)?.length).toBe(1);
    expect(factoryEmbeddedHtml).not.toContain('data-testid="overnight-imap-form"');
    expect(factoryEmbeddedHtml).not.toContain('data-testid="overnight-whitelist-textarea"');
    expect(factoryEmbeddedHtml).not.toContain("触发标签：");

    // Standalone Factory panel renders full-bleed KPI strip + 12-col workbench + strategy band
    const standaloneFactoryHtml = renderToStaticMarkup(
      <PrismuxOvernightFactorySettingsPage
        standalone
        initialViewModeOverride="factory"
        daemonReadyOverride
        daemonBaseUrlOverride="http://127.0.0.1:47777"
        serverProvidersOverride={SAMPLE_LIVE_PROVIDERS}
        settingsOverride={null}
        waiverOverride={UNSIGNED_WAIVER}
        initialSnapshotOverride={emptySnap}
        initialRunsOverride={[]}
        workspaceOptionsOverride={[]}
      />,
    );
    expect(standaloneFactoryHtml).not.toContain("max-w-5xl");
    expect(standaloneFactoryHtml).toContain('data-testid="prismux-factory-panel"');
    expect(standaloneFactoryHtml).toContain('data-testid="overnight-kpi-strip"');
    expect(standaloneFactoryHtml).toContain('data-testid="overnight-workbench-grid"');
    expect(standaloneFactoryHtml).toContain('data-testid="overnight-strategy-band"');
    expect(standaloneFactoryHtml).toContain("xl:grid-cols-12");
    expect(standaloneFactoryHtml).toContain("xl:col-span-7");
    expect(standaloneFactoryHtml).toContain("xl:col-span-5");
    expect(standaloneFactoryHtml).not.toContain('data-testid="overnight-mail-band"');

    // Standalone Email panel renders decoupled Email Management Center with independent switch + IMAP first
    const emailOnlySnap = makeSnapshot({ emailEnabled: true, enabled: false });
    const standaloneEmailHtml = renderToStaticMarkup(
      <PrismuxOvernightFactorySettingsPage
        standalone
        initialViewModeOverride="email"
        daemonReadyOverride
        daemonBaseUrlOverride="http://127.0.0.1:47777"
        serverProvidersOverride={SAMPLE_LIVE_PROVIDERS}
        settingsOverride={null}
        waiverOverride={UNSIGNED_WAIVER}
        initialSnapshotOverride={emailOnlySnap}
        initialRunsOverride={[]}
        workspaceOptionsOverride={[]}
      />,
    );
    expect(standaloneEmailHtml).toContain("邮箱管理中心");
    expect(standaloneEmailHtml).toContain('data-testid="prismux-email-panel"');
    expect(standaloneEmailHtml).toContain('data-testid="email-enabled-switch"');
    expect(standaloneEmailHtml).toContain('data-testid="email-routing-section"');
    expect(standaloneEmailHtml).toContain('data-testid="email-inbox-section"');
    expect(standaloneEmailHtml).not.toContain('data-testid="overnight-header-poll-now-btn"');
    expect(standaloneEmailHtml).toContain('data-testid="email-poll-now-btn"');
    expect(standaloneEmailHtml).toContain('data-testid="overnight-imap-form"');
    expect(standaloneEmailHtml).toContain("谷歌邮箱 (Gmail)");
    expect(standaloneEmailHtml).not.toContain('data-testid="overnight-task-workbench"');

    const imapTogglePos = standaloneEmailHtml.indexOf('data-testid="overnight-mode-imap"');
    const gmailTogglePos = standaloneEmailHtml.indexOf('data-testid="overnight-mode-gmail"');
    expect(imapTogglePos).toBeGreaterThan(-1);
    expect(gmailTogglePos).toBeGreaterThan(imapTogglePos);
  });

  it("renders Gmail IMAP App Password guidance banner when Gmail preset is selected", () => {
    const gmailImapSnap = makeSnapshot({
      mode: "imap",
      imapSmtp: {
        preset: "gmail",
        email: "dev@gmail.com",
        imapHost: "imap.gmail.com",
        imapPort: 993,
        imapSecure: true,
        imapUsername: "dev@gmail.com",
        mailbox: "INBOX",
        smtpHost: "smtp.gmail.com",
        smtpPort: 465,
        smtpSecure: true,
        smtpUsername: "dev@gmail.com",
        fromName: "Prismux Overnight Factory",
      },
    });
    const html = renderToStaticMarkup(
      <PrismuxOvernightFactorySettingsPage
        standalone
        initialViewModeOverride="email"
        daemonReadyOverride
        serverProvidersOverride={SAMPLE_LIVE_PROVIDERS}
        settingsOverride={null}
        waiverOverride={UNSIGNED_WAIVER}
        initialSnapshotOverride={gmailImapSnap}
        initialRunsOverride={[]}
        workspaceOptionsOverride={[]}
      />,
    );
    expect(html).toContain('data-testid="overnight-gmail-imap-hint"');
    expect(html).toContain("应用专用密码 (App Password)");
    expect(html).toContain("打开 Google 两步验证");
    expect(html).toContain("直达生成应用专用密码");
  });

  it("renders live-only providers (deduplicated dsh whale, zero OMP, AGY compliance & 4-layer circuit breaker), live models, Gmail OAuth2 tutorial & run history across decoupled views", () => {
    const configuredImapSnap = makeSnapshot(
      {
        enabled: true,
        emailEnabled: true,
        mode: "imap",
        imapSmtp: {
          preset: "qq",
          email: "owner@qq.com",
          imapHost: "imap.qq.com",
          imapPort: 993,
          imapSecure: true,
          imapUsername: "owner@qq.com",
          mailbox: "INBOX",
          smtpHost: "smtp.qq.com",
          smtpPort: 465,
          smtpSecure: true,
          smtpUsername: "owner@qq.com",
          fromName: "Prismux Overnight Factory",
        },
        strategy: {
          triggerTag: "#factory",
          allowedSenders: ["owner@qq.com"],
          windowMode: "scheduled",
          windowStart: "23:00",
          windowEnd: "07:00",
          pollIntervalMinutes: 5,
          targetWorkspaceDir: "D:\\Fish-code\\AGY\\Prismux",
          agentProvider: "dsh",
          agentModel: "deepseek-reasoner",
          oracleReviewEnabled: true,
          localWorktreeOnlyNoPush: true,
        },
      },
      { hasImapPassword: true, hasSmtpPassword: true },
    );

    const sampleRuns: DaemonOvernightRunRecordDto[] = [
      {
        id: "run-1",
        jobId: "fac-001",
        messageId: "<m1@qq.com>",
        threadId: "thread-abc",
        subject: "#factory 优化暗色主题对比度",
        sender: "owner@qq.com",
        status: "completed",
        branchName: "factory/1124-dark-contrast",
        changedFilesCount: 3,
        testPassed: true,
        oracleSummary: "[Review OK] Diff 审计通过，单测全绿。",
        reviewComments: ["[Review OK] Diff 审计通过，单测全绿。"],
        deepLink: "prismux://review/thread-abc",
        reportSent: true,
        createdAt: 1_763_000_000_000,
        completedAt: 1_763_000_060_000,
        errorMessage: null,
      },
      {
        id: "run-2",
        jobId: "blocked-002",
        messageId: "<m2@evil.example>",
        threadId: "",
        subject: "#factory unknown request",
        sender: "stranger@evil.example",
        status: "blocked_whitelist",
        branchName: null,
        changedFilesCount: 0,
        testPassed: null,
        oracleSummary: "发件人不在白名单中，已物理拦截代码执行。",
        reviewComments: [],
        deepLink: null,
        reportSent: false,
        createdAt: 1_763_000_100_000,
        completedAt: 1_763_000_100_005,
        errorMessage: "发件人未命中白名单",
      },
    ];

    const emailImapHtml = renderToStaticMarkup(
      <PrismuxOvernightFactorySettingsPage
        standalone
        initialViewModeOverride="email"
        daemonReadyOverride
        serverProvidersOverride={SAMPLE_LIVE_PROVIDERS}
        settingsOverride={null}
        waiverOverride={UNSIGNED_WAIVER}
        initialSnapshotOverride={configuredImapSnap}
        initialRunsOverride={sampleRuns}
        workspaceOptionsOverride={[{ title: "Prismux", cwd: "D:\\Fish-code\\AGY\\Prismux" }]}
      />,
    );
    expect(emailImapHtml).toContain('data-testid="overnight-imap-form"');
    expect(emailImapHtml).toContain("谷歌邮箱 (Gmail)");
    expect(emailImapHtml).toContain("QQ 邮箱");
    expect(emailImapHtml).toContain("Agent 邮箱");
    expect(emailImapHtml).toContain("Outlook / Exchange");
    expect(emailImapHtml).toContain("网易邮箱（163 / 126）");
    expect(emailImapHtml).toContain("自定义");
    const presetOrder = ["gmail", "qq", "agent_mail", "outlook", "netease", "custom"] as const;
    const presetPositions = presetOrder.map((id) =>
      emailImapHtml.indexOf(`data-testid="overnight-preset-${id}"`),
    );
    expect(presetPositions.every((pos) => pos > -1)).toBe(true);
    for (let i = 1; i < presetPositions.length; i += 1) {
      expect(presetPositions[i]!).toBeGreaterThan(presetPositions[i - 1]!);
    }
    expect(emailImapHtml).toContain("已密封保存");
    expect(emailImapHtml).toContain("保存邮箱配置");
    expect(emailImapHtml).toContain("测试收发连通性");
    expect(emailImapHtml).toContain("发送测试早报");

    const factoryHtml = renderToStaticMarkup(
      <PrismuxOvernightFactorySettingsPage
        standalone
        initialViewModeOverride="factory"
        daemonReadyOverride
        serverProvidersOverride={SAMPLE_LIVE_PROVIDERS}
        settingsOverride={null}
        waiverOverride={UNSIGNED_WAIVER}
        initialSnapshotOverride={configuredImapSnap}
        initialRunsOverride={sampleRuns}
        workspaceOptionsOverride={[{ title: "Prismux", cwd: "D:\\Fish-code\\AGY\\Prismux" }]}
      />,
    );

    // Live providers: deduplicated DeepSeek Harness (dsh) with blue whale #4176E6 SVG, zero OMP, zero disabled Claude Code
    const dshPillMatches = factoryHtml.match(/data-testid="overnight-provider-dsh"/g) ?? [];
    expect(dshPillMatches).toHaveLength(1);
    expect(factoryHtml).toContain("DeepSeek Harness (dsh)");
    expect(factoryHtml).toContain("#4176E6");
    expect(factoryHtml).not.toContain('data-testid="overnight-provider-omp"');
    expect(factoryHtml).not.toContain("OMP");
    expect(factoryHtml).not.toContain('data-testid="overnight-provider-claude-code"');

    // Antigravity pill is unlocked for single-user official agy + Gemini with 4-layer circuit breaker
    expect(factoryHtml).toContain('data-testid="overnight-provider-antigravity"');
    expect(factoryHtml).toContain('data-testid="overnight-provider-antigravity-exempt-badge"');
    expect(factoryHtml).toContain("Gemini 免签");
    expect(factoryHtml).toContain('data-testid="overnight-circuit-breaker-card"');
    expect(factoryHtml).toContain('data-testid="overnight-reset-circuit-breaker-btn"');
    expect(factoryHtml).toContain('data-testid="overnight-cb-timeout-input"');

    // Live model selector synced with DeepSeek Harness (dsh)
    expect(factoryHtml).toContain('data-testid="overnight-agent-model-select"');
    expect(factoryHtml).toContain("DeepSeek Reasoner");
    expect(factoryHtml).toContain("已同步 DeepSeek Harness (dsh) 的 2 个实时配置模型");

    expect(factoryHtml).toContain("Oracle 只读挑刺审校");
    expect(factoryHtml).toContain("安全保护：仅提交本地隔离 Worktree 分支");
    expect(factoryHtml).toContain("factory/1124-dark-contrast");
    expect(factoryHtml).toContain("审查分支");
    expect(factoryHtml).toContain("白名单拦截");

    // Saved AGY + third-party Claude model & wildcard sender renders compliance warning strip, wildcard alert, and circuit breaker live status
    const agyThirdPartyAndWildcardSnap: DaemonOvernightConfigSnapshot = {
      ...makeSnapshot({
        enabled: true,
        strategy: {
          ...configuredImapSnap.config.strategy,
          agentProvider: "agy",
          agentModel: "claude-sonnet-4-6",
          allowedSenders: ["*@team.dev"],
        },
      }),
      runtime: {
        ...makeSnapshot().runtime,
        circuitBreaker: {
          config: {
            taskTimeoutMinutes: 15,
            maxRetries: 3,
            cooldownSeconds: 120,
            consecutiveFailureThreshold: 3,
            tripPauseMinutes: 30,
            dailyTaskCap: 10,
          },
          state: {
            dayKey: "2026-12-02",
            dailyRuns: 2,
            consecutiveFailures: 1,
            lastRunStartedAt: 1_763_000_000_000,
            lastRunCompletedAt: 1_763_000_030_000,
            pausedUntil: null,
            lastTripReason: null,
          },
          tripped: false,
          effectiveDailyCapForAgy: 10,
          remainingDailyRuns: 8,
          cooldownRemainingMs: 0,
          pauseRemainingMs: 0,
        },
      },
    };
    const agyThirdPartyHtml = renderToStaticMarkup(
      <PrismuxOvernightFactorySettingsPage
        standalone
        initialViewModeOverride="factory"
        daemonReadyOverride
        serverProvidersOverride={SAMPLE_LIVE_PROVIDERS}
        settingsOverride={null}
        waiverOverride={UNSIGNED_WAIVER}
        initialSnapshotOverride={agyThirdPartyAndWildcardSnap}
        initialRunsOverride={[]}
        workspaceOptionsOverride={[]}
      />,
    );
    expect(agyThirdPartyHtml).toContain('data-testid="overnight-agy-compliance-warning"');
    expect(agyThirdPartyHtml).toContain('data-testid="overnight-agy-waiver-jump-btn"');
    expect(agyThirdPartyHtml).toContain('data-testid="overnight-circuit-breaker-status-badge"');
    expect(agyThirdPartyHtml).toContain("今日 2/10");
    expect(agyThirdPartyHtml).toContain("连败 1/3");

    // Sender whitelist wildcard AGY warning lives strictly in the decoupled Email Channel view
    const agyWildcardEmailHtml = renderToStaticMarkup(
      <PrismuxOvernightFactorySettingsPage
        standalone={false}
        lockedViewMode="email"
        initialViewModeOverride="email"
        daemonReadyOverride
        serverProvidersOverride={SAMPLE_LIVE_PROVIDERS}
        settingsOverride={null}
        waiverOverride={UNSIGNED_WAIVER}
        initialSnapshotOverride={agyThirdPartyAndWildcardSnap}
        initialRunsOverride={[]}
        workspaceOptionsOverride={[]}
      />,
    );
    expect(agyWildcardEmailHtml).toContain('data-testid="overnight-agy-wildcard-sender-warning"');

    // Empty live providers list shows only `chief` + helpful hint linking to `/settings/providers`
    const noProvidersSnap = makeSnapshot({
      enabled: true,
      strategy: {
        ...configuredImapSnap.config.strategy,
        agentProvider: "chief",
      },
    });
    const noProvidersHtml = renderToStaticMarkup(
      <PrismuxOvernightFactorySettingsPage
        standalone
        initialViewModeOverride="factory"
        daemonReadyOverride
        serverProvidersOverride={[]}
        settingsOverride={null}
        waiverOverride={UNSIGNED_WAIVER}
        chiefProviderOverride="codex"
        initialSnapshotOverride={noProvidersSnap}
        initialRunsOverride={[]}
        workspaceOptionsOverride={[]}
      />,
    );
    expect(noProvidersHtml).toContain('data-testid="overnight-provider-chief"');
    expect(noProvidersHtml).toContain('data-testid="overnight-no-live-providers-hint"');
    expect(noProvidersHtml).toContain("前往配置智能体");
    expect(noProvidersHtml).not.toContain('data-testid="overnight-provider-codex"');

    // Unconnected Gmail OAuth2 mode opens interactive 5-step tutorial by default in Email panel
    const unconnectedGmailSnap = makeSnapshot({
      mode: "gmail-oauth2",
      gmail: {
        clientId: "pending-client.apps.googleusercontent.com",
        redirectUri: "",
        boundEmail: "",
        connected: false,
        connectedAt: null,
      },
    });
    const unconnectedGmailHtml = renderToStaticMarkup(
      <PrismuxOvernightFactorySettingsPage
        standalone
        initialViewModeOverride="email"
        daemonReadyOverride
        daemonBaseUrlOverride="http://127.0.0.1:43999"
        serverProvidersOverride={SAMPLE_LIVE_PROVIDERS}
        settingsOverride={null}
        waiverOverride={UNSIGNED_WAIVER}
        initialSnapshotOverride={unconnectedGmailSnap}
        initialRunsOverride={[]}
        workspaceOptionsOverride={[]}
      />,
    );
    expect(unconnectedGmailHtml).toContain('data-testid="overnight-gmail-form"');
    expect(unconnectedGmailHtml).toContain("改用通用邮箱 · 谷歌邮箱 (应用专用密码，1 分钟完成)");
    expect(unconnectedGmailHtml).toContain('data-testid="overnight-gmail-oauth-quick-links"');
    expect(unconnectedGmailHtml).toContain("1. 创建项目");
    expect(unconnectedGmailHtml).toContain("2. 启用 Gmail API");
    expect(unconnectedGmailHtml).toContain("3. 配置同意屏幕");
    expect(unconnectedGmailHtml).toContain("4. 创建 OAuth 客户端");
    expect(unconnectedGmailHtml).toContain('data-testid="overnight-oauth-tutorial-body"');
    expect(unconnectedGmailHtml).toContain("已完成 0 / 5 步");
    expect(unconnectedGmailHtml).toContain(
      "http://127.0.0.1:43999/v1/overnight/oauth/gmail/callback",
    );
    expect(unconnectedGmailHtml).not.toContain("&lt;daemonPort&gt;");
    expect(unconnectedGmailHtml).not.toContain("<daemonPort>");
    expect(unconnectedGmailHtml).toContain("复制回调地址");

    // Connected Gmail OAuth2 mode collapses tutorial by default & renders bound status cleanly
    const connectedGmailSnap = makeSnapshot(
      {
        mode: "gmail-oauth2",
        gmail: {
          clientId: "mock.apps.googleusercontent.com",
          redirectUri: "http://127.0.0.1:43999/v1/overnight/oauth/gmail/callback",
          boundEmail: "boss@gmail.com",
          connected: true,
          connectedAt: 1_763_000_000_000,
        },
      },
      { hasGmailClientSecret: true, hasGmailRefreshToken: true },
    );
    const connectedGmailHtml = renderToStaticMarkup(
      <PrismuxOvernightFactorySettingsPage
        standalone
        initialViewModeOverride="email"
        daemonReadyOverride
        serverProvidersOverride={SAMPLE_LIVE_PROVIDERS}
        settingsOverride={null}
        waiverOverride={UNSIGNED_WAIVER}
        initialSnapshotOverride={connectedGmailSnap}
        initialRunsOverride={[]}
        workspaceOptionsOverride={[]}
      />,
    );
    expect(connectedGmailHtml).toContain('data-testid="overnight-gmail-form"');
    expect(connectedGmailHtml).not.toContain('data-testid="overnight-oauth-tutorial-body"');
    expect(connectedGmailHtml).toContain("展开互动教程");
    expect(connectedGmailHtml).toContain("一键浏览器登录绑定 Gmail");
    expect(connectedGmailHtml).toContain("boss@gmail.com");
    expect(connectedGmailHtml).toContain("解除绑定");
    expect(connectedGmailHtml).toContain("Refresh Token 已密封保存");
  });

  it("displays Agent Mail ready/configured badge in Email panel, task queue workbench & live run logs in Factory panel, and full-width settings container", () => {
    const autoDetectedAgentSnap: DaemonOvernightConfigSnapshot = {
      ...makeSnapshot(),
      agentMail: {
        cliInstalled: true,
        installed: true,
        version: "1.0.18",
        cliPath: "C:\\Users\\Fish\\AppData\\Roaming\\npm\\agently-cli.cmd",
        binaryPath: "C:\\Users\\Fish\\AppData\\Roaming\\npm\\agently-cli.cmd",
        loggedIn: true,
        authorizedEmail: "fishundersea@agent.qq.com",
        address: "fishundersea@agent.qq.com",
        configured: true,
        scopes: ["mail:read", "mail:send"],
        dailySendQuota: 50,
        authInProgress: false,
        pendingAuthUrl: null,
        lastError: null,
      },
      runtime: {
        pollerActive: false,
        inAllowedWindow: false,
        oauthPending: false,
        lastPollAt: null,
        lastPollError: null,
        lastTestResult: {
          ok: false,
          mode: "imap",
          emailProvider: "agent_mail",
          checkedAt: 1_763_000_000_000,
          durationMs: 210,
          inbound: { ok: true, latencyMs: 110, message: "Agent 邮箱收信就绪" },
          outbound: {
            ok: false,
            latencyMs: 100,
            message: "SMTP/CLI 发信测试失败",
            hint: "请检查授权码或重新完成 OAuth 授权。",
          },
          message: "发信检查失败",
        },
        runsCount: 1,
      },
    };

    const sampleTasks: DaemonOvernightTaskDto[] = [
      {
        id: "task-1",
        title: "夜间回归测试修复",
        prompt: "修复所有失败单测并生成 diff 摘要",
        workspaceDir: "D:\\Fish-code\\AGY\\Prismux",
        provider: "codex",
        model: "gpt-5.4-codex",
        verifyCommand: "pnpm test",
        triggerMode: "manual",
        sendEmailReport: true,
        reportRecipient: "fishundersea@agent.qq.com",
        allowNoFileChanges: false,
        enabled: true,
        createdAt: 1_763_000_000_000,
        updatedAt: 1_763_000_000_000,
        lastRunId: "run-live-1",
        lastRunStatus: "running",
        lastRunAt: 1_763_000_050_000,
      },
    ];

    const liveRuns: DaemonOvernightRunRecordDto[] = [
      {
        id: "run-live-1",
        jobId: "fac-live-1",
        messageId: "<manual-live-1@prismux.local>",
        threadId: "thr-live-1",
        subject: "夜间回归测试修复",
        sender: "fishundersea@agent.qq.com",
        status: "running",
        stage: "running_agent",
        source: "manual",
        taskId: "task-1",
        workspaceDir: "D:\\Fish-code\\AGY\\Prismux",
        provider: "codex",
        model: "gpt-5.4-codex",
        prompt: "修复所有失败单测并生成 diff 摘要",
        branchName: "factory/1126-fix-tests",
        changedFilesCount: 2,
        changedFiles: [
          {
            path: "apps/daemon/src/server/OvernightRoutes.ts",
            status: "modified",
            additions: 12,
            deletions: 4,
          },
        ],
        testPassed: null,
        oracleSummary: "代理编码执行中...",
        reviewComments: [],
        deepLink: null,
        reportSent: false,
        logs: [
          {
            timestamp: 1_763_000_000_000,
            level: "info",
            stage: "preparing_worktree",
            message: "已创建隔离 Git Worktree 分支 factory/1126-fix-tests",
          },
          {
            timestamp: 1_763_000_010_000,
            level: "info",
            stage: "running_agent",
            message: "正在调用 codex 执行代码修改...",
          },
        ],
        createdAt: 1_763_000_000_000,
        completedAt: 1_763_000_010_000,
        errorMessage: null,
      },
    ];

    // Embedded Email view uses full-width container and auto-collapses verified Agent Mail cleanly
    const embeddedEmailHtml = renderToStaticMarkup(
      <PrismuxOvernightFactorySettingsPage
        initialViewModeOverride="email"
        daemonReadyOverride
        serverProvidersOverride={SAMPLE_LIVE_PROVIDERS}
        settingsOverride={null}
        waiverOverride={UNSIGNED_WAIVER}
        initialSnapshotOverride={autoDetectedAgentSnap}
        initialRunsOverride={liveRuns}
        initialTasksOverride={sampleTasks}
        workspaceOptionsOverride={[{ title: "Prismux", cwd: "D:\\Fish-code\\AGY\\Prismux" }]}
      />,
    );
    // Embedded Email view uses standard SettingsSection matching ChiefSessionManagerSection (no nested SettingsPageContainer!)
    expect(embeddedEmailHtml).toContain('id="prismux-email-channel"');
    expect(embeddedEmailHtml).toContain("主秘书邮箱通道、发件人白名单与入站记录");
    expect(embeddedEmailHtml).not.toContain("max-w-5xl");
    expect(embeddedEmailHtml).not.toContain('data-settings-page-scroll="true"');
    expect(embeddedEmailHtml).toContain("Agent 邮箱已配置 · fishundersea@agent.qq.com");
    expect(embeddedEmailHtml).toContain("Agent 邮箱已验证");
    expect(embeddedEmailHtml).toContain('data-mail-view-mode="agent_mail_verified_compact"');
    expect(embeddedEmailHtml).toContain('data-testid="overnight-agent-mail-verified-summary"');
    expect(embeddedEmailHtml).toContain("agently-cli 已安装 v1.0.18");
    expect(embeddedEmailHtml).toContain("日发信额度 50");
    expect(embeddedEmailHtml).toContain("展开配置 / 切换邮箱");
    expect(embeddedEmailHtml).toContain('data-testid="overnight-redetect-env-btn"');
    expect(embeddedEmailHtml).toContain('data-testid="overnight-mail-test-row"');
    expect(embeddedEmailHtml).toContain('data-testid="overnight-test-mail-btn"');
    expect(embeddedEmailHtml).toContain('data-testid="overnight-send-report-btn"');
    expect(embeddedEmailHtml).toContain('data-testid="overnight-test-recipient-input"');
    expect(embeddedEmailHtml).not.toContain('data-testid="overnight-connection-checklist"');
    expect(embeddedEmailHtml).not.toContain('data-testid="overnight-mailbox-presets-grid"');
    expect(embeddedEmailHtml).not.toContain('data-testid="overnight-agent-mail-card"');
    expect(embeddedEmailHtml).not.toContain('data-testid="overnight-save-mail-btn"');
    expect(embeddedEmailHtml).toContain('data-testid="overnight-outbound-hint"');
    expect(embeddedEmailHtml).toContain("请检查授权码或重新完成 OAuth 授权。");

    // Embedded Factory view renders Task Queue & Live Running logs cleanly with full-width layout
    const embeddedFactoryHtml = renderToStaticMarkup(
      <PrismuxOvernightFactorySettingsPage
        initialViewModeOverride="factory"
        daemonReadyOverride
        serverProvidersOverride={SAMPLE_LIVE_PROVIDERS}
        settingsOverride={null}
        waiverOverride={UNSIGNED_WAIVER}
        initialSnapshotOverride={autoDetectedAgentSnap}
        initialRunsOverride={liveRuns}
        initialTasksOverride={sampleTasks}
        workspaceOptionsOverride={[{ title: "Prismux", cwd: "D:\\Fish-code\\AGY\\Prismux" }]}
      />,
    );
    expect(embeddedFactoryHtml).toContain("max-w-none");
    expect(embeddedFactoryHtml).not.toContain("max-w-5xl");
    expect(embeddedFactoryHtml).toContain('data-testid="overnight-task-workbench"');
    expect(embeddedFactoryHtml).toContain('data-testid="overnight-run-now-btn"');
    expect(embeddedFactoryHtml).toContain('data-testid="overnight-create-task-btn"');
    expect(embeddedFactoryHtml).toContain('data-testid="overnight-task-row"');
    expect(embeddedFactoryHtml).toContain("夜间回归测试修复");
    expect(embeddedFactoryHtml).toContain('data-testid="overnight-run-stage-badge"');
    expect(embeddedFactoryHtml).toContain("代理编码中");
    expect(embeddedFactoryHtml).toContain('data-testid="overnight-run-logs"');
    expect(embeddedFactoryHtml).toContain("已创建隔离 Git Worktree 分支 factory/1126-fix-tests");
    expect(embeddedFactoryHtml).toContain('data-testid="overnight-run-cancel-btn"');
  });

  it("keeps Email Management & Nightly Factory cleanly separated, keeps test buttons & recipient input on one row, and expands Agent Mail setup on demand", () => {
    const verifiedAgentSnap: DaemonOvernightConfigSnapshot = {
      ...makeSnapshot(),
      agentMail: {
        cliInstalled: true,
        installed: true,
        version: "1.0.18",
        cliPath: "C:\\Users\\Fish\\AppData\\Roaming\\npm\\agently-cli.cmd",
        binaryPath: "C:\\Users\\Fish\\AppData\\Roaming\\npm\\agently-cli.cmd",
        loggedIn: true,
        authorizedEmail: "fishundersea@agent.qq.com",
        address: "fishundersea@agent.qq.com",
        configured: true,
        scopes: ["mail:read", "mail:send"],
        dailySendQuota: 50,
        authInProgress: false,
        pendingAuthUrl: null,
        lastError: null,
      },
    };

    const unverifiedAgentSnap: DaemonOvernightConfigSnapshot = {
      ...makeSnapshot({
        emailProvider: "agent_mail",
        imapSmtp: {
          ...makeSnapshot().config.imapSmtp,
          preset: "agent_mail",
        },
      }),
      agentMail: {
        cliInstalled: true,
        installed: true,
        version: "1.0.18",
        loggedIn: false,
        authorizedEmail: null,
        address: null,
        configured: false,
        authInProgress: false,
        pendingAuthUrl: null,
        lastError: null,
      },
    };

    const renderPage = (
      props: Partial<Parameters<typeof PrismuxOvernightFactorySettingsPage>[0]>,
    ) =>
      renderToStaticMarkup(
        <PrismuxOvernightFactorySettingsPage
          daemonReadyOverride
          serverProvidersOverride={SAMPLE_LIVE_PROVIDERS}
          settingsOverride={null}
          waiverOverride={UNSIGNED_WAIVER}
          initialRunsOverride={[]}
          workspaceOptionsOverride={[]}
          {...props}
        />,
      );

    // Helper to extract the exact balanced <div>...</div> for a given data-testid
    const extractDivByTestId = (html: string, testId: string): string => {
      const marker = `data-testid="${testId}"`;
      const markerPos = html.indexOf(marker);
      expect(markerPos).toBeGreaterThan(-1);
      const openStart = html.lastIndexOf("<div", markerPos);
      expect(openStart).toBeGreaterThan(-1);
      let depth = 0;
      let cursor = openStart;
      while (cursor < html.length) {
        const nextOpen = html.indexOf("<div", cursor);
        const nextClose = html.indexOf("</div>", cursor);
        expect(nextClose).toBeGreaterThan(-1);
        if (nextOpen !== -1 && nextOpen < nextClose) {
          depth += 1;
          cursor = nextOpen + 4;
        } else {
          depth -= 1;
          cursor = nextClose + 6;
          if (depth === 0) {
            return html.slice(openStart, cursor);
          }
        }
      }
      throw new Error(`Unclosed div for ${testId}`);
    };

    // 1. Standalone Factory view: Workbench -> Runs -> Strategy, companion Email KPI links to Email Management without embedding mail setup
    const standaloneFactoryHtml = renderPage({
      standalone: true,
      initialViewModeOverride: "factory",
      initialSnapshotOverride: verifiedAgentSnap,
    });
    const standaloneTaskPos = standaloneFactoryHtml.indexOf(
      'data-testid="overnight-task-workbench"',
    );
    const standaloneRunsPos = standaloneFactoryHtml.indexOf('data-testid="overnight-runs-section"');
    const standaloneStrategyPos = standaloneFactoryHtml.indexOf(
      'data-testid="overnight-strategy-section"',
    );
    expect(standaloneTaskPos).toBeGreaterThan(-1);
    expect(standaloneRunsPos).toBeGreaterThan(standaloneTaskPos);
    expect(standaloneStrategyPos).toBeGreaterThan(standaloneRunsPos);
    expect(standaloneFactoryHtml).not.toContain('data-testid="overnight-mail-band"');
    expect(standaloneFactoryHtml).toContain('data-testid="factory-goto-email-btn"');

    const standaloneWorkbenchSlice = extractDivByTestId(
      standaloneFactoryHtml,
      "overnight-workbench-grid",
    );
    expect(standaloneWorkbenchSlice).not.toContain('data-testid="overnight-strategy-section"');
    expect(standaloneFactoryHtml.indexOf('data-testid="overnight-strategy-band"')).toBeGreaterThan(
      standaloneFactoryHtml.indexOf('data-testid="overnight-workbench-grid"'),
    );

    // 2. Standalone Email view with verified Agent Mail: auto-collapsed summary + horizontal test row + routing & inbox
    const standaloneEmailVerifiedHtml = renderPage({
      standalone: true,
      initialViewModeOverride: "email",
      initialSnapshotOverride: verifiedAgentSnap,
    });
    expect(standaloneEmailVerifiedHtml).toContain(
      'data-mail-view-mode="agent_mail_verified_compact"',
    );
    expect(standaloneEmailVerifiedHtml).toContain(
      'data-testid="overnight-agent-mail-verified-summary"',
    );
    expect(standaloneEmailVerifiedHtml).toContain("复制邮箱");
    expect(standaloneEmailVerifiedHtml).toContain("展开配置 / 切换邮箱");
    expect(standaloneEmailVerifiedHtml).not.toContain(
      'data-testid="overnight-mailbox-presets-grid"',
    );
    expect(standaloneEmailVerifiedHtml).not.toContain('data-testid="overnight-agent-mail-card"');
    expect(standaloneEmailVerifiedHtml).not.toContain('data-testid="overnight-save-mail-btn"');
    expect(standaloneEmailVerifiedHtml).toContain('data-testid="email-routing-section"');
    expect(standaloneEmailVerifiedHtml).toContain('data-testid="email-inbox-section"');

    const testRowSlice = extractDivByTestId(standaloneEmailVerifiedHtml, "overnight-mail-test-row");
    expect(testRowSlice).toContain("flex flex-wrap items-center");
    const testMailBtnPos = testRowSlice.indexOf('data-testid="overnight-test-mail-btn"');
    const sendReportBtnPos = testRowSlice.indexOf('data-testid="overnight-send-report-btn"');
    const recipientGroupPos = testRowSlice.indexOf('data-testid="overnight-test-recipient-group"');
    const recipientInputPos = testRowSlice.indexOf('data-testid="overnight-test-recipient-input"');
    expect(testMailBtnPos).toBeGreaterThan(-1);
    expect(sendReportBtnPos).toBeGreaterThan(testMailBtnPos);
    expect(recipientGroupPos).toBeGreaterThan(sendReportBtnPos);
    expect(recipientInputPos).toBeGreaterThan(recipientGroupPos);

    // 3. Expanding verified Agent Mail (`initialMailSetupExpandedOverride`) reveals full setup/presets
    const standaloneExpandedHtml = renderPage({
      standalone: true,
      initialViewModeOverride: "email",
      initialSnapshotOverride: verifiedAgentSnap,
      initialMailSetupExpandedOverride: true,
    });
    expect(standaloneExpandedHtml).toContain('data-mail-view-mode="expanded_setup"');
    expect(standaloneExpandedHtml).toContain('data-testid="overnight-connection-checklist"');
    expect(standaloneExpandedHtml).toContain('data-testid="overnight-mailbox-presets-grid"');
    expect(standaloneExpandedHtml).toContain('data-testid="overnight-agent-mail-card"');
    expect(standaloneExpandedHtml).toContain('data-testid="overnight-save-mail-btn"');
    expect(standaloneExpandedHtml).toContain("收起配置");
    const expandedRowSlice = extractDivByTestId(standaloneExpandedHtml, "overnight-mail-test-row");
    expect(expandedRowSlice).toContain("flex flex-wrap items-center");
    const saveBtnPos = expandedRowSlice.indexOf('data-testid="overnight-save-mail-btn"');
    const expTestBtnPos = expandedRowSlice.indexOf('data-testid="overnight-test-mail-btn"');
    const expSendBtnPos = expandedRowSlice.indexOf('data-testid="overnight-send-report-btn"');
    const expRecipientPos = expandedRowSlice.indexOf(
      'data-testid="overnight-test-recipient-input"',
    );
    expect(saveBtnPos).toBeGreaterThan(-1);
    expect(expTestBtnPos).toBeGreaterThan(saveBtnPos);
    expect(expSendBtnPos).toBeGreaterThan(expTestBtnPos);
    expect(expRecipientPos).toBeGreaterThan(expSendBtnPos);

    // 4. Unverified Agent Mail starts expanded cleanly in Email panel
    const unverifiedStandaloneHtml = renderPage({
      standalone: true,
      initialViewModeOverride: "email",
      initialSnapshotOverride: unverifiedAgentSnap,
    });
    expect(unverifiedStandaloneHtml).toContain('data-mail-view-mode="expanded_setup"');
    expect(unverifiedStandaloneHtml).toContain('data-testid="overnight-agent-mail-card"');
    expect(unverifiedStandaloneHtml).not.toContain(
      'data-testid="overnight-agent-mail-verified-summary"',
    );

    // 5. Embedded settings Factory & Email views both use full-width 12-col layout
    const embeddedFactoryHtml = renderPage({
      standalone: false,
      initialViewModeOverride: "factory",
      initialSnapshotOverride: verifiedAgentSnap,
    });
    expect(embeddedFactoryHtml).toContain("max-w-none");
    expect(embeddedFactoryHtml).toContain('data-testid="overnight-workbench-grid"');
    expect(embeddedFactoryHtml).toContain('data-testid="overnight-strategy-band"');
    expect(embeddedFactoryHtml).toContain("xl:grid-cols-12");
    expect(extractDivByTestId(embeddedFactoryHtml, "overnight-workbench-grid")).not.toContain(
      'data-testid="overnight-strategy-section"',
    );
    expect(embeddedFactoryHtml.indexOf('data-testid="overnight-strategy-band"')).toBeGreaterThan(
      embeddedFactoryHtml.indexOf('data-testid="overnight-workbench-grid"'),
    );

    // 6. Verified Agent Mail compact view preserves persisted custom testRecipient instead of resetting to agentMailAddress
    const verifiedAgentWithCustomRecipientSnap: DaemonOvernightConfigSnapshot = {
      ...verifiedAgentSnap,
      config: {
        ...verifiedAgentSnap.config,
        emailProvider: "agent_mail",
        agentMailAddress: "fishundersea@agent.qq.com",
        testRecipient: "owner-test@qq.com",
      },
    };
    const customRecipientCompactHtml = renderPage({
      standalone: true,
      initialViewModeOverride: "email",
      initialSnapshotOverride: verifiedAgentWithCustomRecipientSnap,
    });
    expect(customRecipientCompactHtml).toContain(
      'data-mail-view-mode="agent_mail_verified_compact"',
    );
    expect(customRecipientCompactHtml).toContain('data-testid="overnight-test-recipient-group"');
    expect(customRecipientCompactHtml).toContain('data-testid="overnight-test-recipient-input"');
    const recipientInputMatch = customRecipientCompactHtml.match(
      /<input[^>]*data-testid="overnight-test-recipient-input"[^>]*>/,
    );
    expect(recipientInputMatch?.[0]).toContain('value="owner-test@qq.com"');
    expect(recipientInputMatch?.[0]).toContain('placeholder="fishundersea@agent.qq.com"');
  });
});
