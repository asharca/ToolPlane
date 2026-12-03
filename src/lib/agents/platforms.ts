export type MessagingPlatformSlug =
  | "telegram"
  | "discord"
  | "slack"
  | "feishu"
  | "qqbot"
  | "weixin";

export type MessagingCredential = {
  name: string;
  label: string;
  required?: boolean;
  requiredAt?: "create" | "start";
  secret?: boolean;
  placeholder?: string;
  options?: { value: string; label: string }[];
  defaultValue?: string;
};

export type MessagingPairing = {
  type: "qr";
  provider: "weixin_ilink_qr" | "feishu_device_qr";
};

export type MessagingPlatform = {
  slug: MessagingPlatformSlug;
  label: string;
  credentials: MessagingCredential[];
  pairing?: MessagingPairing;
};

export function hasBuiltInPairingProvider(platform: MessagingPlatform) {
  return Boolean(platform.pairing);
}

export const MESSAGING_PLATFORMS: MessagingPlatform[] = [
  {
    slug: "telegram",
    label: "Telegram",
    credentials: [
      {
        name: "TELEGRAM_BOT_TOKEN",
        label: "Bot token from @BotFather",
        required: true,
        secret: true,
        placeholder: "123456789:ABCdef...",
      },
    ],
  },
  {
    slug: "discord",
    label: "Discord",
    credentials: [
      {
        name: "DISCORD_BOT_TOKEN",
        label: "Bot token",
        required: true,
        secret: true,
      },
    ],
  },
  {
    slug: "slack",
    label: "Slack",
    credentials: [
      {
        name: "SLACK_BOT_TOKEN",
        label: "Bot User OAuth Token",
        required: true,
        secret: true,
        placeholder: "xoxb-...",
      },
      {
        name: "SLACK_APP_TOKEN",
        label: "App-Level Token",
        required: true,
        secret: true,
        placeholder: "xapp-...",
      },
    ],
  },
  {
    slug: "feishu",
    label: "Feishu / Lark",
    credentials: [
      {
        name: "FEISHU_APP_ID",
        label: "App ID",
        required: true,
        requiredAt: "start",
      },
      {
        name: "FEISHU_APP_SECRET",
        label: "App secret",
        required: true,
        requiredAt: "start",
        secret: true,
      },
      { name: "FEISHU_ENCRYPT_KEY", label: "Encrypt key", secret: true },
      {
        name: "FEISHU_VERIFICATION_TOKEN",
        label: "Verification token",
        secret: true,
      },
      {
        name: "FEISHU_DOMAIN",
        label: "Domain",
        defaultValue: "feishu",
        options: [
          { value: "feishu", label: "Feishu (China)" },
          { value: "lark", label: "Lark (International)" },
        ],
      },
    ],
    pairing: { type: "qr", provider: "feishu_device_qr" },
  },
  {
    slug: "qqbot",
    label: "QQ",
    credentials: [
      { name: "QQBOT_APP_ID", label: "App ID", required: true },
      { name: "QQBOT_SECRET", label: "Secret", required: true, secret: true },
    ],
  },
  {
    slug: "weixin",
    label: "Weixin",
    credentials: [
      {
        name: "WEIXIN_ACCOUNT_ID",
        label: "iLink account ID",
        required: true,
        requiredAt: "start",
        placeholder: "saved after QR login",
      },
      {
        name: "WEIXIN_TOKEN",
        label: "iLink token",
        required: true,
        requiredAt: "start",
        secret: true,
        placeholder: "usually saved by setup",
      },
      {
        name: "WEIXIN_BASE_URL",
        label: "iLink base URL",
        placeholder: "usually saved by setup",
      },
    ],
    pairing: { type: "qr", provider: "weixin_ilink_qr" },
  },
];

const PLATFORM_BY_SLUG = new Map<string, MessagingPlatform>(
  MESSAGING_PLATFORMS.map((platform) => [platform.slug, platform]),
);

export function getMessagingPlatform(slug: string): MessagingPlatform | null {
  return PLATFORM_BY_SLUG.get(slug) ?? null;
}

export function missingCreateCredentialNames(
  platform: MessagingPlatform,
  credentials: Record<string, string>,
) {
  return platform.credentials
    .filter(
      (credential) => credential.required && credential.requiredAt !== "start",
    )
    .filter((credential) => !credentials[credential.name]?.trim())
    .map((credential) => credential.name);
}

export function missingStartCredentialNames(
  platform: MessagingPlatform,
  credentials: Record<string, string>,
) {
  return platform.credentials
    .filter((credential) => credential.required)
    .filter((credential) => !credentials[credential.name]?.trim())
    .map((credential) => credential.name);
}
