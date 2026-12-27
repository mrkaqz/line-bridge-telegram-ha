import { Commands, parseCommand } from "./commands.ts";
import {
  describe, LINE_MEDIA_MAX, oneLine, prefix, splitText, TG_CAPTION_MAX, TG_DOWNLOAD_MAX, TG_TEXT_MAX,
  topicName, truncate,
} from "./format.ts";
import { Health, systemClock } from "./health.ts";
import type { Clock } from "./health.ts";
import { LineRejectedError, LineSessionError } from "./line/port.ts";
import type { LineEvent, LinePort, LineSendResult, RawLineOp } from "./line/port.ts";
import type { ChatRow, InboxRow, OutboxPart, OutboxRow, Store } from "./store.ts";
import { TelegramPermanentError, TelegramTopicGoneError } from "./telegram-port.ts";
import type { TelegramPort, TgIncoming } from "./telegram-port.ts";

/** Only event names, counts, masked ids and error class names may be logged. */
export type Logger = (event: string, data?: { chat?: string; count?: number; error?: string }) => void;

export function errorName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

export function maskId(id: string): string {
  return `${id.slice(0, 1)}…${id.slice(-4)}`;
}

/** Telegram will not make topics. Not an error of the message, so it stays pending. */
class TopicSetupError extends Error {}

export const CHAT_TTL_MS = 10 * 60_000;
export const RETRY_BASE_MS = 1000;
export const RETRY_MAX_MS = 60_000;

/** Delay before the next try after `failures` failures in a row. */
function backoff(failures: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS);
}

/** One serial worker per key, so a stuck or failing chat never holds up another. */
class Lanes {
  stopped = false;
  #clock: Clock;
  #log: Logger;
  #running = new Map<string, Promise<void>>();
  #waiting = new Map<string, unknown>();
  #failures = new Map<string, number>();
  #dirty = new Set<string>();

  constructor(clock: Clock, log: Logger) {
    this.#clock = clock;
    this.#log = log;
  }

  /** `step` returns false when there is nothing to do, and throws to be retried later. */
  kick(key: string, step: () => Promise<boolean>): void {
    if (this.stopped || this.#waiting.has(key)) return;
    if (this.#running.has(key)) {
      this.#dirty.add(key);
      return;
    }
    this.#running.set(key, Promise.resolve().then(() => this.#run(key, step)));
  }

  async #run(key: string, step: () => Promise<boolean>): Promise<void> {
    try {
      do {
        this.#dirty.delete(key);
        while (!this.stopped && (await step())) this.#failures.delete(key);
      } while (!this.stopped && this.#dirty.has(key));
      this.#failures.delete(key);
    } catch (error) {
      const failures = (this.#failures.get(key) ?? 0) + 1;
      this.#failures.set(key, failures);
      this.#log("retry", { count: failures, error: errorName(error) });
      if (!this.stopped) {
        this.#waiting.set(key, this.#clock.setTimeout(() => {
          this.#waiting.delete(key);
          this.kick(key, step);
        }, backoff(failures)));
      }
    } finally {
      this.#running.delete(key);
    }
  }

  stop(): Promise<unknown> {
    this.stopped = true;
    for (const timer of this.#waiting.values()) this.#clock.clearTimeout(timer);
    this.#waiting.clear();
    return Promise.allSettled(this.#running.values());
  }
}

export interface BridgeOptions {
  store: Store;
  line: LinePort;
  telegram: TelegramPort;
  chatId: number;
  ownerId: number;
  clock?: Clock;
  log?: Logger;
  stopTimeoutMs?: number;
}

export class Bridge {
  #store: Store;
  #line: LinePort;
  #tg: TelegramPort;
  #options: BridgeOptions;
  #clock: Clock;
  #log: Logger;
  #lanes: Lanes;
  #health: Health;
  #commands: Commands;
  #tasks = new Set<Promise<void>>();
  /** Rows being sent as one message, per chat. */
  #batch = new Map<string, InboxRow[]>();
  /** /new requests waiting for the chat's inbound lane. */
  #opening = new Map<string, { num: number; replyTo: number }>();
  #lineReady = false;
  #topicsBlocked = false;
  /** Start attempts run one after another through this chain, which never rejects. */
  #lineStarts = Promise.resolve();
  /** Bumped by each new request: older attempts and their retries are then ignored. */
  #lineRequest = 0;
  #lineRetry: unknown;
  #stopping: Promise<void> | undefined;

  constructor(options: BridgeOptions) {
    this.#options = options;
    this.#store = options.store;
    this.#line = options.line;
    this.#tg = options.telegram;
    this.#clock = options.clock ?? systemClock;
    this.#log = options.log ?? (() => {});
    this.#lanes = new Lanes(this.#clock, this.#log);
    this.#health = new Health(this.#clock, (text) => this.#notify(null, text));
    this.#commands = new Commands({
      store: this.#store,
      line: this.#line,
      telegram: this.#tg,
      health: this.#health,
      log: this.#log,
      notify: (topicId, text, replyTo) => this.#notify(topicId, text, replyTo),
      track: (work) => this.#track(work),
      afterLogin: () => {
        this.#health.loggedIn();
        return this.#startLine();
      },
      deleteLoginMessages: () => this.#deleteLoginMessages(),
      logout: () => this.#logout(),
      open: ({ mid, num }, replyTo) => {
        this.#opening.set(mid, { num, replyTo });
        this.#kickInbound(mid);
      },
    });
  }

  async start(): Promise<void> {
    this.#line.onOp((op) => this.#onOp(op));
    this.#line.onStatus((status) => {
      this.#log(`line_${status}`);
      this.#health.update(status);
    });
    this.#tg.onIncoming((message) => this.#onTelegram(message));

    // A send that was in progress when we died may or may not have reached LINE.
    this.#store.transaction(() => {
      for (const row of this.#store.sendingRows()) {
        this.#store.settleOutbox(row.seq, "uncertain");
        this.#store.addNotice(row.topicId, UNCERTAIN, row.tgMessageId);
      }
    });
    this.#deleteLoginMessages();
    for (const topicId of this.#store.noticeTopics()) this.#kickNotices(topicId);
    this.#track(this.#checkMembers());
    for (const mid of this.#store.pendingInboxChats()) this.#kickInbound(mid);

    await this.#startLine();
    if (this.#lanes.stopped) return;
    this.#lineReady = true;
    for (const mid of this.#store.queuedChats()) this.#kickOutbound(mid);
  }

  stop(): Promise<void> {
    this.#stopping ??= this.#shutdown();
    return this.#stopping;
  }

  async #shutdown(): Promise<void> {
    const lanes = this.#lanes.stop();
    this.#health.stop();
    this.#clock.clearTimeout(this.#lineRetry);
    const lineStopped = Promise.resolve()
      .then(() => this.#line.stop())
      .catch((error) => this.#log("line_stop_failed", { error: errorName(error) }));
    let timer: unknown;
    const timeout = new Promise<void>((resolve) => {
      timer = this.#clock.setTimeout(() => {
        this.#log("stop_timeout");
        resolve();
      }, this.#options.stopTimeoutMs ?? 10_000);
    });
    await Promise.race([Promise.allSettled([lanes, lineStopped, this.#lineStarts, ...this.#tasks]), timeout]);
    this.#clock.clearTimeout(timer);
    for (const { num, replyTo } of this.#opening.values()) {
      this.#store.addNotice(null, `Not opened: the app stopped first. Send /new ${num} again`, replyTo);
    }
    this.#opening.clear();
    this.#store.close();
  }

  #track(work: Promise<void>): void {
    const task: Promise<void> = work
      .catch((error) => this.#log("task_failed", { error: errorName(error) }))
      .finally(() => this.#tasks.delete(task));
    this.#tasks.add(task);
  }

  /** (Re)starts LINE, replacing any attempt or retry already pending. */
  #startLine(): Promise<void> {
    this.#clock.clearTimeout(this.#lineRetry);
    return this.#queueStart(++this.#lineRequest, 0);
  }

  /** True when logged out. Otherwise LINE is started again, as it was. */
  async #logout(): Promise<boolean> {
    // a start or retry that is pending must not bring the session back
    this.#clock.clearTimeout(this.#lineRetry);
    this.#lineRequest++;
    try {
      await this.#line.logout();
    } catch (error) {
      this.#log("logout_failed", { error: errorName(error) });
      void this.#startLine();
      return false;
    }
    this.#health.loggedOut();
    return true;
  }

  #queueStart(request: number, failures: number): Promise<void> {
    const stale = () => request !== this.#lineRequest || this.#lanes.stopped;
    this.#lineStarts = this.#lineStarts
      .then(async () => {
        if (stale()) return;
        try {
          await this.#line.start(this.#store.cursor());
        } catch (error) {
          this.#log("line_start_failed", { error: errorName(error) });
          if (stale()) return;
          // No session: stay up so that /login works. Never log in by ourselves.
          if (error instanceof LineSessionError) return this.#health.update("session_lost");
          this.#health.update("disconnected");
          this.#lineRetry = this.#clock.setTimeout(
            () => void this.#queueStart(request, failures + 1), backoff(failures + 1));
        }
      })
      .catch((error) => this.#log("task_failed", { error: errorName(error) }));
    return this.#lineStarts;
  }

  async #checkMembers(): Promise<void> {
    if ((await this.#tg.memberCount()) > 2) {
      this.#notify(null, "⚠️ This group has members besides you and the bot. They can see your LINE messages");
    }
  }

  // ---- notices and cleanup ----

  #notify(topicId: number | null, text: string, replyTo?: number): void {
    this.#store.addNotice(topicId, text, replyTo ?? null);
    this.#kickNotices(topicId);
  }

  #kickNotices(topicId: number | null): void {
    this.#lanes.kick(`notice:${topicId}`, async () => {
      const notice = this.#store.nextNotice(topicId);
      if (!notice) return false;
      try {
        await this.#tg.sendText(topicId, notice.text, { replyTo: notice.replyTo ?? undefined });
      } catch (error) {
        if (!(error instanceof TelegramPermanentError || error instanceof TelegramTopicGoneError)) throw error;
        this.#log("notice_rejected", { error: errorName(error) });
        if (notice.topicId !== null || notice.replyTo !== null) {
          this.#store.moveNoticeToGeneral(notice.seq);
          this.#kickNotices(null);
          return true;
        }
      }
      this.#store.deleteNotice(notice.seq);
      return true;
    });
  }

  #deleteLoginMessages(): void {
    this.#store.releaseLoginMessages();
    this.#lanes.kick("login-cleanup", async () => {
      const id = this.#store.nextLoginMessage();
      if (id === undefined) return false;
      try {
        await this.#tg.deleteMessage(id);
      } catch (error) {
        if (!(error instanceof TelegramPermanentError || error instanceof TelegramTopicGoneError)) throw error;
        this.#log("delete_rejected", { error: errorName(error) });
      }
      this.#store.forgetLoginMessage(id);
      return true;
    });
  }

  // ---- LINE -> Telegram ----

  #onOp(op: RawLineOp): void {
    if (this.#store.acceptOp(op)) this.#kickInbound(op.chatMid);
  }

  #kickInbound(mid: string): void {
    this.#lanes.kick(`in:${mid}`, () => this.#inbound(mid));
  }

  /** Is this message one of ours coming back? */
  #gate(row: InboxRow): "go" | "echo" | "hold" {
    if (!row.isOwn) return "go";
    if (this.#store.isEcho(row.messageId)) return "echo";
    return this.#store.outboxBusy(row.chatMid) ? "hold" : "go";
  }

  async #inbound(mid: string): Promise<boolean> {
    if (this.#opening.has(mid)) return this.#open(mid);
    const rows = this.#store.pendingInbox(mid, 100);
    const row = rows[0];
    if (!row) return false;
    try {
      if (row.kind === "unsend") {
        await this.#unsend(row);
        return true;
      }
      const gate = this.#gate(row);
      if (gate === "hold") return false; // the outbox lane kicks us when it settles
      if (gate === "echo" || this.#store.chat(mid)?.override === "off") {
        this.#store.finishInbox(row.seq, "done");
        return true;
      }
      const chat = await this.#chatInfo(mid);
      if (chat.override !== "on" && (chat.override === "off" || chat.muted || chat.official)) {
        this.#store.finishInbox(row.seq, "done");
        return true;
      }
      await this.#forward(chat, rows, await this.#line.decode(row.payload));
    } catch (error) {
      if (!(error instanceof TelegramPermanentError || error instanceof LineRejectedError)) throw error;
      this.#log("forward_failed", { chat: maskId(mid), error: errorName(error) });
      const topicId = this.#store.chat(mid)?.topicId ?? null;
      this.#store.transaction(() => {
        // A merged batch shares one fate; only rows that went into it were affected.
        for (const failed of this.#batch.get(mid) ?? [row]) this.#store.finishInbox(failed.seq, "failed");
        this.#store.addNotice(topicId, "⚠️ Could not forward a message from LINE. Open it in LINE");
      });
      this.#kickNotices(topicId);
    } finally {
      this.#batch.delete(mid);
    }
    return true;
  }

  /**
   * A /new request, run by the chat's inbound lane so that only that lane creates topics.
   * It changes nothing in LINE. A LINE problem ends it; a passing Telegram one is retried.
   */
  async #open(mid: string): Promise<boolean> {
    const { replyTo } = this.#opening.get(mid)!;
    const answer = (text: string) => {
      this.#opening.delete(mid);
      this.#notify(null, text, replyTo);
      return true;
    };
    let chat: ChatRow;
    try {
      chat = await this.#chatInfo(mid);
    } catch (error) {
      if (this.#lanes.stopped) return false; // cut short by us: answered by stop()
      this.#log("open_failed", { error: errorName(error) });
      return answer(error instanceof LineSessionError
        ? "Not opened: LINE session lost. Use /login, then try again"
        : "Not opened: could not reach LINE. Try again later");
    }
    const name = oneLine(chat.name);
    try {
      await this.#sendToTopic(chat, (topicId) => this.#tg.sendText(topicId, `Type here to send to ${name}`));
    } catch (error) {
      if (error instanceof TopicSetupError) {
        return answer("Not opened: could not create a topic. Check the group's Topics setting and the bot's Manage Topics right");
      }
      if (error instanceof TelegramPermanentError) return answer("Not opened: Telegram refused the message");
      throw error;
    }
    // Without this the answers would never arrive.
    const { override } = this.#store.chat(mid)!;
    const turnOn = override === "off" || (override === null && Boolean(chat.muted || chat.official));
    if (turnOn) this.#store.setOverride(mid, "on");
    return answer(`Opened ${name}. Type in its topic to send${turnOn ? ". Forwarding was turned on for this chat" : ""}`);
  }

  async #chatInfo(mid: string): Promise<ChatRow> {
    const cached = this.#store.chat(mid);
    const known = cached?.fetchedAt != null;
    if (known && this.#clock.now() - cached.fetchedAt! < CHAT_TTL_MS) return cached;
    try {
      this.#store.saveChatInfo(mid, await this.#line.getChat(mid), this.#clock.now());
    } catch (error) {
      if (!known) {
        if (!(error instanceof LineRejectedError)) throw error;
        // Better an unnamed chat than lost messages. Not saved, so the next message asks again.
        const kind = mid.startsWith("c") ? "group" : mid.startsWith("r") ? "room" : "user";
        const stored = this.#store.ensureChat(mid);
        return { ...stored, kind, name: stored.name || `LINE ${mid.slice(-4)}` };
      }
      this.#log("chat_info_stale", { chat: maskId(mid), error: errorName(error) });
    }
    return this.#store.chat(mid)!;
  }

  /** Only the chat's own inbound lane calls this, so a topic is never created twice. */
  async #ensureTopic(chat: ChatRow): Promise<number> {
    const existing = this.#store.chat(chat.mid)?.topicId;
    if (existing != null) return existing;
    let id: number;
    try {
      id = await this.#tg.createTopic(topicName(chat.name));
    } catch (error) {
      if (!(error instanceof TelegramPermanentError)) throw error;
      if (!this.#topicsBlocked) {
        this.#topicsBlocked = true;
        this.#notify(null, TOPICS_BLOCKED);
      }
      throw new TopicSetupError();
    }
    this.#topicsBlocked = false;
    this.#store.setTopic(chat.mid, id);
    return id;
  }

  /** `send` must look up any reply target itself: a new topic has no old messages. */
  async #sendToTopic(chat: ChatRow, send: (topicId: number) => Promise<number>): Promise<number> {
    const topicId = await this.#ensureTopic(chat);
    try {
      return await send(topicId);
    } catch (error) {
      if (!(error instanceof TelegramTopicGoneError)) throw error;
      this.#store.dropTopic(chat.mid, topicId);
      return send(await this.#ensureTopic(chat));
    }
  }

  async #forward(chat: ChatRow, rows: InboxRow[], event: LineEvent): Promise<void> {
    const row = rows[0]!;
    const content = event.content;
    const who = prefix(event, row.isOwn === 1, chat.kind);
    const replyTo = () =>
      event.replyToMessageId ? this.#store.tgIdForLine(chat.mid, event.replyToMessageId) : undefined;

    if (content.type === "media" || content.type === "sticker") {
      let text: string | undefined;
      const tooBig = "[File over 50 MB. Open it in LINE]";
      if (content.type === "media" && (content.size ?? 0) > LINE_MEDIA_MAX) text = who + tooBig;
      const file = text === undefined ? await this.#line.download(event) : undefined;
      if (file && file.bytes.length > LINE_MEDIA_MAX) text = who + tooBig;
      const type = content.type === "sticker" ? "image" : content.media;
      const caption = truncate(who.replace(/: $/, ""), TG_CAPTION_MAX);
      const id = await this.#sendToTopic(chat, (topicId) =>
        text === undefined
          ? this.#tg.sendMedia(topicId, { type, ...file! }, caption, { replyTo: replyTo() })
          : this.#tg.sendText(topicId, text, { replyTo: replyTo() }));
      this.#store.transaction(() => {
        this.#store.map(chat.mid, row.messageId, id);
        this.#store.finishInbox(row.seq, "done");
      });
      return;
    }

    const batch = [row];
    this.#batch.set(chat.mid, batch);
    let text = who + describe(content);
    if (content.type === "text" && !event.replyToMessageId) {
      for (const next of rows.slice(1)) {
        if (next.kind !== "message" || this.#gate(next) !== "go") break;
        // A decode problem belongs to that row; it gets handled when it is first in line.
        const other = await this.#line.decode(next.payload).catch(() => null);
        if (other?.content.type !== "text" || other.replyToMessageId) break;
        const joined = `${text}\n${prefix(other, next.isOwn === 1, chat.kind)}${describe(other.content)}`;
        if (joined.length > TG_TEXT_MAX) break;
        text = joined;
        batch.push(next);
      }
    }

    const chunks = splitText(text);
    for (let i = row.progress; i < chunks.length; i++) {
      const id = await this.#sendToTopic(chat, (topicId) =>
        this.#tg.sendText(topicId, chunks[i]!, { replyTo: i === 0 ? replyTo() : undefined }));
      this.#store.transaction(() => {
        for (const sent of batch) this.#store.map(chat.mid, sent.messageId, id);
        this.#store.setProgress(row.seq, i + 1);
        if (i === chunks.length - 1) for (const sent of batch) this.#store.finishInbox(sent.seq, "done");
      });
    }
    // Only reachable if the chunk count shrank between attempts.
    if (row.progress >= chunks.length) this.#store.finishInbox(row.seq, "done");
  }

  async #unsend(row: InboxRow): Promise<void> {
    const tgId = this.#store.tgIdForLine(row.chatMid, row.messageId);
    const topicId = this.#store.chat(row.chatMid)?.topicId;
    if (tgId !== undefined && topicId != null) {
      try {
        await this.#tg.sendText(topicId, "🚫 This message was unsent in LINE", { replyTo: tgId });
      } catch (error) {
        if (!(error instanceof TelegramTopicGoneError)) throw error;
        this.#store.dropTopic(row.chatMid, topicId); // the original is gone with it
      }
    }
    this.#store.finishInbox(row.seq, "done");
  }

  // ---- Telegram -> LINE ----

  #onTelegram(message: TgIncoming): void {
    if (message.chatId !== this.#options.chatId || message.fromId !== this.#options.ownerId) return;
    const command = parseCommand(message.text);
    if (command !== null) return this.#commands.handle(command, message);

    const { topicId, messageId } = message;
    if (topicId === null) {
      return this.#notify(null, "To send to LINE, type in a chat topic (commands: /status /chats /new /login)", messageId);
    }
    const chat = this.#store.chatByTopic(topicId);
    if (!chat) return this.#notify(topicId, "This topic is not linked to a LINE chat. Message not sent", messageId);

    const parts: OutboxPart[] = [];
    if (message.stickerEmoji) {
      parts.push({ kind: "text", text: message.stickerEmoji });
    } else {
      const { file } = message;
      if (file) {
        parts.push({
          kind: "media", fileId: file.id, fileName: file.name, mime: file.mime, size: file.size,
          mediaType: file.type === "image" ? "image" : "file",
        });
      }
      const text = message.text ?? message.caption;
      if (text) parts.push({ kind: "text", text });
    }
    if (!parts[0]) return this.#notify(topicId, "This message type is not supported yet. Not sent to LINE", messageId);
    parts[0].replyTgId = message.replyToMessageId;
    this.#store.addOutbox(message.updateId, chat.mid, topicId, messageId, parts);
    this.#kickOutbound(chat.mid);
  }

  #kickOutbound(mid: string): void {
    if (this.#lineReady) this.#lanes.kick(`out:${mid}`, () => this.#outbound(mid));
  }

  async #outbound(mid: string): Promise<boolean> {
    const row = this.#store.nextQueued(mid);
    if (!row) return false;

    let bytes: Uint8Array | undefined;
    if (row.kind === "media") {
      const tooBig = "❌ Not sent: the file is over 20 MB";
      if ((row.size ?? 0) > TG_DOWNLOAD_MAX) return this.#settle(row, "failed", tooBig);
      try {
        bytes = await this.#tg.downloadFile(row.fileId!);
      } catch (error) {
        if (this.#lanes.stopped) return false; // cut short by us, so still "queued"
        this.#log("download_failed", { chat: maskId(mid), error: errorName(error) });
        return this.#settle(row, "failed", "❌ Not sent: could not download the file from Telegram");
      }
      if (bytes.length > TG_DOWNLOAD_MAX) return this.#settle(row, "failed", tooBig);
    }
    if (this.#lanes.stopped) return false; // still "queued": sent after restart

    const replyTo = row.replyTgId === null ? undefined : this.#store.lineIdForTg(mid, row.replyTgId);
    this.#store.markSending(row.seq); // must be durable before LINE can have the message
    let result: LineSendResult;
    try {
      result = row.kind === "text"
        ? await this.#line.sendText(mid, row.text!, { replyTo })
        : await this.#line.sendMedia(
          mid,
          { type: row.mediaType!, bytes: bytes!, filename: row.fileName!, mime: row.mime! },
          { replyTo },
        );
    } catch (error) {
      this.#log("send_failed", { chat: maskId(mid), error: errorName(error) });
      if (error instanceof LineRejectedError) {
        return this.#settle(row, "failed", "❌ Not sent: LINE refused this message");
      }
      if (error instanceof LineSessionError) {
        return this.#settle(row, "failed", "❌ Not sent: LINE session lost. Use /login, then send it again");
      }
      return this.#settle(row, "uncertain", UNCERTAIN);
    }
    return this.#settle(row, "sent", null, result.messageId);
  }

  #settle(row: OutboxRow, state: "sent" | "failed" | "uncertain", notice: string | null, lineId: string | null = null): true {
    this.#store.transaction(() => {
      this.#store.settleOutbox(row.seq, state, lineId);
      if (lineId !== null) this.#store.map(row.chatMid, lineId, row.tgMessageId);
      if (notice !== null) this.#store.addNotice(row.topicId, notice, row.tgMessageId);
    });
    if (notice !== null) this.#kickNotices(row.topicId);
    this.#kickInbound(row.chatMid); // release a held own message
    return true;
  }
}

const TOPICS_BLOCKED =
  "⚠️ Cannot create topics. Check that Topics is on in the group and the bot is an admin with Manage Topics. " +
  "LINE messages will wait and be forwarded once this is fixed";
const UNCERTAIN = "⚠️ Not sure whether this reached LINE. Check LINE before sending it again";
