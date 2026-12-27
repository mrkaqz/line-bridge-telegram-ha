import type { Logger } from "./bridge.ts";
import { errorName } from "./bridge.ts";
import { splitText } from "./format.ts";
import type { Health } from "./health.ts";
import type { LinePort } from "./line/port.ts";
import type { ChatRow, Store } from "./store.ts";
import type { TelegramPort, TgIncoming } from "./telegram-port.ts";

export interface CommandContext {
  store: Store;
  line: LinePort;
  telegram: TelegramPort;
  health: Health;
  log: Logger;
  notify(topicId: number | null, text: string, replyTo?: number): void;
  track(work: Promise<void>): void;
  afterLogin(): Promise<void>;
  deleteLoginMessages(): void;
}

export interface Command {
  name: string;
  /** Whatever follows the command word, trimmed. */
  arg: string;
}

/** A leading slash word ("/on", "/on@botname"); paths like "/usr/bin" are not commands. */
export function parseCommand(text: string | undefined): Command | null {
  const match = /^\/([A-Za-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+|$)/.exec(text ?? "");
  return match ? { name: match[1]!.toLowerCase(), arg: text!.slice(match[0].length).trim() } : null;
}

const GENERAL = ["status", "login", "chats"];
const TOPIC = ["on", "off", "read"];
const HELP = "คำสั่งใน General: /status /login /chats /on <เลข> /off <เลข>\nคำสั่งในหัวข้อแชต: /on /off /read";
const NUMBER_USAGE = "ดูเลขแชตด้วย /chats แล้วพิมพ์ /on <เลข> หรือ /off <เลข>";

function chatLine(chat: ChatRow): string {
  let state = "ส่งต่อ";
  if (chat.override === "on") state = "เปิด";
  else if (chat.override === "off") state = "ปิด";
  else if (chat.muted) state = "ไม่ส่ง (ปิดเสียง)";
  else if (chat.official) state = "ไม่ส่ง (บัญชีทางการ)";
  return `${chat.num}. ${displayName(chat)} — ${state}`;
}

function displayName(chat: ChatRow): string {
  return chat.name || "(ยังไม่ทราบชื่อ)";
}

export class Commands {
  #context: CommandContext;
  #loggingIn = false;

  constructor(context: CommandContext) {
    this.#context = context;
  }

  handle({ name, arg }: Command, message: TgIncoming): void {
    const { store, notify } = this.#context;
    const { topicId, messageId } = message;
    const reply = (text: string) => notify(topicId, text, messageId);

    if (topicId === null) {
      if (name === "on" || name === "off") return reply(this.#setByNumber(name, arg));
      if (!GENERAL.includes(name)) return reply(HELP);
      if (name === "status") return reply(this.#status());
      if (name === "login") return this.#login(reply);
      const chats = store.allChats().map(chatLine);
      const list = chats.length ? [NUMBER_USAGE, ...chats].join("\n") : "ยังไม่มีแชต";
      for (const part of splitText(list)) notify(null, part);
      return;
    }

    if (!TOPIC.includes(name)) return reply(HELP);
    const chat = store.chatByTopic(topicId);
    if (!chat) return reply("หัวข้อนี้ไม่ได้ผูกกับแชต LINE");
    if (name === "on" || name === "off") {
      // A number here would be ambiguous: this topic's chat, or that one?
      if (arg) return reply("ในหัวข้อแชตใช้ /on หรือ /off โดยไม่ต้องใส่เลข (ระบุเลขได้ใน General)");
      store.setOverride(chat.mid, name);
      return reply(name === "on" ? "เปิดการส่งต่อแชตนี้แล้ว" : "ปิดการส่งต่อแชตนี้แล้ว");
    }
    const last = chat.lastIncomingId;
    if (!last) return reply("ยังไม่มีข้อความให้ทำเครื่องหมายว่าอ่าน");
    this.#context.track(
      this.#context.line.markRead(chat.mid, last).then(
        () => reply("ทำเครื่องหมายว่าอ่านแล้ว"),
        (error) => {
          this.#context.log("read_failed", { error: errorName(error) });
          reply("ทำเครื่องหมายว่าอ่านไม่สำเร็จ");
        },
      ),
    );
  }

  #setByNumber(override: "on" | "off", arg: string): string {
    const chat = /^\d+$/.test(arg) ? this.#context.store.chatByNumber(Number(arg)) : undefined;
    if (!chat) return NUMBER_USAGE;
    this.#context.store.setOverride(chat.mid, override);
    return `${displayName(chat)}: ${override === "on" ? "เปิด" : "ปิด"}การส่งต่อแล้ว`;
  }

  #status(): string {
    const names = {
      unknown: "ยังไม่ทราบ",
      connected: "เชื่อมต่อแล้ว",
      disconnected: "หลุดการเชื่อมต่อ",
      session_lost: "เซสชันหลุด (ใช้ /login)",
    };
    const c = this.#context.store.counts();
    return [
      `LINE: ${names[this.#context.health.status]}`,
      `รอส่งไป Telegram: ${c.pending}`,
      `รอส่งไป LINE: ${c.queued}`,
      `ส่งมา Telegram ไม่สำเร็จ: ${c.failed}`,
      `ไม่แน่ใจว่าถึง LINE: ${c.uncertain}`,
    ].join("\n");
  }

  #login(reply: (text: string) => void): void {
    if (this.#loggingIn) return reply("กำลังเข้าสู่ระบบอยู่แล้ว");
    this.#loggingIn = true;
    this.#context.track(this.#runLogin(reply).finally(() => (this.#loggingIn = false)));
  }

  async #runLogin(reply: (text: string) => void): Promise<void> {
    const { line, telegram, store, log } = this.#context;
    const posted: Promise<void>[] = [];
    const post = (send: () => Promise<number>) => {
      const done = send().then(
        (id) => store.addLoginMessage(id),
        (error) => log("login_post_failed", { error: errorName(error) }),
      );
      posted.push(done);
      return done;
    };
    let restarted: Promise<void> | undefined;
    try {
      await line.login({
        onQr: (png) => post(() => telegram.sendQr(png)),
        onPin: (pin) => post(() => telegram.sendText(null, `รหัส PIN: ${pin}`)),
      });
      // At once, so that an older failing start is already stale.
      restarted = this.#context.afterLogin();
    } catch (error) {
      log("login_failed", { error: errorName(error) });
    } finally {
      await Promise.allSettled(posted);
      this.#context.deleteLoginMessages();
    }
    if (!restarted) return reply("เข้าสู่ระบบ LINE ไม่สำเร็จ ลอง /login อีกครั้ง");
    reply("เข้าสู่ระบบ LINE สำเร็จ");
    await restarted;
  }
}
