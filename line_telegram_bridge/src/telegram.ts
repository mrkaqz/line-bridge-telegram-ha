/**
 * TelegramPort on grammY. Errors from grammY carry the token (in URLs) and message content (in
 * payloads), so none of them leaves this file: each is replaced by a new one with a fixed message.
 */
import { createHash } from "node:crypto";
import { Api, GrammyError, InputFile } from "grammy";
import type { Message, Update } from "grammy/types";
import type { Logger } from "./bridge.ts";
import { parseCommand } from "./commands.ts";
import { TG_DOWNLOAD_MAX } from "./format.ts";
import { systemClock } from "./health.ts";
import type { Clock } from "./health.ts";
import { TelegramPermanentError, TelegramTopicGoneError } from "./telegram-port.ts";
import type { TelegramPort, TgIncoming, TgMedia } from "./telegram-port.ts";

export interface Limits {
  /** Between two messages into the group. */
  gapMs: number;
  windowMs: number;
  perWindow: number;
  /** Part of perWindow that only urgent sends may use, so a QR never waits out a backlog. */
  reserved: number;
  /** How long a call may wait in the queue before it is given up, unsent. */
  waitMs: number;
  urgentWaitMs: number;
  requestMs: number;
  mediaMs: number;
  pollSeconds: number;
  retryMs: number;
  retryMaxMs: number;
  /** How long stop() lets running requests finish. Longer than the bridge's own stop timeout. */
  graceMs: number;
}

const LIMITS: Limits = {
  gapMs: 1000, windowMs: 60_000, perWindow: 20, reserved: 3, waitMs: 180_000, urgentWaitMs: 60_000,
  requestMs: 30_000, mediaMs: 300_000, pollSeconds: 30, retryMs: 1000, retryMaxMs: 30_000, graceMs: 12_000,
};

export interface ApiOptions {
  token: string;
  apiRoot?: string;
  fetch?: typeof fetch;
  log?: Logger;
  clock?: Clock;
  limits?: Partial<Limits>;
}

const PHOTO_MAX = 10 * 1024 * 1024;
/** Attempts before a 400 nobody has seen is blamed on the message. About eight minutes of retries. */
const UNKNOWN_ATTEMPTS = 10;

const TOPIC_GONE = /message thread not found|topic_deleted|topic_id_invalid|topic (was )?(deleted|not found)/i;
const TOPIC_CLOSED = /topic_closed/i;
const NO_TOPICS = /not enough rights|chat_admin_required|not a forum|forum.*(disabled|not enabled)|need administrator/i;
const BAD_MESSAGE = /too long|too_long|too big|must be non-empty|is empty|encoded in utf-8|parse entities|photo_|image_process|file_parts|wrong file/i;
/** 400s that are about the group or the bot, not about what is being sent. */
const BAD_GROUP = /chat not found|rights|chat_write_forbidden|chat_admin_required|need administrator|upgraded|deactivated|peer_id_invalid|chat_restricted/i;
const BAD_PHOTO = /photo_|image_process|dimensions|too big for a photo/i;

/** Service messages are not something the owner said. New kinds only cost a "not supported" notice. */
const SERVICE_KEYS = /^(forum_topic_|general_forum_topic_|video_chat_|giveaway_(created|completed)$|checklist_tasks_|suggested_post_|(pinned_message|new_chat_members|new_chat_participant|left_chat_member|left_chat_participant|new_chat_title|new_chat_photo|delete_chat_photo|group_chat_created|supergroup_chat_created|channel_chat_created|message_auto_delete_timer_changed|migrate_to_chat_id|migrate_from_chat_id|boost_added|chat_background_set|successful_payment|refunded_payment|users_shared|chat_shared|connected_website|write_access_allowed|proximity_alert_triggered|web_app_data|gift|unique_gift|paid_message_price_changed|direct_message_price_changed|chat_owner_left|chat_owner_changed)$)/;

const EXTENSIONS: Record<string, string> = {
  "application/pdf": "pdf", "application/zip": "zip", "text/plain": "txt", "image/jpeg": "jpg",
  "image/png": "png", "video/mp4": "mp4", "audio/mpeg": "mp3", "audio/ogg": "ogg",
};

/** For use inside a quoted header value: grammY escapes nothing. */
const safeName = (name: string): string => name.replace(/[\x00-\x1f\x7f;"\\/]/g, "_");

const tooBig = () => new TelegramPermanentError("Telegram file is over 20 MB");

const plain = (what: string, code?: number) => new Error(`Telegram ${what} failed${code ? ` (${code})` : ""}`);

function createApi({ token, apiRoot, fetch }: ApiOptions): Api {
  return new Api(token, {
    ...(apiRoot && { apiRoot }),
    ...(fetch && { fetch: fetch as never }),
    timeoutSeconds: 600, // every call gets its own, shorter, abort signal
  });
}

/** grammY's typings name a polyfill's AbortSignal; the platform one works. */
type Signal = Parameters<Api["getMe"]>[0];

/**
 * Own getUpdates loop: grammY's bot.start() confirms an update even when its handler threw.
 * The offset moves only past updates that `handle` returned from.
 */
class Poller {
  #api: Api;
  #limits: Limits;
  #clock: Clock;
  #log: Logger;
  #abort = new AbortController();
  #loop: Promise<void> = Promise.resolve();

  constructor(api: Api, options: ApiOptions) {
    this.#api = api;
    this.#limits = { ...LIMITS, ...options.limits };
    this.#clock = options.clock ?? systemClock;
    this.#log = options.log ?? (() => {});
  }

  start(handle: (update: Update) => void): void {
    this.#loop = this.#run(handle);
  }

  stop(): Promise<void> {
    this.#abort.abort();
    return this.#loop;
  }

  async #run(handle: (update: Update) => void): Promise<void> {
    const stop = this.#abort.signal;
    const { pollSeconds, retryMs, retryMaxMs } = this.#limits;
    let offset: number | undefined;
    let failures = 0;
    while (!stop.aborted) {
      let pause = 0;
      const request = new AbortController();
      const cancel = () => request.abort();
      stop.addEventListener("abort", cancel);
      const timer = this.#clock.setTimeout(cancel, (pollSeconds + 15) * 1000);
      try {
        const updates = await this.#api.getUpdates(
          { offset, timeout: pollSeconds, allowed_updates: ["message"] }, request.signal as Signal);
        for (const update of updates) {
          if (stop.aborted) break;
          try {
            handle(update);
          } catch (error) {
            this.#log("tg_update_failed", { error: error instanceof Error ? error.constructor.name : typeof error });
            pause = -1;
            break;
          }
          offset = update.update_id + 1;
        }
        if (!pause) failures = 0;
      } catch (error) {
        if (stop.aborted) break;
        const code = error instanceof GrammyError ? error.error_code : undefined;
        this.#log(code === 409 ? "tg_poll_conflict" : "tg_poll_failed", { error: String(code ?? "network") });
        pause = error instanceof GrammyError && error.parameters.retry_after !== undefined
          ? error.parameters.retry_after * 1000
          : -1;
      } finally {
        this.#clock.clearTimeout(timer);
        stop.removeEventListener("abort", cancel);
      }
      if (pause < 0) pause = Math.min(retryMs * 2 ** failures++, retryMaxMs);
      if (pause) await this.#sleep(pause);
    }
  }

  #sleep(ms: number): Promise<void> {
    const stop = this.#abort.signal;
    if (stop.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        this.#clock.clearTimeout(timer);
        stop.removeEventListener("abort", done);
        resolve();
      };
      const timer = this.#clock.setTimeout(done, ms);
      stop.addEventListener("abort", done);
    });
  }
}

interface Job {
  run(signal: Signal): Promise<unknown>;
  translate(error: unknown): Error;
  /** Counts against the group's message rate. */
  paced: boolean;
  timeoutMs: number;
  /** Given up, unsent, if still queued at this time. */
  deadline: number;
  waiting?: unknown;
  resolve(value: any): void;
  reject(error: Error): void;
}

interface Lane {
  jobs: Job[];
  /** One at a time, in order. The free lane has no order to keep. */
  serial: boolean;
  busy: boolean;
}

/**
 * Outgoing calls. A job is either queued, and then can be dropped knowing Telegram never saw it,
 * or running, and then only its own request timeout applies. 429 means refused: the job goes back.
 */
class Queue {
  #limits: Limits;
  #clock: Clock;
  #log: Logger;
  #free: Lane = { jobs: [], serial: false, busy: false };
  #urgent: Lane = { jobs: [], serial: true, busy: false };
  #normal: Lane = { jobs: [], serial: true, busy: false };
  #sentAt: number[] = [];
  #pausedUntil = 0;
  #timer: unknown;
  #running = new Map<Promise<void>, AbortController>();
  #closed = false;

  constructor(options: ApiOptions) {
    this.#limits = { ...LIMITS, ...options.limits };
    this.#clock = options.clock ?? systemClock;
    this.#log = options.log ?? (() => {});
  }

  add<T>(
    kind: "free" | "urgent" | "normal",
    job: { paced: boolean; timeoutMs?: number; translate(error: unknown): Error; run(signal: Signal): Promise<T> },
  ): Promise<T> {
    if (this.#closed) return Promise.reject(plain("call after stop"));
    const lane = kind === "free" ? this.#free : kind === "urgent" ? this.#urgent : this.#normal;
    const waitMs = kind === "normal" ? this.#limits.waitMs : this.#limits.urgentWaitMs;
    return new Promise<T>((resolve, reject) => {
      const queued: Job = {
        timeoutMs: this.#limits.requestMs, ...job, deadline: this.#clock.now() + waitMs, resolve, reject,
      };
      lane.jobs.push(queued);
      this.#expire(lane, queued);
      this.#pump();
    });
  }

  #expire(lane: Lane, job: Job): void {
    job.waiting = this.#clock.setTimeout(() => {
      lane.jobs.splice(lane.jobs.indexOf(job), 1);
      job.reject(plain("queue wait"));
      this.#pump();
    }, Math.max(0, job.deadline - this.#clock.now()));
  }

  /** Milliseconds until this job may start. */
  #delay(lane: Lane, job: Job): number {
    const now = this.#clock.now();
    let at = this.#pausedUntil;
    if (job.paced) {
      const { gapMs, windowMs, perWindow, reserved } = this.#limits;
      const limit = lane === this.#normal ? perWindow - reserved : perWindow;
      const last = this.#sentAt.at(-1);
      if (last !== undefined) at = Math.max(at, last + gapMs);
      const oldest = this.#sentAt.at(-limit);
      if (oldest !== undefined) at = Math.max(at, oldest + windowMs);
    }
    return Math.max(0, at - now);
  }

  #pump(): void {
    this.#clock.clearTimeout(this.#timer);
    if (this.#closed) return;
    let next = Infinity;
    for (const lane of [this.#free, this.#urgent, this.#normal]) {
      while (lane.jobs[0] && !lane.busy) {
        const delay = this.#delay(lane, lane.jobs[0]);
        if (delay > 0) {
          next = Math.min(next, delay);
          break;
        }
        this.#start(lane, lane.jobs.shift()!);
      }
    }
    if (next !== Infinity) this.#timer = this.#clock.setTimeout(() => this.#pump(), next);
  }

  #start(lane: Lane, job: Job): void {
    this.#clock.clearTimeout(job.waiting);
    if (job.paced) {
      this.#sentAt.push(this.#clock.now());
      if (this.#sentAt.length > this.#limits.perWindow) this.#sentAt.shift();
    }
    lane.busy = lane.serial;
    const abort = new AbortController();
    const timeout = this.#clock.setTimeout(() => abort.abort(), job.timeoutMs);
    const done = job.run(abort.signal as Signal)
      .then(job.resolve, (error: unknown) => {
        const retryAfter = error instanceof GrammyError ? error.parameters.retry_after : undefined;
        if (retryAfter === undefined) return job.reject(job.translate(error));
        this.#log("tg_rate_limited", { count: retryAfter });
        this.#pausedUntil = Math.max(this.#pausedUntil, this.#clock.now() + retryAfter * 1000);
        if (this.#closed || this.#clock.now() >= job.deadline) return job.reject(plain("rate limit", 429));
        lane.jobs.unshift(job);
        this.#expire(lane, job);
      })
      .finally(() => {
        this.#clock.clearTimeout(timeout);
        this.#running.delete(done);
        lane.busy = false;
        this.#pump();
      });
    this.#running.set(done, abort);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#clock.clearTimeout(this.#timer);
    for (const lane of [this.#free, this.#urgent, this.#normal]) {
      for (const job of lane.jobs.splice(0)) {
        this.#clock.clearTimeout(job.waiting);
        job.reject(plain("call at stop"));
      }
    }
    const grace = this.#clock.setTimeout(() => {
      for (const abort of this.#running.values()) abort.abort();
    }, this.#limits.graceMs);
    await Promise.allSettled(this.#running.keys());
    this.#clock.clearTimeout(grace);
  }
}

function fileOf(m: Message): TgIncoming["file"] {
  const make = (
    f: { file_id: string; file_unique_id: string; file_size?: number; file_name?: string; mime_type?: string },
    type: "image" | "video" | "audio" | "file", stem: string, ext: string, mime: string,
  ) => ({
    id: f.file_id, type, size: f.file_size ?? 0, mime: f.mime_type || mime,
    name: safeName(f.file_name || `${stem}_${f.file_unique_id}.${EXTENSIONS[f.mime_type ?? ""] ?? ext}`),
  });
  if (m.photo?.length) {
    const largest = m.photo.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
    return make(largest, "image", "photo", "jpg", "image/jpeg");
  }
  if (m.animation) return make(m.animation, "video", "animation", "mp4", "video/mp4"); // also has `document`
  if (m.video) return make(m.video, "video", "video", "mp4", "video/mp4");
  if (m.video_note) return make(m.video_note, "video", "video_note", "mp4", "video/mp4");
  if (m.voice) return make(m.voice, "audio", "voice", "ogg", "audio/ogg");
  if (m.audio) return make(m.audio, "audio", "audio", "mp3", "audio/mpeg");
  if (m.document) return make(m.document, "file", "file", "bin", "application/octet-stream");
  return undefined;
}

/** null = not something a person said. */
function toIncoming({ update_id, message: m }: Update): TgIncoming | null {
  if (!m?.from || m.from.is_bot || Object.keys(m).some((key) => SERVICE_KEYS.test(key))) return null;
  const topicId = m.is_topic_message ? (m.message_thread_id ?? null) : null;
  // Inside a topic every plain message "replies" to the message that created the topic.
  const reply = m.reply_to_message;
  const isReply = reply && !reply.forum_topic_created && !(topicId !== null && reply.message_id === topicId);
  return {
    updateId: update_id, messageId: m.message_id, chatId: m.chat.id, fromId: m.from.id, topicId,
    replyToMessageId: isReply ? reply.message_id : undefined,
    text: m.text,
    caption: m.caption,
    file: fileOf(m),
    stickerEmoji: m.sticker ? m.sticker.emoji || "🙂" : undefined,
  };
}

export class Telegram implements TelegramPort {
  #options: ApiOptions & { chatId: number };
  #limits: Limits;
  #log: Logger;
  #clock: Clock;
  #api: Api;
  #poller: Poller;
  #queue: Queue;
  #handler: ((message: TgIncoming) => void) | undefined;
  #downloads = new Map<Promise<Uint8Array>, AbortController>();
  #unknown = new Map<string, number>();

  constructor(options: ApiOptions & { chatId: number }) {
    this.#options = options;
    this.#limits = { ...LIMITS, ...options.limits };
    this.#log = options.log ?? (() => {});
    this.#clock = options.clock ?? systemClock;
    this.#api = createApi(options);
    this.#poller = new Poller(this.#api, options);
    this.#queue = new Queue(options);
  }

  onIncoming(handler: (message: TgIncoming) => void): void {
    this.#handler = handler;
  }

  /** Call after onIncoming: an update nobody takes would be confirmed and lost. */
  start(): void {
    const handler = this.#handler;
    if (!handler) throw new Error("no handler for incoming messages");
    this.#poller.start((update) => {
      let message: TgIncoming | null;
      try {
        message = toIncoming(update);
      } catch {
        // It would fail the same way every time, so it must not be redelivered.
        return this.#log("tg_update_unreadable");
      }
      if (message) handler(message);
    });
  }

  async stop(): Promise<void> {
    const polling = this.#poller.stop();
    const grace = this.#clock.setTimeout(() => {
      for (const abort of this.#downloads.values()) abort.abort();
    }, this.#limits.graceMs);
    await Promise.all([polling, this.#queue.close()]);
    await Promise.allSettled(this.#downloads.keys());
    this.#clock.clearTimeout(grace);
  }

  async createTopic(name: string): Promise<number> {
    const topic = await this.#queue.add("normal", {
      paced: true,
      run: (signal) => this.#api.createForumTopic(this.#options.chatId, name, {}, signal),
      translate: (error) => {
        if (!(error instanceof GrammyError)) return plain("createTopic");
        const setup = (error.error_code === 400 || error.error_code === 403) && NO_TOPICS.test(error.description);
        return setup ? new TelegramPermanentError("Telegram group is not set up for topics") : plain("createTopic", error.error_code);
      },
    });
    return topic.message_thread_id;
  }

  sendText(topicId: number | null, text: string, opts?: { replyTo?: number }): Promise<number> {
    return this.#send(topicId, text, this.#limits.requestMs, (signal) =>
      this.#api.sendMessage(this.#options.chatId, text,
        { ...this.#target(topicId, opts), link_preview_options: { is_disabled: true } }, signal));
  }

  sendMedia(topicId: number | null, media: TgMedia, caption: string, opts?: { replyTo?: number }): Promise<number> {
    const other = { ...this.#target(topicId, opts), ...(caption && { caption }) };
    const { chatId } = this.#options;
    const file = () => new InputFile(media.bytes, `"${safeName(media.filename)}"`); // quoted, or a space ends the name; readable only once
    const document = (signal: Signal) => this.#api.sendDocument(chatId, file(), other, signal);
    const content = `${media.filename}:${createHash("sha1").update(media.bytes).digest("hex")}`;
    return this.#send(topicId, content, this.#limits.mediaMs, async (signal) => {
      if (media.type === "video") return this.#api.sendVideo(chatId, file(), other, signal);
      if (media.type === "audio") return this.#api.sendAudio(chatId, file(), other, signal);
      if (media.type === "file" || media.bytes.length > PHOTO_MAX) return document(signal);
      try {
        return await this.#api.sendPhoto(chatId, file(), other, signal);
      } catch (error) {
        // Only after an explicit refusal: after anything else the photo may be there already.
        if (error instanceof GrammyError && error.error_code === 400 && BAD_PHOTO.test(error.description)) {
          return document(signal);
        }
        throw error;
      }
    });
  }

  sendQr(png: Uint8Array): Promise<number> {
    return this.#send(null, "qr", this.#limits.requestMs, (signal) =>
      this.#api.sendPhoto(this.#options.chatId, new InputFile(png, "qr.png"), {}, signal));
  }

  async deleteMessage(messageId: number): Promise<void> {
    await this.#queue.add("urgent", {
      paced: false,
      run: async (signal) => {
        try {
          await this.#api.deleteMessage(this.#options.chatId, messageId, signal);
        } catch (error) {
          if (!(error instanceof GrammyError && /message to delete not found/i.test(error.description))) throw error;
        }
      },
      translate: (error) => {
        if (!(error instanceof GrammyError)) return plain("deleteMessage");
        return /can't be deleted/i.test(error.description)
          ? new TelegramPermanentError("Telegram message cannot be deleted")
          : plain("deleteMessage", error.error_code);
      },
    });
  }

  async memberCount(): Promise<number> {
    return this.#queue.add("free", {
      paced: false,
      run: (signal) => this.#api.getChatMemberCount(this.#options.chatId, signal),
      translate: (error) => plain("memberCount", error instanceof GrammyError ? error.error_code : undefined),
    });
  }

  async downloadFile(fileId: string): Promise<Uint8Array> {
    const info = await this.#queue.add("free", {
      paced: false,
      run: (signal) => this.#api.getFile(fileId, signal),
      translate: (error) =>
        error instanceof GrammyError && /too big/i.test(error.description)
          ? tooBig()
          : plain("getFile", error instanceof GrammyError ? error.error_code : undefined),
    });
    if ((info.file_size ?? 0) > TG_DOWNLOAD_MAX) throw tooBig();

    const abort = new AbortController();
    const download = this.#fetchFile(info.file_path!, abort.signal);
    this.#downloads.set(download, abort);
    const timer = this.#clock.setTimeout(() => abort.abort(), this.#limits.mediaMs);
    try {
      return await download;
    } catch (error) {
      // fetch errors name the URL, which holds the token.
      throw error instanceof TelegramPermanentError ? error : plain("download");
    } finally {
      this.#clock.clearTimeout(timer);
      this.#downloads.delete(download);
    }
  }

  async #fetchFile(path: string, signal: AbortSignal): Promise<Uint8Array> {
    const { apiRoot = "https://api.telegram.org", token, fetch: get = fetch } = this.#options;
    const response = await get(`${apiRoot}/file/bot${token}/${path}`, { signal });
    if (!response.ok || !response.body) throw plain("download", response.status);
    const chunks: Uint8Array[] = [];
    let size = 0;
    // Leaving the loop early cancels the stream.
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > TG_DOWNLOAD_MAX) throw tooBig();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  #target(topicId: number | null, opts?: { replyTo?: number }) {
    return {
      ...(topicId !== null && { message_thread_id: topicId }),
      ...(opts?.replyTo !== undefined && {
        reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true },
      }),
    };
  }

  /** A message into the group. General carries only the bot's own notices, which go first. */
  async #send(
    topicId: number | null, content: string, timeoutMs: number, send: (signal: Signal) => Promise<Message>,
  ): Promise<number> {
    const message = await this.#queue.add(topicId === null ? "urgent" : "normal", {
      paced: true,
      timeoutMs,
      run: async (signal) => {
        try {
          return await send(signal);
        } catch (error) {
          if (!(error instanceof GrammyError && TOPIC_CLOSED.test(error.description))) throw error;
          const { chatId } = this.#options;
          if (topicId === null) await this.#api.reopenGeneralForumTopic(chatId, signal);
          else await this.#api.reopenForumTopic(chatId, topicId, signal);
          return send(signal);
        }
      },
      translate: (error) => this.#sendError(error, `${topicId}:${content}`),
    });
    return message.message_id;
  }

  #sendError(error: unknown, attempt: string): Error {
    if (!(error instanceof GrammyError)) return plain("send");
    const { error_code: code, description } = error;
    if (code === 400 && TOPIC_GONE.test(description)) return new TelegramTopicGoneError("Telegram topic is gone");
    const rejected = new TelegramPermanentError(`Telegram rejected the message (${code})`);
    if (code === 413) return rejected;
    if (code !== 400 || BAD_GROUP.test(description) || TOPIC_CLOSED.test(description)) return plain("send", code);
    if (BAD_MESSAGE.test(description)) return rejected;
    // Unknown: keep retrying, but not for ever, or one odd message would block its chat.
    const key = createHash("sha1").update(attempt).digest("hex");
    const count = (this.#unknown.get(key) ?? 0) + 1;
    this.#log("tg_unknown_400", { count });
    this.#unknown.set(key, count);
    if (this.#unknown.size > 1000) this.#unknown.delete(this.#unknown.keys().next().value!);
    if (count < UNKNOWN_ATTEMPTS) return plain("send", code);
    this.#unknown.delete(key);
    return rejected;
  }
}

/** Before the ids are known: answers /id so that the owner can fill them in. */
export class SetupBot {
  #api: Api;
  #poller: Poller;
  #log: Logger;
  #limits: Limits;

  constructor(options: ApiOptions) {
    this.#api = createApi(options);
    this.#poller = new Poller(this.#api, options);
    this.#log = options.log ?? (() => {});
    this.#limits = { ...LIMITS, ...options.limits };
  }

  start(): void {
    this.#poller.start(({ message: m }) => {
      if (!m?.from || m.from.is_bot || parseCommand(m.text)?.name !== "id") return;
      const text = `owner_id: ${m.from.id}\nchat_id: ${m.chat.id}\n` +
        "Enter these two values on the app's Configuration tab, then restart the app";
      void this.#api.sendMessage(m.chat.id, text,
        m.is_topic_message ? { message_thread_id: m.message_thread_id } : {},
        AbortSignal.timeout(this.#limits.requestMs) as Signal,
      ).catch((error) => this.#log("tg_setup_reply_failed", { error: String(error?.error_code ?? "network") }));
    });
  }

  stop(): Promise<void> {
    return this.#poller.stop();
  }
}
