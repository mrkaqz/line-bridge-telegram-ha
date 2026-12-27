import { chmodSync, closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { ChatKind, Cursor, LineChat, RawLineOp } from "./line/port.ts";

export interface InboxRow {
  seq: number;
  kind: "message" | "unsend";
  chatMid: string;
  messageId: string;
  isOwn: number;
  payload: Uint8Array;
  /** Chunks of a long text already accepted by Telegram. */
  progress: number;
}

export interface ChatRow {
  /** Shown by /chats and typed back by the owner, so it never changes. */
  num: number;
  mid: string;
  kind: ChatKind;
  name: string;
  muted: number;
  official: number;
  fetchedAt: number | null;
  topicId: number | null;
  override: "on" | "off" | null;
  lastIncomingId: string | null;
}

export interface OutboxPart {
  kind: "text" | "media";
  text?: string;
  fileId?: string;
  fileName?: string;
  mime?: string;
  mediaType?: "image" | "file";
  size?: number;
  replyTgId?: number;
}

export interface OutboxRow {
  seq: number;
  chatMid: string;
  topicId: number;
  tgMessageId: number;
  kind: "text" | "media";
  text: string | null;
  fileId: string | null;
  fileName: string | null;
  mime: string | null;
  mediaType: "image" | "file" | null;
  size: number | null;
  replyTgId: number | null;
}

export interface Notice {
  seq: number;
  topicId: number | null;
  replyTo: number | null;
  text: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
  chat_mid TEXT NOT NULL, message_id TEXT NOT NULL, is_own INTEGER NOT NULL,
  created_time INTEGER NOT NULL, payload BLOB NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending', progress INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS inbox_pending ON inbox (chat_mid, seq) WHERE state = 'pending';
CREATE TABLE IF NOT EXISTS chats (
  num INTEGER PRIMARY KEY, mid TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'user', name TEXT NOT NULL DEFAULT '',
  muted INTEGER NOT NULL DEFAULT 0, official INTEGER NOT NULL DEFAULT 0, fetched_at INTEGER,
  topic_id INTEGER, override TEXT, last_incoming_id TEXT);
CREATE TABLE IF NOT EXISTS message_map (
  chat_mid TEXT NOT NULL, line_id TEXT NOT NULL, tg_id INTEGER NOT NULL,
  UNIQUE (chat_mid, line_id, tg_id));
CREATE INDEX IF NOT EXISTS map_tg ON message_map (chat_mid, tg_id);
CREATE TABLE IF NOT EXISTS outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, update_id INTEGER NOT NULL, part INTEGER NOT NULL,
  chat_mid TEXT NOT NULL, topic_id INTEGER NOT NULL, tg_message_id INTEGER NOT NULL,
  kind TEXT NOT NULL, text TEXT, file_id TEXT, file_name TEXT, mime TEXT, media_type TEXT,
  size INTEGER, reply_tg_id INTEGER, state TEXT NOT NULL DEFAULT 'queued', line_id TEXT,
  UNIQUE (update_id, part));
CREATE INDEX IF NOT EXISTS outbox_open ON outbox (chat_mid, seq) WHERE state IN ('queued','sending');
CREATE INDEX IF NOT EXISTS outbox_line ON outbox (line_id);
CREATE TABLE IF NOT EXISTS notices (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, topic_id INTEGER, reply_to INTEGER, text TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS login_messages (tg_id INTEGER PRIMARY KEY, ready INTEGER NOT NULL DEFAULT 0);
`;

const CHAT_COLUMNS = `num, mid, kind, name, muted, official, fetched_at AS fetchedAt, topic_id AS topicId,
  override, last_incoming_id AS lastIncomingId`;

export class Store {
  #db: DatabaseSync;
  readonly installedAt: number;

  constructor(path: string, now: number) {
    if (path !== ":memory:") {
      // Create with the right mode before SQLite does; its WAL files copy it. No-op on Windows.
      closeSync(openSync(path, "a", 0o600));
      chmodSync(path, 0o600);
    }
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    this.#db.exec(SCHEMA);
    this.#db.prepare("INSERT OR IGNORE INTO meta VALUES ('installedAt', ?)").run(String(now));
    this.installedAt = Number(this.#meta("installedAt"));
  }

  durability(): { journal: string; synchronous: number } {
    return {
      journal: this.#get<{ journal_mode: string }>("PRAGMA journal_mode")!.journal_mode,
      synchronous: this.#get<{ synchronous: number }>("PRAGMA synchronous")!.synchronous,
    };
  }

  close(): void {
    this.#db.close();
  }

  transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #all<T>(sql: string, ...args: (string | number | null | Uint8Array)[]): T[] {
    return this.#db.prepare(sql).all(...args) as unknown as T[];
  }

  #get<T>(sql: string, ...args: (string | number | null)[]): T | undefined {
    return this.#db.prepare(sql).get(...args) as unknown as T | undefined;
  }

  #run(sql: string, ...args: (string | number | null | Uint8Array)[]): number {
    return Number(this.#db.prepare(sql).run(...args).changes);
  }

  #meta(key: string): string | undefined {
    return this.#get<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)?.value;
  }

  // ---- LINE inbox ----

  cursor(): Cursor | null {
    const value = this.#meta("cursor");
    return value === undefined ? null : (JSON.parse(value) as Cursor);
  }

  /** Stores the op and advances the cursor atomically. Returns true if there is new work. */
  acceptOp(op: RawLineOp): boolean {
    return this.transaction(() => {
      const old = this.cursor();
      const max = (a: string | undefined, b: string) => (a !== undefined && BigInt(a) > BigInt(b) ? a : b);
      const next: Cursor = {
        revision: max(old?.revision, op.cursor.revision),
        globalRev: max(old?.globalRev, op.cursor.globalRev),
        individualRev: max(old?.individualRev, op.cursor.individualRev),
      };
      this.#run("INSERT OR REPLACE INTO meta VALUES ('cursor', ?)", JSON.stringify(next));

      if (op.kind === "other") return false;
      if (op.kind === "message" && op.createdTime < this.installedAt) return false;
      const added = this.#run(
        `INSERT OR IGNORE INTO inbox (key, kind, chat_mid, message_id, is_own, created_time, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        op.key, op.kind, op.chatMid, op.messageId, op.isOwn ? 1 : 0, op.createdTime, op.payload,
      );
      if (added && op.kind === "message" && !op.isOwn) {
        this.#run(
          `INSERT INTO chats (mid, last_incoming_id) VALUES (?, ?)
           ON CONFLICT (mid) DO UPDATE SET last_incoming_id = excluded.last_incoming_id`,
          op.chatMid, op.messageId,
        );
      }
      return added > 0;
    });
  }

  pendingInboxChats(): string[] {
    return this.#all<{ mid: string }>("SELECT DISTINCT chat_mid AS mid FROM inbox WHERE state = 'pending'")
      .map((r) => r.mid);
  }

  pendingInbox(chatMid: string, limit: number): InboxRow[] {
    return this.#all<InboxRow>(
      `SELECT seq, kind, chat_mid AS chatMid, message_id AS messageId, is_own AS isOwn, payload, progress
       FROM inbox WHERE state = 'pending' AND chat_mid = ? ORDER BY seq LIMIT ?`,
      chatMid, limit,
    );
  }

  /** The key stays for de-duplication; the content is no longer needed. */
  finishInbox(seq: number, state: "done" | "failed"): void {
    this.#run("UPDATE inbox SET state = ?, payload = x'' WHERE seq = ?", state, seq);
  }

  setProgress(seq: number, progress: number): void {
    this.#run("UPDATE inbox SET progress = ? WHERE seq = ?", progress, seq);
  }

  // ---- id mapping ----

  map(chatMid: string, lineId: string, tgId: number): void {
    this.#run("INSERT OR IGNORE INTO message_map VALUES (?, ?, ?)", chatMid, lineId, tgId);
  }

  tgIdForLine(chatMid: string, lineId: string): number | undefined {
    return this.#get<{ id: number }>(
      "SELECT tg_id AS id FROM message_map WHERE chat_mid = ? AND line_id = ? ORDER BY rowid LIMIT 1",
      chatMid, lineId,
    )?.id;
  }

  /** A merged Telegram message maps to several LINE ids: the last one wins. */
  lineIdForTg(chatMid: string, tgId: number): string | undefined {
    return this.#get<{ id: string }>(
      "SELECT line_id AS id FROM message_map WHERE chat_mid = ? AND tg_id = ? ORDER BY rowid DESC LIMIT 1",
      chatMid, tgId,
    )?.id;
  }

  // ---- chats ----

  chat(mid: string): ChatRow | undefined {
    return this.#get<ChatRow>(`SELECT ${CHAT_COLUMNS} FROM chats WHERE mid = ?`, mid);
  }

  ensureChat(mid: string): ChatRow {
    this.#run("INSERT OR IGNORE INTO chats (mid) VALUES (?)", mid);
    return this.chat(mid)!;
  }

  chatByTopic(topicId: number): ChatRow | undefined {
    return this.#get<ChatRow>(`SELECT ${CHAT_COLUMNS} FROM chats WHERE topic_id = ?`, topicId);
  }

  chatByNumber(num: number): ChatRow | undefined {
    return this.#get<ChatRow>(`SELECT ${CHAT_COLUMNS} FROM chats WHERE num = ?`, num);
  }

  allChats(): ChatRow[] {
    return this.#all<ChatRow>(`SELECT ${CHAT_COLUMNS} FROM chats ORDER BY num`);
  }

  saveChatInfo(mid: string, info: LineChat, now: number): void {
    this.#run(
      `INSERT INTO chats (mid, kind, name, muted, official, fetched_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (mid) DO UPDATE SET kind = excluded.kind, name = excluded.name,
         muted = excluded.muted, official = excluded.official, fetched_at = excluded.fetched_at`,
      mid, info.kind, info.name, info.muted ? 1 : 0, info.official ? 1 : 0, now,
    );
  }

  /** A chat found by /new, stored so that it has a number. What getChat said is left alone. */
  listChat(mid: string, kind: ChatKind, name: string): number {
    this.#run(
      `INSERT INTO chats (mid, kind, name) VALUES (?, ?, ?)
       ON CONFLICT (mid) DO UPDATE SET kind = excluded.kind, name = excluded.name WHERE fetched_at IS NULL`,
      mid, kind, name,
    );
    return this.chat(mid)!.num;
  }

  setTopic(mid: string, topicId: number): void {
    this.#run(
      "INSERT INTO chats (mid, topic_id) VALUES (?, ?) ON CONFLICT (mid) DO UPDATE SET topic_id = excluded.topic_id",
      mid, topicId,
    );
  }

  /** Telegram ids from a deleted topic are useless, so the mapping goes too. */
  dropTopic(mid: string, staleTopicId: number): void {
    this.transaction(() => {
      if (this.#run("UPDATE chats SET topic_id = NULL WHERE mid = ? AND topic_id = ?", mid, staleTopicId)) {
        this.#run("DELETE FROM message_map WHERE chat_mid = ?", mid);
      }
    });
  }

  setOverride(mid: string, override: "on" | "off"): void {
    this.#run("UPDATE chats SET override = ? WHERE mid = ?", override, mid);
  }

  // ---- outbox ----

  addOutbox(updateId: number, chatMid: string, topicId: number, tgMessageId: number, parts: OutboxPart[]): void {
    this.transaction(() => {
      parts.forEach((p, part) => {
        this.#run(
          `INSERT OR IGNORE INTO outbox (update_id, part, chat_mid, topic_id, tg_message_id, kind, text,
             file_id, file_name, mime, media_type, size, reply_tg_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          updateId, part, chatMid, topicId, tgMessageId, p.kind, p.text ?? null, p.fileId ?? null,
          p.fileName ?? null, p.mime ?? null, p.mediaType ?? null, p.size ?? null, p.replyTgId ?? null,
        );
      });
    });
  }

  queuedChats(): string[] {
    return this.#all<{ mid: string }>("SELECT DISTINCT chat_mid AS mid FROM outbox WHERE state = 'queued'")
      .map((r) => r.mid);
  }

  nextQueued(chatMid: string): OutboxRow | undefined {
    return this.#get<OutboxRow>(
      `SELECT seq, chat_mid AS chatMid, topic_id AS topicId, tg_message_id AS tgMessageId, kind, text,
         file_id AS fileId, file_name AS fileName, mime, media_type AS mediaType, size, reply_tg_id AS replyTgId
       FROM outbox WHERE chat_mid = ? AND state = 'queued' ORDER BY seq LIMIT 1`,
      chatMid,
    );
  }

  markSending(seq: number): void {
    this.#run("UPDATE outbox SET state = 'sending' WHERE seq = ?", seq);
  }

  settleOutbox(seq: number, state: "sent" | "failed" | "uncertain", lineId: string | null = null): void {
    this.#run("UPDATE outbox SET state = ?, line_id = ?, text = NULL WHERE seq = ?", state, lineId, seq);
  }

  sendingRows(): { seq: number; topicId: number; tgMessageId: number }[] {
    return this.#all(
      "SELECT seq, topic_id AS topicId, tg_message_id AS tgMessageId FROM outbox WHERE state = 'sending' ORDER BY seq",
    );
  }

  isEcho(lineId: string): boolean {
    return this.#get("SELECT 1 FROM outbox WHERE line_id = ? AND state = 'sent'", lineId) !== undefined;
  }

  outboxBusy(chatMid: string): boolean {
    return this.#get("SELECT 1 FROM outbox WHERE chat_mid = ? AND state IN ('queued','sending')", chatMid) !== undefined;
  }

  // ---- notices (durable, so none is lost to a Telegram hiccup) ----

  addNotice(topicId: number | null, text: string, replyTo: number | null = null): void {
    this.#run("INSERT INTO notices (topic_id, reply_to, text) VALUES (?, ?, ?)", topicId, replyTo, text);
  }

  noticeTopics(): (number | null)[] {
    return this.#all<{ id: number | null }>("SELECT DISTINCT topic_id AS id FROM notices").map((r) => r.id);
  }

  nextNotice(topicId: number | null): Notice | undefined {
    return this.#get<Notice>(
      `SELECT seq, topic_id AS topicId, reply_to AS replyTo, text FROM notices
       WHERE topic_id IS ? ORDER BY seq LIMIT 1`,
      topicId,
    );
  }

  moveNoticeToGeneral(seq: number): void {
    this.#run("UPDATE notices SET topic_id = NULL, reply_to = NULL WHERE seq = ?", seq);
  }

  deleteNotice(seq: number): void {
    this.#run("DELETE FROM notices WHERE seq = ?", seq);
  }

  // ---- QR / PIN messages still to be deleted ----

  addLoginMessage(tgId: number): void {
    this.#run("INSERT OR IGNORE INTO login_messages (tg_id) VALUES (?)", tgId);
  }

  releaseLoginMessages(): void {
    this.#run("UPDATE login_messages SET ready = 1");
  }

  nextLoginMessage(): number | undefined {
    return this.#get<{ id: number }>("SELECT tg_id AS id FROM login_messages WHERE ready = 1 LIMIT 1")?.id;
  }

  forgetLoginMessage(tgId: number): void {
    this.#run("DELETE FROM login_messages WHERE tg_id = ?", tgId);
  }

  counts(): { pending: number; failed: number; queued: number; uncertain: number } {
    return { ...this.#get<{ pending: number; failed: number; queued: number; uncertain: number }>(
      `SELECT (SELECT count(*) FROM inbox WHERE state = 'pending') AS pending,
              (SELECT count(*) FROM inbox WHERE state = 'failed') AS failed,
              (SELECT count(*) FROM outbox WHERE state IN ('queued','sending')) AS queued,
              (SELECT count(*) FROM outbox WHERE state = 'uncertain') AS uncertain`,
    )! };
  }
}
