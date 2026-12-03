// Adapted from Cherry Studio. See NOTICE for source and license.
import { getTransportSettings } from "@/lib/admin/transport-settings";
import {
  downloadFileAsBase64,
  downloadImageAsBase64,
  type FileAttachment,
  hydratePendingMedia,
  MAX_FILE_SIZE_BYTES,
} from "../../media";
import { streamTail } from "../../text";
import { channelFetch as fetch, sanitizeRemoteUrl } from "../../http";
import WebSocket from "ws";

import {
  ChannelAdapter,
  type ChannelAdapterConfig,
  type ChannelMessageEvent,
  type SendMessageOptions,
} from "../../ChannelAdapter";
import {
  isSlashCommand,
  MAX_PENDING_MEDIA,
  SLASH_COMMANDS,
} from "../../constants";
import { FlushController } from "../../FlushController";
import { splitMessage } from "../../utils";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const DISCORD_MAX_LENGTH = 2000;
const USER_AGENT =
  "DiscordBot (https://github.com/CherryHQ/cherry-studio, 1.0.0)";

// Discord Gateway Opcodes
const OP_DISPATCH = 0;
const OP_HEARTBEAT = 1;
const OP_IDENTIFY = 2;
const OP_RESUME = 6;
const OP_RECONNECT = 7;
const OP_INVALID_SESSION = 9;
const OP_HELLO = 10;
const OP_HEARTBEAT_ACK = 11;

// Gateway Intents
const INTENTS = {
  GUILDS: 1 << 0,
  GUILD_MESSAGES: 1 << 9,
  GUILD_MESSAGE_REACTIONS: 1 << 10,
  DIRECT_MESSAGES: 1 << 12,
  MESSAGE_CONTENT: 1 << 15,
};

type DiscordAttachment = {
  id: string;
  filename: string;
  url: string;
  proxy_url: string;
  content_type?: string;
  size: number;
};

type DiscordMessage = {
  id: string;
  channel_id: string;
  guild_id?: string;
  channel?: { type?: number; parent_id?: string };
  author: { id: string; username: string; bot?: boolean };
  member?: { roles?: string[] };
  content: string;
  attachments?: DiscordAttachment[];
  mentions?: { id: string }[];
  referenced_message?: { author?: { id: string } } | null;
  timestamp: string;
};

/**
 * Discord rate limit: 5 message operations per 5 seconds per channel.
 * Use 1200ms throttle to stay safely within limits.
 */
const DISCORD_STREAM_THROTTLE_MS = 1200;

/**
 * Manages a single streaming response by creating a message, then
 * editing it in-place with throttled updates via FlushController.
 */
class DiscordStreamingController {
  private messageId: string | null = null;
  private currentText = "";
  private readonly flush: FlushController;
  private messageCreationPromise: Promise<void> | null = null;
  private _completed = false;

  constructor(
    private readonly discordChannelId: string,
    private readonly apiRequest: DiscordAdapter["apiRequest"],
    private readonly log: Record<
      string,
      (msg: string, meta?: Record<string, unknown>) => void
    >,
  ) {
    this.flush = new FlushController(() => this.performFlush());
  }

  get completed(): boolean {
    return this._completed;
  }

  async onText(text: string): Promise<void> {
    if (this._completed) return;
    this.currentText = text;
    await this.ensureMessageCreated();
    if (this.messageId) {
      await this.flush.throttledUpdate(DISCORD_STREAM_THROTTLE_MS);
    }
  }

  async complete(finalText: string): Promise<boolean> {
    if (this._completed) return false;
    this._completed = true;
    this.flush.complete();

    if (this.messageCreationPromise) await this.messageCreationPromise;
    if (!this.messageId) return false;

    await this.flush.waitForFlush();

    // The streamed message becomes the first chunk; the rest follow, nothing is truncated.
    const [first = "", ...rest] = splitMessage(finalText, DISCORD_MAX_LENGTH);
    try {
      this.currentText = finalText;
      await this.editMessage(first);
    } catch (error) {
      this.log.warn("Failed to finalize Discord stream", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    for (const chunk of rest) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await this.apiRequest(
        `${DISCORD_API_BASE}/channels/${this.discordChannelId}/messages`,
        { method: "POST", body: { content: chunk } },
      );
    }
    return true;
  }

  async error(errorMessage: string): Promise<void> {
    if (this._completed) return;
    this._completed = true;
    this.flush.complete();

    if (this.messageCreationPromise) await this.messageCreationPromise;
    if (!this.messageId) return;

    await this.flush.waitForFlush();

    try {
      const displayText = this.currentText
        ? `${this.currentText}\n\n---\n**Error**: ${errorMessage}`
        : `**Error**: ${errorMessage}`;
      await this.editMessage(streamTail(displayText, DISCORD_MAX_LENGTH));
    } catch {
      // Best-effort error update
    }
  }

  dispose(): void {
    this._completed = true;
    this.flush.cancelPendingFlush();
    this.flush.complete();
  }

  // ---- Internal ----

  private async ensureMessageCreated(): Promise<void> {
    if (this.messageId) return;
    if (this.messageCreationPromise) {
      await this.messageCreationPromise;
      return;
    }
    this.messageCreationPromise = this.createMessage();
    await this.messageCreationPromise;
  }

  private async createMessage(): Promise<void> {
    try {
      const response = await this.apiRequest(
        `${DISCORD_API_BASE}/channels/${this.discordChannelId}/messages`,
        {
          method: "POST",
          body: {
            content: streamTail(this.currentText, DISCORD_MAX_LENGTH) || "...",
          },
        },
      );
      const data = (await response.json()) as { id?: string };
      this.messageId = data.id ?? null;
    } catch (error) {
      this.log.warn("Failed to create Discord streaming message", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** `text` must already fit one Discord message. */
  private async editMessage(text: string): Promise<void> {
    if (!this.messageId) return;
    await this.apiRequest(
      `${DISCORD_API_BASE}/channels/${this.discordChannelId}/messages/${this.messageId}`,
      {
        method: "PATCH",
        body: { content: text },
      },
    );
  }

  private async performFlush(): Promise<void> {
    if (!this.messageId || !this.currentText) return;
    try {
      await this.editMessage(streamTail(this.currentText, DISCORD_MAX_LENGTH));
    } catch {
      // Swallow flush errors — FlushController will reflush if needed
    }
  }
}

// Discord Interaction types
const INTERACTION_TYPE_PING = 1;
const INTERACTION_TYPE_APPLICATION_COMMAND = 2;
// Interaction callback response type
const INTERACTION_CALLBACK_DEFERRED_CHANNEL_MESSAGE = 5;

type DiscordInteraction = {
  id: string;
  application_id: string;
  type: number;
  token: string;
  channel_id: string;
  guild_id?: string;
  channel?: { type?: number; parent_id?: string };
  member?: { user: { id: string; username: string }; roles?: string[] };
  user?: { id: string; username: string };
  data?: {
    name: string;
    custom_id?: string;
    options?: Array<{ name: string; value: unknown }>;
  };
};

export class DiscordAdapter extends ChannelAdapter {
  private ws: WebSocket | null = null;
  private readonly botToken: string;
  private botUserId: string | null = null;
  private readonly channelTypes = new Map<string, number>();
  // Interaction tokens are short-lived capabilities: never persist or log them.
  // A completed entry stays until the token expires so files can follow up.
  private readonly interactionReplies = new Map<
    string,
    {
      applicationId: string;
      token: string;
      chatId: string;
      completed: boolean;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private sessionId: string | null = null;
  private applicationId: string | null = null;
  private lastSeq: number | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatJitterTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatAcked = true;
  private resumeGatewayUrl: string | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private isConnecting = false;
  private shouldStop = false;

  private readonly reconnectDelays = [1000, 2000, 5000, 10000, 30000, 60000];
  private readonly maxReconnectAttempts = 50;
  /** Per-chat streaming controller. One stream at a time per chat. */
  private readonly streamingControllers = new Map<
    string,
    DiscordStreamingController
  >();

  constructor(config: ChannelAdapterConfig<"discord">) {
    super(config);
    this.botToken = config.channelConfig.bot_token;
  }

  override get supportsFileDelivery(): boolean {
    return true;
  }

  protected override async checkReady(): Promise<boolean> {
    return !!this.botToken;
  }

  protected override async performConnect(): Promise<void> {
    if (!this.botToken) throw new Error("Discord bot token is required");
    this.shouldStop = false;
    await this.startGateway();
    this.log.info("Discord bot started");
  }

  protected override async performDisconnect(): Promise<void> {
    this.shouldStop = true;
    for (const controller of this.streamingControllers.values()) {
      controller.dispose();
    }
    this.streamingControllers.clear();
    for (const reply of this.interactionReplies.values())
      clearTimeout(reply.timer);
    this.interactionReplies.clear();
    this.cleanup();
    this.log.info("Discord bot stopped");
  }

  // ─── Gateway Connection ───────────────────────────────────────

  private async getGatewayUrl(): Promise<string> {
    const response = await fetch(`${DISCORD_API_BASE}/gateway/bot`, {
      headers: {
        Authorization: `Bot ${this.botToken}`,
        "User-Agent": USER_AGENT,
      },
    });
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(
        `Failed to get gateway URL: HTTP ${response.status} - ${errorText}`,
      );
    }
    const data = (await response.json()) as { url: string };
    return data.url;
  }

  private async startGateway(): Promise<void> {
    if (this.isConnecting || this.shouldStop) return;
    this.isConnecting = true;

    try {
      this.cleanup();

      const gatewayUrl = this.resumeGatewayUrl ?? (await this.getGatewayUrl());
      if (this.shouldStop) return;
      const wsUrl = `${gatewayUrl}?v=10&encoding=json`;
      this.log.info("Connecting to Discord gateway", { url: wsUrl });

      const ws = new WebSocket(
        sanitizeRemoteUrl(wsUrl, true, await getTransportSettings()),
      );
      this.ws = ws;

      ws.on("open", () => {
        this.log.info("Discord WebSocket connected");
      });

      ws.on("message", (data: Buffer) => {
        this.handleWsMessage(data).catch((err) => {
          this.log.error("Error handling WS message", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      });

      ws.on("close", (code, reason) => {
        this.markDisconnected(`WebSocket closed: ${code}`);
        this.log.warn(
          `WebSocket closed (code=${code}, reason=${reason.toString()})`,
        );
        // 4004 = Authentication failed — do not reconnect
        if (code !== 4004) {
          this.scheduleReconnect();
        }
      });

      ws.on("error", (err) => {
        this.log.error("Discord WebSocket error", {
          error: err.message,
        });
      });
    } catch (error) {
      this.log.error("Failed to start Discord gateway", {
        error: error instanceof Error ? error.message : String(error),
      });
      this.scheduleReconnect();
    } finally {
      this.isConnecting = false;
    }
  }

  // ─── WebSocket Message Handling ───────────────────────────────

  private async handleWsMessage(data: Buffer): Promise<void> {
    let payload: { op: number; d?: unknown; s?: number; t?: string };
    try {
      payload = JSON.parse(data.toString());
    } catch {
      return;
    }

    if (payload.s !== undefined && payload.s !== null) {
      this.lastSeq = payload.s;
    }

    switch (payload.op) {
      case OP_HELLO:
        this.handleHello(payload.d as { heartbeat_interval: number });
        break;
      case OP_DISPATCH:
        if (payload.t) await this.handleDispatch(payload.t, payload.d);
        break;
      case OP_HEARTBEAT_ACK:
        this.heartbeatAcked = true;
        break;
      case OP_HEARTBEAT:
        // Server requests immediate heartbeat
        this.sendHeartbeat();
        break;
      case OP_RECONNECT:
        this.log.info("Discord gateway requested reconnect");
        this.ws?.close(4000, "Reconnect requested");
        break;
      case OP_INVALID_SESSION: {
        const resumable = payload.d === true;
        if (resumable && this.sessionId) {
          // Wait 1-5s as per Discord docs then resume
          await new Promise((r) => setTimeout(r, 1000 + Math.random() * 4000));
          this.sendResume();
        } else {
          this.sessionId = null;
          this.lastSeq = null;
          this.resumeGatewayUrl = null;
          await new Promise((r) => setTimeout(r, 1000 + Math.random() * 4000));
          this.sendIdentify();
        }
        break;
      }
    }
  }

  private handleHello(data: { heartbeat_interval: number }): void {
    this.heartbeatAcked = true;

    // Jittered first heartbeat as per Discord docs
    const jitter = Math.random();
    this.heartbeatJitterTimer = setTimeout(() => {
      this.heartbeatJitterTimer = null;
      this.sendHeartbeat();
      this.heartbeatTimer = setInterval(() => {
        if (!this.heartbeatAcked) {
          this.log.warn("Discord heartbeat not acked, reconnecting");
          this.ws?.close(4000, "Heartbeat timeout");
          return;
        }
        this.heartbeatAcked = false;
        this.sendHeartbeat();
      }, data.heartbeat_interval);
    }, data.heartbeat_interval * jitter);

    // Identify or resume
    if (this.sessionId && this.lastSeq !== null) {
      this.sendResume();
    } else {
      this.sendIdentify();
    }
  }

  private sendIdentify(): void {
    const intents =
      INTENTS.GUILDS |
      INTENTS.GUILD_MESSAGES |
      INTENTS.GUILD_MESSAGE_REACTIONS |
      INTENTS.DIRECT_MESSAGES |
      INTENTS.MESSAGE_CONTENT;

    this.send({
      op: OP_IDENTIFY,
      d: {
        token: this.botToken,
        intents,
        properties: {
          os: process.platform,
          browser: "cherry-studio",
          device: "cherry-studio",
        },
      },
    });
  }

  private sendResume(): void {
    this.send({
      op: OP_RESUME,
      d: {
        token: this.botToken,
        session_id: this.sessionId,
        seq: this.lastSeq,
      },
    });
  }

  private sendHeartbeat(): void {
    this.send({ op: OP_HEARTBEAT, d: this.lastSeq });
  }

  private send(payload: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  // ─── Dispatch Event Handling ──────────────────────────────────

  private async handleDispatch(
    eventType: string,
    data: unknown,
  ): Promise<void> {
    switch (eventType) {
      case "GUILD_CREATE": {
        const guild = data as {
          channels?: { id: string; type: number }[];
          threads?: { id: string; type: number }[];
        };
        for (const channel of [
          ...(guild.channels ?? []),
          ...(guild.threads ?? []),
        ])
          this.channelTypes.set(channel.id, channel.type);
        break;
      }
      case "CHANNEL_CREATE":
      case "THREAD_CREATE": {
        const channel = data as { id: string; type: number };
        this.channelTypes.set(channel.id, channel.type);
        break;
      }
      case "READY": {
        const ready = data as {
          session_id: string;
          resume_gateway_url: string;
          user: { id: string; username: string };
          application: { id: string };
        };
        this.sessionId = ready.session_id;
        this.resumeGatewayUrl = ready.resume_gateway_url;
        this.applicationId = ready.application.id;
        this.botUserId = ready.user.id;
        this.reconnectAttempts = 0;
        this.markConnected();
        this.log.info(`Discord bot ready (user: ${ready.user.username})`);
        this.registerSlashCommands().catch((err) => {
          this.log.warn("Failed to register slash commands", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
        break;
      }
      case "RESUMED":
        this.reconnectAttempts = 0;
        this.markConnected();
        this.log.info("Discord session resumed");
        break;
      case "MESSAGE_CREATE":
        await this.handleMessageCreate(data as DiscordMessage);
        break;
      case "INTERACTION_CREATE":
        await this.handleInteraction(data as DiscordInteraction);
        break;
    }
  }

  private async handleMessageCreate(msg: DiscordMessage): Promise<void> {
    // Ignore bot messages (including own)
    if (msg.author.bot) return;

    const chatId = msg.guild_id
      ? `channel:${msg.channel_id}`
      : `dm:${msg.channel_id}`;
    const context = await this.messageContext(
      msg.channel_id,
      msg.guild_id,
      msg.channel?.type,
    );

    const text = msg.content.replace(/<@!?\d+>/g, "").trim();
    const pendingMedia = (msg.attachments ?? [])
      .filter((att) => att.size <= MAX_FILE_SIZE_BYTES)
      .slice(0, MAX_PENDING_MEDIA)
      .map((att) => ({
        kind: att.content_type?.startsWith("image/")
          ? ("image" as const)
          : ("file" as const),
        id: att.id,
        name: att.filename,
        ...(att.content_type ? { mimeType: att.content_type } : {}),
        size: att.size,
        url: att.url,
      }));
    if (!text && pendingMedia.length === 0) return;

    if (isSlashCommand(text)) {
      const cmd = text.split(/\s+/)[0].slice(1) as
        | "new"
        | "compact"
        | "help"
        | "whoami";
      this.emit("command", {
        chatId,
        ...context,
        userId: msg.author.id,
        userName: msg.author.username ?? "",
        roleIds: msg.member?.roles,
        messageId: msg.id,
        command: cmd,
        args: text.split(/\s+/).slice(1).join(" "),
      });
    } else {
      this.emit("message", {
        chatId,
        ...context,
        userId: msg.author.id,
        userName: msg.author.username ?? "",
        roleIds: msg.member?.roles,
        messageId: msg.id,
        text,
        mentioned:
          this.botUserId !== null &&
          (msg.mentions?.some((user) => user.id === this.botUserId) === true ||
            msg.referenced_message?.author?.id === this.botUserId),
        ...(pendingMedia.length ? { pendingMedia } : {}),
      });
    }
  }

  override async hydrateInbound(
    event: ChannelMessageEvent,
  ): Promise<ChannelMessageEvent> {
    return hydratePendingMedia(event, async (media) => {
      if (!media.url) return null;
      return media.kind === "image"
        ? downloadImageAsBase64(media.url)
        : downloadFileAsBase64(media.url, media.name ?? "file");
    });
  }

  // ─── Slash Commands ──────────────────────────────────────────

  private async registerSlashCommands(): Promise<void> {
    if (!this.applicationId) return;

    await this.apiRequest(
      `${DISCORD_API_BASE}/applications/${this.applicationId}/commands`,
      {
        method: "PUT",
        body: SLASH_COMMANDS.map((command) => ({
          ...command,
          ...(["new", "resume", "model", "upgrade"].includes(command.name)
            ? {
                options: [
                  {
                    type: 3,
                    name: "args",
                    description: "Command arguments",
                    required: false,
                  },
                ],
              }
            : {}),
        })),
      },
    );
    this.log.info("Registered Discord slash commands", {
      count: SLASH_COMMANDS.length,
    });
  }

  private async messageContext(
    channelId: string,
    guildId?: string,
    type?: number,
  ) {
    let channelType = type ?? this.channelTypes.get(channelId);
    if (guildId && channelType === undefined) {
      const response = await this.apiRequest(
        `${DISCORD_API_BASE}/channels/${channelId}`,
      );
      const channel = (await response.json()) as { type?: number };
      channelType = channel.type;
      if (channelType !== undefined)
        this.channelTypes.set(channelId, channelType);
    }
    const thread =
      channelType !== undefined && [10, 11, 12].includes(channelType);
    return {
      chatType: thread
        ? ("thread" as const)
        : guildId
          ? ("channel" as const)
          : ("dm" as const),
      ...(thread ? { threadId: channelId } : {}),
    };
  }

  private async handleInteraction(
    interaction: DiscordInteraction,
  ): Promise<void> {
    // Must always ACK a PING
    if (interaction.type === INTERACTION_TYPE_PING) return;

    if (
      ![INTERACTION_TYPE_APPLICATION_COMMAND, 3].includes(interaction.type) ||
      !interaction.data
    )
      return;

    const component =
      interaction.type === 3
        ? interaction.data.custom_id?.match(/^tp:(new|upgrade):([a-f0-9]+)$/)
        : null;
    if (interaction.type === 3 && !component) return;
    const commandName = component?.[1] ?? interaction.data.name;
    const user = interaction.member?.user ?? interaction.user;
    const chatId = interaction.guild_id
      ? `channel:${interaction.channel_id}`
      : `dm:${interaction.channel_id}`;

    // A deferred acknowledgement must be completed on the original interaction.
    await this.ackInteraction(interaction);
    const timer = setTimeout(
      () => this.interactionReplies.delete(interaction.id),
      15 * 60_000,
    );
    timer.unref?.();
    const previous = this.interactionReplies.get(interaction.id);
    if (previous) clearTimeout(previous.timer);
    this.interactionReplies.set(interaction.id, {
      applicationId: interaction.application_id,
      token: interaction.token,
      chatId,
      completed: false,
      timer,
    });

    this.emit("command", {
      chatId,
      ...(await this.messageContext(
        interaction.channel_id,
        interaction.guild_id,
        interaction.channel?.type,
      )),
      userId: user?.id ?? "",
      userName: user?.username ?? "",
      roleIds: interaction.member?.roles,
      messageId: interaction.id,
      command: commandName as "new" | "compact" | "help",
      args: component
        ? `--confirm ${component[2]}`
        : interaction.data.options
            ?.map((option) => String(option.value))
            .join(" "),
    });
  }

  private async ackInteraction(interaction: DiscordInteraction): Promise<void> {
    await this.interactionRequest(
      `${DISCORD_API_BASE}/interactions/${interaction.id}/${interaction.token}/callback`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type:
            interaction.type === 3
              ? 6
              : INTERACTION_CALLBACK_DEFERRED_CHANNEL_MESSAGE,
        }),
      },
    );
  }

  private async interactionRequest(
    url: string,
    init: RequestInit,
  ): Promise<void> {
    let response: Response;
    try {
      response = await fetch(url, init);
    } catch {
      // Fetch errors may include a URL containing the interaction token.
      throw new Error("Discord interaction request failed.");
    }
    await response.body?.cancel();
    if (!response.ok)
      throw new Error(
        `Discord interaction request failed: HTTP ${response.status}`,
      );
  }

  // ─── Message Sending (REST API) ──────────────────────────────

  // Shared adapter signature.
  override async sendPendingReply(
    chatId: string,
    text: string,
    opts?: SendMessageOptions,
  ): Promise<void> {
    const interaction = this.interactionReplies.get(
      String(opts?.replyToMessageId ?? ""),
    );
    if (interaction && !interaction.completed)
      await this.sendMessage(chatId, text, opts);
  }

  async sendMessage(
    chatId: string,
    text: string,
    opts?: SendMessageOptions,
  ): Promise<void> {
    const chunks = splitMessage(text, DISCORD_MAX_LENGTH);
    const channelId = chatId.split(":")[1];
    const replyId = String(opts?.replyToMessageId ?? "");
    const pending = this.interactionReplies.get(replyId);
    const interaction = pending?.completed ? undefined : pending;
    if (interaction && interaction.chatId !== chatId)
      throw new Error("Discord interaction reply channel mismatch.");

    for (let i = 0; i < chunks.length; i++) {
      const components =
        i === 0 && opts?.confirmation
          ? [
              {
                type: 1,
                components: [
                  {
                    type: 2,
                    style: 4,
                    label: "Confirm",
                    custom_id: `tp:${opts.confirmation.command}:${opts.confirmation.token}`,
                  },
                ],
              },
            ]
          : [];
      const body = { content: chunks[i], components };
      if (i === 0 && interaction) {
        await this.interactionRequest(
          `${DISCORD_API_BASE}/webhooks/${interaction.applicationId}/${interaction.token}/messages/@original`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          },
        );
      } else {
        await this.apiRequest(
          `${DISCORD_API_BASE}/channels/${channelId}/messages`,
          {
            method: "POST",
            body,
          },
        );
      }

      if (i < chunks.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (interaction) interaction.completed = true;
  }

  /**
   * Upload one file. A slash-command reply goes through the interaction
   * webhook: it fills a still-deferred response, otherwise adds a follow-up.
   */
  override async sendFile(
    chatId: string,
    file: FileAttachment,
    opts?: SendMessageOptions,
  ): Promise<void> {
    const interaction = this.interactionReplies.get(
      String(opts?.replyToMessageId ?? ""),
    );
    if (interaction && interaction.chatId !== chatId)
      throw new Error("Discord interaction reply channel mismatch.");
    const form = new FormData();
    form.set(
      "payload_json",
      JSON.stringify({ attachments: [{ id: 0, filename: file.filename }] }),
    );
    form.set(
      "files[0]",
      new Blob([Buffer.from(file.data, "base64")], { type: file.media_type }),
      file.filename,
    );
    if (!interaction) {
      await this.apiRequest(
        `${DISCORD_API_BASE}/channels/${chatId.split(":")[1]}/messages`,
        { method: "POST", body: form },
      );
    } else {
      const webhook = `${DISCORD_API_BASE}/webhooks/${interaction.applicationId}/${interaction.token}`;
      if (interaction.completed)
        await this.interactionRequest(webhook, { method: "POST", body: form });
      else {
        await this.interactionRequest(`${webhook}/messages/@original`, {
          method: "PATCH",
          body: form,
        });
        interaction.completed = true;
      }
    }
    this.log.info("Sent file", { chatId, filename: file.filename });
  }

  async sendTypingIndicator(chatId: string): Promise<void> {
    const channelId = chatId.split(":")[1];
    try {
      await this.apiRequest(
        `${DISCORD_API_BASE}/channels/${channelId}/typing`,
        {
          method: "POST",
        },
      );
    } catch {
      // Typing indicator is best-effort
    }
  }

  // ─── Streaming ─────────────────────────────────────────────────

  override async onTextUpdate(chatId: string, fullText: string): Promise<void> {
    const discordChannelId = chatId.split(":")[1];
    let controller = this.streamingControllers.get(chatId);
    if (!controller || controller.completed) {
      controller = new DiscordStreamingController(
        discordChannelId,
        this.apiRequest.bind(this),
        this.log,
      );
      this.streamingControllers.set(chatId, controller);
    }
    await controller.onText(fullText);
  }

  override async onStreamComplete(
    chatId: string,
    finalText: string,
  ): Promise<boolean> {
    const controller = this.streamingControllers.get(chatId);
    if (!controller) return false;
    try {
      return await controller.complete(finalText);
    } finally {
      this.streamingControllers.delete(chatId);
    }
  }

  override async onStreamError(chatId: string, error: string): Promise<void> {
    const controller = this.streamingControllers.get(chatId);
    if (!controller) return;
    try {
      await controller.error(error);
    } finally {
      this.streamingControllers.delete(chatId);
    }
  }

  // ─── REST API Helper ─────────────────────────────────────────

  private async apiRequest(
    url: string,
    options?: {
      method?: string;
      body?: Record<string, unknown> | Record<string, unknown>[] | FormData;
    },
  ): Promise<Response> {
    // fetch sets the multipart boundary itself.
    const form = options?.body instanceof FormData;
    const response = await fetch(url, {
      method: options?.method ?? "GET",
      headers: {
        Authorization: `Bot ${this.botToken}`,
        ...(form ? {} : { "Content-Type": "application/json" }),
        "User-Agent": USER_AGENT,
      },
      ...(options?.body
        ? {
            body:
              options.body instanceof FormData
                ? options.body
                : JSON.stringify(options.body),
          }
        : {}),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(
        `Discord API error ${url}: HTTP ${response.status} - ${errorText}`,
      );
    }

    return response;
  }

  // ─── Lifecycle Helpers ────────────────────────────────────────

  private cleanup(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatJitterTimer) {
      clearTimeout(this.heartbeatJitterTimer);
      this.heartbeatJitterTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.ws) {
      if (
        this.ws.readyState === WebSocket.OPEN ||
        this.ws.readyState === WebSocket.CONNECTING
      ) {
        this.ws.close();
      }
      this.ws = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.shouldStop) return;

    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.markDisconnected("Max reconnect attempts reached");
      this.log.error("Max reconnect attempts reached, giving up");
      return;
    }

    const delay =
      this.reconnectDelays[
        Math.min(this.reconnectAttempts, this.reconnectDelays.length - 1)
      ];
    this.reconnectAttempts++;

    this.log.info(
      `Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`,
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.shouldStop) {
        this.startGateway().catch((err) => {
          this.log.error("Reconnect failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }, delay);
  }
}
