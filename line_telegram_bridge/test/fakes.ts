import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { Bridge } from "../src/bridge.ts";
import type { Clock } from "../src/health.ts";
import type {
  Cursor, LineChat, LineContent, LineEvent, LineListedChat, LinePort, LineSendResult, LineStatus, RawLineOp,
} from "../src/line/port.ts";
import { Store } from "../src/store.ts";
import type { TelegramPort, TgIncoming, TgMedia } from "../src/telegram-port.ts";

export const CHAT_ID = -100500;
export const OWNER_ID = 42;
export const T0 = 1_000_000;

export async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

export class FakeClock implements Clock {
  time = T0;
  #next = 1;
  timers = new Map<number, { at: number; fn: () => void }>();
  now() {
    return this.time;
  }
  setTimeout(fn: () => void, ms: number) {
    this.timers.set(this.#next, { at: this.time + ms, fn });
    return this.#next++;
  }
  clearTimeout(handle: unknown) {
    this.timers.delete(handle as number);
  }
  async advance(ms: number) {
    const end = this.time + ms;
    for (;;) {
      await flush();
      const due = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.time = due[1].at;
      due[1].fn();
    }
    this.time = end;
    await flush();
  }
}

export class Gate<T = void> {
  resolve!: (value: T) => void;
  reject!: (error: unknown) => void;
  promise = new Promise<T>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });
}

type Hook = (...args: any[]) => unknown;

/** Each method can be overridden or made to fail through `fail` / `hooks`. */
class Scripted {
  fail: Record<string, unknown[]> = {};
  hooks: Record<string, Hook | undefined> = {};
  calls: { name: string; args: any[] }[] = [];
  async call<T>(name: string, args: any[], fallback: () => T): Promise<T> {
    this.calls.push({ name, args });
    const error = this.fail[name]?.shift();
    if (error) throw error;
    const hook = this.hooks[name];
    return (hook ? await hook(...args) : fallback()) as T;
  }
  of(name: string) {
    return this.calls.filter((c) => c.name === name).map((c) => c.args);
  }
}

export class FakeLine extends Scripted implements LinePort {
  opHandler: (op: RawLineOp) => void = () => {};
  statusHandler: (status: LineStatus) => void = () => {};
  chats = new Map<string, LineChat>();
  /** What listChats returns. */
  list: LineListedChat[] = [];
  nextId = 1;
  revision = 100;
  startedWith: (Cursor | null)[] = [];

  onOp(handler: (op: RawLineOp) => void) {
    this.opHandler = handler;
  }
  onStatus(handler: (status: LineStatus) => void) {
    this.statusHandler = handler;
  }
  decode(payload: Uint8Array) {
    const event = JSON.parse(Buffer.from(payload).toString()) as LineEvent;
    return this.call("decode", [event], () => event);
  }
  download(event: LineEvent) {
    return this.call("download", [event], () => ({ bytes: new Uint8Array([1, 2]), filename: "f.jpg", mime: "image/jpeg" }));
  }
  getChat(mid: string) {
    return this.call<LineChat>("getChat", [mid], () =>
      this.chats.get(mid) ?? { kind: "user", name: `chat ${mid}`, muted: false, official: false });
  }
  listChats() {
    return this.call<LineListedChat[]>("listChats", [], () => this.list);
  }
  sendText(chatMid: string, text: string, opts?: { replyTo?: string }) {
    return this.call<LineSendResult>("sendText", [chatMid, text, opts], () => ({ messageId: `sent${this.nextId++}` }));
  }
  sendMedia(chatMid: string, media: unknown, opts?: { replyTo?: string }) {
    return this.call<LineSendResult>("sendMedia", [chatMid, media, opts], () => ({ messageId: `sent${this.nextId++}` }));
  }
  markRead(chatMid: string, messageId: string) {
    return this.call("markRead", [chatMid, messageId], () => {});
  }
  start(cursor: Cursor | null) {
    this.startedWith.push(cursor);
    return this.call("start", [cursor], () => {});
  }
  stop() {
    return this.call("stop", [], () => {});
  }
  login(callbacks: Parameters<LinePort["login"]>[0]) {
    return this.call("login", [callbacks], () => {});
  }

  logout() {
    return this.call("logout", [], () => {});
  }

  /** Emits one op the way the real adapter would. */
  emit(chatMid: string, content: LineContent | string, extra: Partial<RawLineOp> & { replyTo?: string; sender?: string } = {}) {
    const { replyTo, sender = "Somchai", ...op } = extra;
    const messageId = op.messageId ?? `m${this.nextId++}`;
    const event: LineEvent = {
      messageId,
      chatMid,
      sender: { mid: `u-${sender}`, name: sender },
      content: typeof content === "string" ? { type: "text", text: content } : content,
      replyToMessageId: replyTo,
    };
    const revision = String(++this.revision);
    this.opHandler({
      key: messageId,
      kind: "message",
      chatMid,
      messageId,
      isOwn: false,
      createdTime: T0 + 1,
      cursor: { revision, globalRev: "1", individualRev: "1" },
      payload: Buffer.from(JSON.stringify(event)),
      ...op,
    });
    return messageId;
  }
  unsend(chatMid: string, messageId: string) {
    this.emit(chatMid, "", { kind: "unsend", messageId, key: `unsend:${messageId}` });
  }
}

export interface Sent {
  id: number;
  topicId: number | null;
  text?: string;
  media?: TgMedia;
  replyTo?: number;
}

export class FakeTelegram extends Scripted implements TelegramPort {
  handler: (message: TgIncoming) => void = () => {};
  sent: Sent[] = [];
  topics: { id: number; name: string }[] = [];
  deleted: number[] = [];
  members = 2;
  #id = 1000;
  #update = 1;

  onIncoming(handler: (message: TgIncoming) => void) {
    this.handler = handler;
  }
  createTopic(name: string) {
    return this.call("createTopic", [name], () => {
      const id = this.#id++;
      this.topics.push({ id, name });
      return id;
    });
  }
  #record(entry: Omit<Sent, "id">) {
    const id = this.#id++;
    this.sent.push({ id, ...entry });
    return id;
  }
  sendText(topicId: number | null, text: string, opts?: { replyTo?: number }) {
    return this.call("sendText", [topicId, text, opts], () => this.#record({ topicId, text, replyTo: opts?.replyTo }));
  }
  sendMedia(topicId: number | null, media: TgMedia, caption: string, opts?: { replyTo?: number }) {
    return this.call("sendMedia", [topicId, media, caption, opts], () =>
      this.#record({ topicId, media, text: caption, replyTo: opts?.replyTo }));
  }
  sendQr(png: Uint8Array) {
    return this.call("sendQr", [png], () => this.#record({ topicId: null, text: "QR" }));
  }
  deleteMessage(messageId: number) {
    return this.call("deleteMessage", [messageId], () => void this.deleted.push(messageId));
  }
  downloadFile(fileId: string) {
    return this.call("downloadFile", [fileId], () => new Uint8Array([9]));
  }
  memberCount() {
    return this.call("memberCount", [], () => this.members);
  }

  texts(topicId?: number | null) {
    return this.sent.filter((s) => topicId === undefined || s.topicId === topicId).map((s) => s.text!);
  }
  /** A message from the owner. */
  say(topicId: number | null, fields: Partial<TgIncoming> | string) {
    const n = this.#update++;
    const message: TgIncoming = {
      updateId: n, messageId: 5000 + n, chatId: CHAT_ID, fromId: OWNER_ID, topicId,
      ...(typeof fields === "string" ? { text: fields } : fields),
    };
    this.handler(message);
    return message;
  }
}

export function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "bridge-"));
  const path = join(dir, "db.sqlite");
  const clock = new FakeClock();
  const line = new FakeLine();
  const tg = new FakeTelegram();
  const logs: string[] = [];
  const running: Bridge[] = [];
  const open: Store[] = [];

  const world = {
    path, clock, line, tg, logs,
    /** A bare store on the same file, closed before the directory is removed. */
    openStore() {
      const store = new Store(path, clock.now());
      open.push(store);
      return store;
    },
    store: undefined as unknown as Store,
    bridge: undefined as unknown as Bridge,
    async start() {
      world.store = world.openStore();
      world.bridge = new Bridge({
        store: world.store, line, telegram: tg, chatId: CHAT_ID, ownerId: OWNER_ID, clock,
        log: (event, data) => logs.push(`${event} ${JSON.stringify(data ?? {})}`),
      });
      running.push(world.bridge);
      await world.bridge.start();
      await flush();
    },
    async stop() {
      const done = world.bridge.stop();
      await clock.advance(10_000);
      await done;
    },
    /** A started bridge with one chat that already has a topic. */
    async startWithTopic(mid = "u1") {
      await world.start();
      line.emit(mid, "hello");
      await flush();
      return tg.topics.at(-1)!.id;
    },
  };
  t.after(async () => {
    for (const bridge of running) {
      const done = bridge.stop();
      await clock.advance(10_000);
      await done;
    }
    for (const store of open) {
      try {
        store.close();
      } catch {
        // already closed by its bridge
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return world;
}
