// Adapted from Cherry Studio. See NOTICE for source and license.
import {
  downloadFileAsBase64,
  downloadImageAsBase64,
  type FileAttachment,
  hydratePendingMedia,
  type ImageAttachment,
  MAX_FILE_SIZE_BYTES,
} from "../../media";
import { Bot, InputFile, type Context } from "grammy";
import { convert as toMarkdownV2 } from "telegram-markdown-v2";

import {
  ChannelAdapter,
  type ChannelAdapterConfig,
  type ChannelMessageEvent,
  type SendMessageOptions,
} from "../../ChannelAdapter";
import {
  RATE_LIMIT_RETRIES,
  rateLimitWaitMs,
  waitForRateLimit,
} from "../../http";

const TELEGRAM_MAX_LENGTH = 4096;
/**
 * Plain-text chunk budget under MarkdownV2. We split the *plain* text (so each
 * chunk has an index-aligned plain fallback) and then escape it; escaping only
 * grows length, so this headroom keeps the formatted chunk within the 4096 hard
 * limit for normal prose. A pathological all-special-char chunk could still
 * overflow — Telegram then rejects it and the catch sends the plain chunk, which
 * is always within budget.
 */
const TELEGRAM_MARKDOWN_CHUNK_BUDGET = 3200;

import { splitMessage } from "../../utils";
import { SLASH_COMMANDS } from "../../constants";

function telegramContext(ctx: Context) {
  const threadId =
    ctx.msg && "message_thread_id" in ctx.msg
      ? ctx.msg.message_thread_id?.toString()
      : undefined;
  return {
    chatType: threadId
      ? ("thread" as const)
      : ctx.chat?.type === "private"
        ? ("dm" as const)
        : ctx.chat?.type === "channel"
          ? ("channel" as const)
          : ("group" as const),
    threadId,
  };
}

/** The message @-mentions this bot or replies to one of its messages. */
function mentionsBot(ctx: Context) {
  const message = ctx.message;
  if (!message) return false;
  if (message.reply_to_message?.from?.id === ctx.me.id) return true;
  const text = message.text ?? message.caption ?? "";
  const handle = `@${ctx.me.username}`.toLowerCase();
  return (message.entities ?? message.caption_entities ?? []).some(
    (entity) =>
      (entity.type === "text_mention" && entity.user.id === ctx.me.id) ||
      (entity.type === "mention" &&
        text
          .slice(entity.offset, entity.offset + entity.length)
          .toLowerCase() === handle),
  );
}

function withoutBotHandle(ctx: Context, text: string) {
  const stripped = text
    .replace(new RegExp(`@${ctx.me.username}\\b`, "gi"), "")
    .trim();
  return stripped || text;
}

export class TelegramAdapter extends ChannelAdapter {
  override get supportsFileDelivery(): boolean {
    return true;
  }
  private bot: Bot | null = null;
  private readonly botToken: string;

  // Long-polling reconnect with backoff. grammY rethrows fatal polling errors (401/409) out of
  // `bot.start()`; without this a recoverable 409/Conflict left the bot permanently down.
  // Mirrors the WebSocket adapters (Slack/Discord/QQ).
  private shouldStop = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stabilityTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly reconnectDelays = [1000, 2000, 5000, 10000, 30000, 60000];
  private readonly maxReconnectAttempts = 50;
  // Long polling has no "ready" event (a fatal 409 surfaces *after* `markConnected`), so
  // resetting the backoff budget on connect would let a persistent failure loop forever and
  // never hit the cap. Instead reset only after the bot has polled cleanly for this window —
  // so transient failures spread over the adapter's lifetime don't monotonically exhaust it.
  private readonly stabilityResetMs = 60_000;

  constructor(config: ChannelAdapterConfig<"telegram">) {
    super(config);
    this.botToken = config.channelConfig.bot_token;
  }

  protected override async checkReady(): Promise<boolean> {
    return !!this.botToken;
  }

  protected override async performConnect(): Promise<void> {
    if (!this.botToken) {
      throw new Error("Telegram bot token is required");
    }
    this.shouldStop = false;
    this.reconnectAttempts = 0;
    await this.startBot();
  }

  private async startBot(): Promise<void> {
    const bot = new Bot(this.botToken);
    this.bot = bot;

    // 429s are retried with the server's wait; long polling has its own backoff.
    bot.api.config.use(async (prev, method, payload, signal) => {
      for (let attempt = 0; ; attempt++) {
        const result = await prev(method, payload, signal);
        if (
          result.ok ||
          result.error_code !== 429 ||
          method === "getUpdates" ||
          attempt >= RATE_LIMIT_RETRIES
        )
          return result;
        await waitForRateLimit(rateLimitWaitMs(null, result));
      }
    });

    for (const command of SLASH_COMMANDS) {
      bot.command(command.name, (ctx) => {
        this.emit("command", {
          chatId: ctx.chat.id.toString(),
          ...telegramContext(ctx),
          userId: ctx.from?.id.toString() ?? "",
          userName: ctx.from?.first_name ?? "",
          messageId: ctx.msg.message_id.toString(),
          command: command.name,
          args: ctx.match,
        });
      });
    }
    bot.on("callback_query:data", async (ctx) => {
      const match = ctx.callbackQuery.data.match(
        /^tp:(new|upgrade):([a-f0-9]+)$/,
      );
      await ctx.answerCallbackQuery();
      if (!match || !ctx.chat) return;
      this.emit("command", {
        chatId: ctx.chat.id.toString(),
        ...telegramContext(ctx),
        userId: ctx.from.id.toString(),
        userName: ctx.from.first_name,
        messageId: `callback:${ctx.callbackQuery.id}`,
        command: match[1],
        args: `--confirm ${match[2]}`,
      });
    });

    // Text message handler
    bot.on("message:text", (ctx) => {
      this.emit("message", {
        chatId: ctx.chat.id.toString(),
        ...telegramContext(ctx),
        userId: ctx.from?.id?.toString() ?? "",
        userName: ctx.from?.first_name ?? "",
        messageId: String(ctx.message.message_id),
        text: withoutBotHandle(ctx, ctx.message.text),
        mentioned: mentionsBot(ctx),
      });
    });

    // Photos and documents are referenced here and downloaded only after admission.
    bot.on("message:photo", (ctx) => {
      const largest = ctx.message.photo.at(-1);
      if (!largest) return;
      this.emit("message", {
        chatId: ctx.chat.id.toString(),
        ...telegramContext(ctx),
        userId: ctx.from?.id?.toString() ?? "",
        userName: ctx.from?.first_name ?? "",
        messageId: String(ctx.message.message_id),
        text: withoutBotHandle(ctx, ctx.message.caption?.trim() ?? ""),
        mentioned: mentionsBot(ctx),
        pendingMedia: [
          { kind: "image", id: largest.file_id, size: largest.file_size },
        ],
      });
    });

    bot.on("message:document", (ctx) => {
      const doc = ctx.message.document;
      if (doc.file_size && doc.file_size > MAX_FILE_SIZE_BYTES) {
        this.log.warn("Document too large, skipping", {
          filename: doc.file_name,
          size: doc.file_size,
        });
        return;
      }
      this.emit("message", {
        chatId: ctx.chat.id.toString(),
        ...telegramContext(ctx),
        userId: ctx.from?.id?.toString() ?? "",
        userName: ctx.from?.first_name ?? "",
        messageId: String(ctx.message.message_id),
        text: withoutBotHandle(ctx, ctx.message.caption?.trim() ?? ""),
        mentioned: mentionsBot(ctx),
        pendingMedia: [
          {
            kind: "file",
            id: doc.file_id,
            name: doc.file_name ?? "document",
            mimeType: doc.mime_type,
            size: doc.file_size,
          },
        ],
      });
    });

    // Register bot commands with Telegram
    await bot.api.setMyCommands(
      SLASH_COMMANDS.map(({ name, description }) => ({
        command: name,
        description,
      })),
    );
    if (this.shouldStop || this.bot !== bot) return;

    // Error handler — err is a BotError wrapping the original cause in err.error
    bot.catch((err) => {
      const cause = err.error;
      const msg = cause instanceof Error ? cause.message : String(cause);
      this.log.error(`Bot error: ${msg}`);
    });

    // Start long polling (fire-and-forget). `bot.start()` only resolves when the bot stops;
    // a fatal polling error (e.g. 409 Conflict) rejects here — schedule a backoff reconnect.
    bot.start().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.clearStabilityTimer();
      this.markDisconnected(msg);
      this.log.error(`Polling stopped: ${msg}`);
      this.scheduleReconnect();
    });

    this.markConnected();
    this.log.info("Telegram bot polling started");

    // Reset the reconnect budget once this connection has stayed up for the stability window.
    // The `this.bot === bot` guard ensures a stale timer from a superseded connection no-ops.
    this.clearStabilityTimer();
    this.stabilityTimer = setTimeout(() => {
      this.stabilityTimer = null;
      if (!this.shouldStop && this.bot === bot) this.reconnectAttempts = 0;
    }, this.stabilityResetMs);
  }

  private clearStabilityTimer(): void {
    if (this.stabilityTimer) {
      clearTimeout(this.stabilityTimer);
      this.stabilityTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.shouldStop || this.reconnectTimer) return;

    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.log.error("Telegram max reconnect attempts reached, giving up");
      return;
    }

    const delay =
      this.reconnectDelays[
        Math.min(this.reconnectAttempts, this.reconnectDelays.length - 1)
      ];
    this.reconnectAttempts++;
    this.log.info(
      `Telegram reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`,
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.shouldStop) return;
      this.startBot().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.markDisconnected(msg);
        this.log.error(`Telegram reconnect failed: ${msg}`);
        this.scheduleReconnect();
      });
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  protected override async performDisconnect(): Promise<void> {
    this.shouldStop = true;
    this.clearReconnectTimer();
    this.clearStabilityTimer();
    if (this.bot) {
      if (this.bot.isRunning()) await this.bot.stop();
      this.bot = null;
      this.log.info("Telegram bot stopped");
    }
  }

  override async hydrateInbound(
    event: ChannelMessageEvent,
  ): Promise<ChannelMessageEvent> {
    return hydratePendingMedia(event, async (media) =>
      media.kind === "image"
        ? ((await this.downloadTelegramFile(media.id))[0] ?? null)
        : ((
            await this.downloadTelegramDocument(
              media.id,
              media.name ?? "document",
              media.mimeType,
            )
          )[0] ?? null),
    );
  }

  private async downloadTelegramFile(
    fileId: string,
  ): Promise<ImageAttachment[]> {
    if (!this.bot) return [];
    try {
      const file = await this.bot.api.getFile(fileId);
      if (!file.file_path) return [];
      const url = `https://api.telegram.org/file/bot${this.botToken}/${file.file_path}`;
      const attachment = await downloadImageAsBase64(url);
      return attachment ? [attachment] : [];
    } catch (error) {
      this.log.warn("Failed to download Telegram file", {
        fileId,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  private async downloadTelegramDocument(
    fileId: string,
    filename: string,
    mimeType?: string,
  ): Promise<FileAttachment[]> {
    if (!this.bot) return [];
    try {
      const file = await this.bot.api.getFile(fileId);
      if (!file.file_path) return [];
      const url = `https://api.telegram.org/file/bot${this.botToken}/${file.file_path}`;
      const attachment = await downloadFileAsBase64(url, filename);
      if (!attachment) return [];
      // Override media_type with Telegram's reported mime_type if available
      if (mimeType) attachment.media_type = mimeType;
      return [attachment];
    } catch (error) {
      this.log.warn("Failed to download Telegram document", {
        fileId,
        filename,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  async sendMessage(
    chatId: string,
    text: string,
    opts?: SendMessageOptions,
  ): Promise<void> {
    if (!this.bot) {
      throw new Error("Bot is not connected");
    }

    const parseMode = opts?.parseMode ?? "MarkdownV2";
    const isMarkdown = parseMode === "MarkdownV2";
    // Split the PLAIN text first and escape each chunk, so the MarkdownV2 send and
    // its plain-text fallback share one chunk boundary. (Splitting the *formatted*
    // text and then re-splitting the *raw* text by the same index misaligns — escaping
    // changes lengths/boundaries — dropping, duplicating, or passing `undefined` chunks.)
    const plainChunks = splitMessage(
      text,
      isMarkdown ? TELEGRAM_MARKDOWN_CHUNK_BUDGET : TELEGRAM_MAX_LENGTH,
    );

    for (let i = 0; i < plainChunks.length; i++) {
      const plain = plainChunks[i];
      const formatted = isMarkdown ? toMarkdownV2(plain).trimEnd() : plain;
      // Telegram message ids are numeric; a string replyToMessageId (QQ's msg_id) isn't ours.
      const replyParams =
        typeof opts?.replyToMessageId === "number" && i === 0
          ? { reply_parameters: { message_id: opts.replyToMessageId } }
          : {};
      const confirmation =
        i === 0 && opts?.confirmation
          ? {
              reply_markup: {
                inline_keyboard: [
                  [
                    {
                      text: "Confirm",
                      callback_data: `tp:${opts.confirmation.command}:${opts.confirmation.token}`,
                    },
                  ],
                ],
              },
            }
          : {};

      try {
        await this.bot.api.sendMessage(chatId, formatted, {
          parse_mode: parseMode,
          ...replyParams,
          ...confirmation,
        });
      } catch (error) {
        // Fallback to plain text if MarkdownV2 parsing fails — same chunk content.
        if (isMarkdown) {
          this.log.warn("MarkdownV2 send failed, falling back to plain text", {
            chatId,
            error: error instanceof Error ? error.message : String(error),
          });
          await this.bot.api.sendMessage(chatId, plain, {
            ...replyParams,
            ...confirmation,
          });
        } else {
          throw error;
        }
      }

      // Small delay between chunks to avoid rate limiting
      if (i < plainChunks.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }

  override async sendFile(chatId: string, file: FileAttachment): Promise<void> {
    if (!this.bot) {
      throw new Error("Bot is not connected");
    }
    const buffer = Buffer.from(file.data, "base64");
    const upload = new InputFile(buffer, file.filename);
    if (
      /^image\/(?:jpeg|png|webp)$/.test(file.media_type) &&
      buffer.length <= 10 * 1024 ** 2
    )
      await this.bot.api.sendPhoto(chatId, upload);
    else await this.bot.api.sendDocument(chatId, upload);
    this.log.info("Sent file", {
      chatId,
      filename: file.filename,
      size: file.size,
    });
  }

  override async onTextUpdate(chatId: string, fullText: string): Promise<void> {
    if (!this.bot) return;
    // Telegram's sendMessageDraft edits the message in-place. The bot library
    // handles its own throttle internally.
    await this.bot.api.sendMessageDraft(Number(chatId), 0, fullText);
  }

  async sendTypingIndicator(chatId: string): Promise<void> {
    if (!this.bot) {
      throw new Error("Bot is not connected");
    }

    await this.bot.api.sendChatAction(chatId, "typing");
  }
}
