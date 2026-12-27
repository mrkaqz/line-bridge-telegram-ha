/**
 * LinePort on @evex-dev/linejs. Nothing secret or personal is logged: only fixed event names
 * and error classes/codes.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { deserialize, serialize } from "node:v8";
import { Client } from "@evex-dev/linejs";
import { BaseClient } from "@evex-dev/linejs/base";
import type { BaseStorage } from "@evex-dev/linejs/storage";
import QRCode from "qrcode";
import type { Logger } from "../bridge.ts";
import { systemClock } from "../health.ts";
import type { Clock } from "../health.ts";
import { LineRejectedError, LineSessionError } from "./port.ts";
import type {
  Cursor, LineChat, LineContent, LineEvent, LineFile, LineListedChat, LinePort, LineSendResult, LineStatus, RawLineOp,
} from "./port.ts";
import { SessionStore } from "./session.ts";

export interface LineConnection {
  base: BaseClient;
  client: Client;
}

export interface LinejsOptions {
  sessionPath: string;
  createConnection?: (storage: BaseStorage) => LineConnection;
  clock?: Clock;
  log?: Logger;
  /** For sticker images, which come from a public CDN without LINE credentials. */
  fetch?: typeof fetch;
}

export function createConnection(storage: BaseStorage): LineConnection {
  // The encrypted /enc gateway answers 404 for this device, so requests go over plain HTTPS.
  const base = new BaseClient({ device: "ANDROIDSECONDARY", storage, legy: { encrypted: false } });
  return { base, client: new Client(base) };
}

const CALL_MS = 30_000;
const SEND_MS = 60_000;
const MEDIA_MS = 5 * 60_000;
const LOGIN_MS = 5 * 60_000;
const WATCH_MS = 10_000;
const SILENCE_MS = 100_000;
const PROBE_MS = 5 * 60_000;
const BACKOFF_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/** How long a connection must hold before the reconnect delays start over. */
const HEALTHY_MS = 60_000;
/** How long an announced operation may stay undelivered. */
const STALL_MS = 120_000;
/** How long a sync result may take to follow an unreadable push frame. */
const PARSE_MS = 10_000;
/** How long the friend and group list is reused, so that searches do not hammer LINE. */
const LIST_MS = 10 * 60_000;
const LIST_BATCH = 100;
/** A guard against a page token that never ends. */
const LIST_PAGES = 100;
const MEDIA_MAX = 50 * 1024 * 1024;
/** Room for encryption overhead above the bridge's own limit. */
const DOWNLOAD_LIMIT = MEDIA_MAX + 1024 * 1024;
/** Failures other than network ones before a message is given up, and how many are counted. */
const ATTEMPTS = 10;
const COUNTED_MAX = 1000;

const CHAT_MID = /^[ucr][0-9a-f]{32}$/;
const MEDIA_TYPES: Record<string, "image" | "video" | "audio" | "file"> = {
  IMAGE: "image", VIDEO: "video", AUDIO: "audio", FILE: "file",
};

/**
 * AuthService.logoutZ exactly as the library writes it: a compact protocol call with no arguments,
 * so nothing but the token says which session ends. The library's own method is not used, because
 * it does not know the reply's fields and reports success when LINE refuses.
 */
const LOGOUT = new Uint8Array([0x82, 0x21, 0x00, 0x07, ...Buffer.from("logoutZ"), 0x00]);
const REPLY = 2;

/** Resolves only on a clear yes. */
async function logoutCall(base: BaseClient, signal: AbortSignal): Promise<void> {
  const response = await base.fetch(`https://${base.request.endpoint}/RS4`, {
    method: "POST", headers: base.request.getHeader("POST"), body: LOGOUT, signal,
  });
  const next = response.headers.get("x-line-next-access");
  try {
    const reply: any = base.thrift.readThrift(Buffer.from(await response.arrayBuffer()));
    const refusal = reply.data[1];
    if (refusal) {
      const { code } = base.thrift.rename_thrift("TalkException", refusal) as { code?: unknown };
      throw Object.assign(new Error("LINE refused the logout"), { name: "RequestError", data: { code } });
    }
    if (!response.ok || reply._info.mtype !== REPLY || reply._info.fname !== "logoutZ") {
      throw new Error("unclear answer to the logout");
    }
  } catch (error) {
    if (next) base.emit("update:authtoken", next); // still logged in: keep the token current
    throw error;
  }
}

interface Call {
  /** The request that sends the message has left. */
  submitted: boolean;
  /** The caller has been told the outcome; nothing may be sent any more. */
  expired: boolean;
  plainUpload?: boolean;
  overflow?: boolean;
}

interface Pending {
  revision: number;
  globalRev: string;
  individualRev: string;
  /** When it was announced. */
  at: number;
  /** Set for a fullSync, which has no operation of its own. */
  marker?: boolean;
}

interface Connection extends LineConnection {
  /** No more events from this connection. */
  dead: boolean;
  /** The login it belongs to; storage writes of an earlier login are dropped. */
  epoch: number;
  lastPing: number;
  /** First sign of life from the stream. */
  since?: number;
  timers: { watch?: unknown; probe?: unknown; parse?: unknown };
  queue: Pending[];
  byOp: WeakMap<object, Pending>;
  /** The newest revisions announced by the server, delivered or not. */
  announced: { globalRev: string; individualRev: string };
}

class UploadError extends Error {
  status: number;
  constructor(status: number) {
    super("LINE upload failed");
    this.status = status;
  }
}

const codeOf = (error: any): string => String(error?.data?.code ?? "");
const errorName = (error: any): string => codeOf(error) || String(error?.name ?? error?.constructor?.name ?? "Error");

const isAuth = (error: any): boolean =>
  error instanceof LineSessionError || error?.name === "RefreshError" ||
  /AUTHENTICATION_FAILED|NOT_AUTHORIZED|NOT_AUTHENTICATED|NOT_AVAILABLE_SESSION|MUST_REFRESH/.test(codeOf(error));

const isTransient = (error: any): boolean =>
  ["TimeoutError", "AbortError", "RequestError", "ClientClosed"].includes(error?.name) ||
  /^(fetch failed|terminated|Request internal failed)/.test(String(error?.message));

/** An explicit answer from LINE, as opposed to no usable answer. */
const isRefusal = (error: any): boolean => error?.name === "RequestError" && codeOf(error) !== "";

/** Trouble on the way to LINE, worth retrying for as long as it lasts. */
const isNetwork = (error: any): boolean => {
  const status = Number(error?.data?.status);
  return status >= 500 || status === 408 || status === 429 || (codeOf(error) === "" && isTransient(error));
};

const isPermanentDecrypt = (error: any): boolean =>
  /NoE2EEKey|No E2EEKey|Not support E2EE|E2EEMediaError|Invalid mid/.test(String(error?.name)) ||
  String(error?.code).startsWith("ERR_OSSL") || error instanceof SyntaxError ||
  /unable to authenticate data|bad decrypt/.test(String(error?.message));

const revision = (value: string): number | bigint =>
  Number.isSafeInteger(Number(value)) ? Number(value) : BigInt(value);

function sniff(bytes: Uint8Array): [ext: string, mime: string] | undefined {
  const head = Buffer.from(bytes.subarray(0, 12)).toString("latin1");
  if (head.startsWith("\xff\xd8\xff")) return ["jpg", "image/jpeg"];
  if (head.startsWith("\x89PNG")) return ["png", "image/png"];
  if (head.startsWith("GIF8")) return ["gif", "image/gif"];
  if (head.startsWith("RIFF") && head.slice(8) === "WEBP") return ["webp", "image/webp"];
  if (head.slice(4, 8) === "ftyp") return head.slice(8, 11) === "M4A" ? ["m4a", "audio/mp4"] : ["mp4", "video/mp4"];
  if (head.startsWith("%PDF")) return ["pdf", "application/pdf"];
  if (head.startsWith("PK\x03\x04")) return ["zip", "application/zip"];
  if (head.startsWith("ID3")) return ["mp3", "audio/mpeg"];
  return undefined;
}

const usableName = (name: unknown): string | undefined =>
  typeof name === "string" && name !== "" && name !== "undefined" ? name : undefined;

export class LinejsLine implements LinePort {
  #session: SessionStore;
  #create: (storage: BaseStorage) => LineConnection;
  #clock: Clock;
  #log: Logger;
  #fetch: typeof fetch;

  #opHandler: (op: RawLineOp) => void = () => {};
  #statusHandler: (status: LineStatus) => void = () => {};
  #status: LineStatus | undefined;

  #conn: Connection | undefined;
  /** The newest connection that logged in; used for requests, also while the stream reconnects. */
  #api: Connection | undefined;
  #generation = 0;
  #epoch = 0;
  #closed = false;
  #refreshing: Promise<void> | undefined;
  #lost = false;
  #accepted: Cursor | null = null;
  #backoff = BACKOFF_MS;
  #retry: unknown;
  #lifetime = new AbortController();
  #login: AbortController | undefined;
  /** A logout under way. */
  #leaving: Promise<void> | undefined;

  #calls = new AsyncLocalStorage<Call>();
  #names = new Map<string, string>();
  #listed: { chats: LineListedChat[]; at: number; epoch: number } | undefined;
  #raw = new WeakMap<LineEvent, any>();
  #failures = new Map<string, number>();

  constructor(options: LinejsOptions) {
    this.#session = new SessionStore(options.sessionPath);
    this.#create = options.createConnection ?? createConnection;
    this.#clock = options.clock ?? systemClock;
    this.#log = options.log ?? (() => {});
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
  }

  onOp(handler: (op: RawLineOp) => void): void {
    this.#opHandler = handler;
  }

  onStatus(handler: (status: LineStatus) => void): void {
    this.#statusHandler = handler;
  }

  // ---- connection ----

  async start(cursor: Cursor | null): Promise<void> {
    const generation = ++this.#generation;
    this.#dropConnection();
    this.#status = undefined;
    this.#backoff = BACKOFF_MS;
    await this.#verifyPending();
    if (generation !== this.#generation) return;
    if (!this.#session.get("active", "authToken")) {
      this.#lost = true;
      throw new LineSessionError("no LINE session");
    }
    this.#lost = false;
    this.#accepted = cursor;
    try {
      await this.#connect(generation);
    } catch (error) {
      this.#log("line_start_failed", { error: errorName(error) });
      if (!isAuth(error)) throw new Error("LINE start failed");
      if (generation === this.#generation) this.#lost = true;
      throw new LineSessionError("LINE session rejected");
    }
  }

  async stop(): Promise<void> {
    this.#generation++;
    this.#login?.abort(new Error("LINE login aborted"));
    this.#lifetime.abort(new Error("stopped"));
    this.#lifetime = new AbortController();
    this.#dropConnection();
    this.#status = undefined;
  }

  /** Releases the session file. The adapter cannot be used afterwards. */
  close(): void {
    this.#closed = true;
    this.#session.close();
  }

  async #connect(generation: number): Promise<void> {
    const epoch = this.#epoch;
    // Also true for a replaced connection: a token it is still refreshing must not be lost.
    const current = () => !this.#closed && epoch === this.#epoch;
    const storage = this.#session.storage("active", current);
    const connection: Connection = {
      ...this.#create(storage),
      dead: false, epoch, lastPing: this.#clock.now(), timers: {}, queue: [], byOp: new WeakMap(),
      announced: { globalRev: this.#accepted?.globalRev ?? "0", individualRev: this.#accepted?.individualRev ?? "0" },
    };
    const { base, client } = connection;
    base.authToken = this.#session.get("active", "authToken");
    base.on("update:authtoken", (token: string) => {
      if (!current()) return;
      base.authToken = token;
      this.#session.set("active", "authToken", token);
    });
    this.#wrapFetch(base);
    this.#shareRefresh(base);
    base.on("log", (entry: any) => this.#onLog(connection, entry));
    try {
      await this.#bounded(base.loginProcess.ready(), CALL_MS);
    } catch (error) {
      this.#halt(connection);
      throw error;
    }
    if (generation !== this.#generation) return this.#halt(connection);
    const mid = base.profile?.mid;
    const known = this.#session.get("active", "mid");
    if (!mid || (known && known !== mid)) {
      this.#halt(connection);
      throw new LineSessionError("LINE session belongs to a different account");
    }
    this.#session.set("active", "mid", mid);

    if (this.#api) this.#halt(this.#api);
    this.#api = this.#conn = connection;
    if (this.#accepted) {
      Object.assign(base.poll.sync.talk, {
        revision: revision(this.#accepted.revision),
        globalRev: revision(this.#accepted.globalRev),
        individualRev: revision(this.#accepted.individualRev),
      });
    }
    client.on("event", (op: any) => this.#onEvent(connection, op));
    connection.lastPing = this.#clock.now();
    client.listen({ talk: true, square: false });
    this.#watch(connection);
    this.#probeLater(connection);
  }

  /**
   * One refresh at a time: LINE rotates the refresh token, so a second use of the old one would be
   * refused and look like a lost session.
   */
  #shareRefresh(base: BaseClient): void {
    const refresh = base.auth.tryRefreshToken.bind(base.auth);
    base.auth.tryRefreshToken = async () => {
      this.#refreshing ??= this.#bounded(refresh(), CALL_MS).finally(() => (this.#refreshing = undefined));
      await this.#refreshing;
      // the refresh may have been another connection's
      base.authToken = this.#session.get("active", "authToken");
    };
  }

  /** Stops the stream; the connection can still make requests. */
  #halt(conn: Connection): void {
    if (conn.dead) return;
    conn.dead = true;
    this.#clock.clearTimeout(conn.timers.watch);
    this.#clock.clearTimeout(conn.timers.probe);
    this.#clock.clearTimeout(conn.timers.parse);
    const { base } = conn;
    for (const close of [
      () => base.push.opStream.close(),
      () => base.push.sqStream.close(),
      () => base.createPolling().stopLegyPusher(),
    ]) {
      try {
        close();
      } catch (error) {
        this.#log("line_close_failed", { error: errorName(error) });
      }
    }
  }

  #dropConnection(): void {
    this.#clock.clearTimeout(this.#retry);
    if (this.#api) this.#halt(this.#api);
    this.#api = this.#conn = undefined;
  }

  #setStatus(status: LineStatus): void {
    if (this.#status === status) return;
    this.#status = status;
    try {
      this.#statusHandler(status);
    } catch (error) {
      this.#log("line_status_handler_failed", { error: errorName(error) });
    }
  }

  #lose(): void {
    // during a logout the session is meant to end
    if (this.#lost || this.#leaving) return;
    this.#lost = true;
    this.#generation++;
    this.#dropConnection();
    this.#log("line_session_lost");
    this.#setStatus("session_lost");
  }

  #reconnect(conn: Connection, reason: string): void {
    if (conn !== this.#conn || conn.dead) return;
    this.#log("line_reconnect", { error: reason });
    this.#halt(conn);
    this.#setStatus("disconnected");
    this.#retryLater(this.#generation);
  }

  #retryLater(generation: number): void {
    this.#retry = this.#clock.setTimeout(() => {
      void this.#connect(generation).catch((error) => {
        if (generation !== this.#generation) return;
        this.#log("line_reconnect_failed", { error: errorName(error) });
        if (isAuth(error)) this.#lose();
        else this.#retryLater(generation);
      });
    }, this.#backoff);
    this.#backoff = Math.min(this.#backoff * 2, BACKOFF_MAX_MS);
  }

  #watch(conn: Connection): void {
    conn.timers.watch = this.#clock.setTimeout(() => {
      const now = this.#clock.now();
      const oldest = conn.queue[0];
      if (now - conn.lastPing > SILENCE_MS) this.#reconnect(conn, "no_ping");
      // Pings go on even when the library has stopped handing operations over.
      else if (oldest && now - oldest.at > STALL_MS) this.#reconnect(conn, "stalled");
      else this.#watch(conn);
    }, WATCH_MS);
  }

  #probeLater(conn: Connection): void {
    conn.timers.probe = this.#clock.setTimeout(async () => {
      try {
        if (!this.#login) await this.#bounded(conn.base.talk.getProfile(), CALL_MS);
      } catch (error) {
        this.#log("line_probe_failed", { error: errorName(error) });
        if (isAuth(error) && conn === this.#api) return this.#lose();
      }
      if (!conn.dead) this.#probeLater(conn);
    }, PROBE_MS);
  }

  #alive(conn: Connection): void {
    const now = (conn.lastPing = this.#clock.now());
    conn.since ??= now;
    // Not at once: a failure that follows every sync would otherwise reconnect every second.
    if (conn.queue.length === 0 && now - conn.since >= HEALTHY_MS) this.#backoff = BACKOFF_MS;
    this.#setStatus("connected");
  }

  /** Called synchronously by the library. A throw aborts what the library was about to do. */
  #onLog(conn: Connection, entry: { type: string; data?: any }): void {
    const { type } = entry;
    if (type === "request") {
      const call = this.#calls.getStore();
      if (call && entry.data?.methodName === "sendMessage") {
        if (call.expired) throw new Error("send abandoned");
        call.submitted = true;
      }
      return;
    }
    if (conn.dead) return;
    // Some log types carry raw packet dumps: match them, never record them.
    try {
      if (type === "sync_result") this.#onSync(conn, entry.data?.res);
      else if (type.includes("receives ping frame")) this.#alive(conn);
      else if (type.includes("[PUSH] parse error")) this.#expectSync(conn);
      else if (type.includes("sync error:")) this.#reconnect(conn, "sync_error");
      else if (type.includes("CONN died")) this.#reconnect(conn, "conn_died");
      // Plain "LegyPusherError" is not a dead stream: the listener also logs it when it cannot
      // decrypt one message, and the pusher retries its own read errors.
      else if (type === "LegyPusherError_cannot_init") this.#reconnect(conn, "cannot_init");
      else if (type === "LegyPusherError") this.#log("line_listener_error", { error: errorName(entry.data?.error) });
    } catch (error) {
      this.#log("line_sync_failed", { error: errorName(error) });
      this.#reconnect(conn, "sync_failed");
    }
  }

  /** An unreadable frame stops the library's requests unless it could still read a result from it. */
  #expectSync(conn: Connection): void {
    this.#clock.clearTimeout(conn.timers.parse);
    conn.timers.parse = this.#clock.setTimeout(() => this.#reconnect(conn, "parse_error"), PARSE_MS);
  }

  // ---- receiving ----

  /** Runs before the library moves its cursor and queues the operations of this response. */
  #onSync(conn: Connection, res: any): void {
    const response = res?.success;
    if (!response) return;
    this.#clock.clearTimeout(conn.timers.parse);
    this.#alive(conn);
    const ops: any[] = response.operationResponse?.operations ?? [];
    const before = conn.announced;
    const after = {
      globalRev: String(response.operationResponse?.globalEvents?.lastRevision || before.globalRev),
      individualRev: String(response.operationResponse?.individualEvents?.lastRevision || before.individualRev),
    };
    conn.announced = after;
    ops.forEach((op, i) => {
      const entry = { revision: Number(op.revision), at: this.#clock.now(), ...(i === ops.length - 1 ? after : before) };
      conn.byOp.set(op, entry);
      conn.queue.push(entry);
    });
    // Queued behind the operations: the cursor must not jump past them.
    const next = response.fullSyncResponse?.nextRevision;
    if (next) {
      // With a cursor to resume from, this means the server skipped something.
      if (this.#accepted) this.#log("line_full_sync_after_restore");
      conn.queue.push({ revision: Number(next), at: this.#clock.now(), ...after, marker: true });
    }
    this.#flushMarkers(conn);
  }

  /** The cursor that is safe to persist once `entry` is accepted. */
  #cursorFor(conn: Connection, entry: Pending | undefined): Cursor {
    const accepted = this.#accepted ?? { revision: "0", globalRev: "0", individualRev: "0" };
    if (!entry || conn.queue[0] !== entry) return accepted;
    const overtakes = conn.queue.some((other) => other !== entry && !other.marker && other.revision > 0 && other.revision <= entry.revision);
    return {
      revision: entry.revision > 0 && !overtakes ? String(entry.revision) : accepted.revision,
      globalRev: entry.globalRev,
      individualRev: entry.individualRev,
    };
  }

  #deliver(conn: Connection, entry: Pending | undefined, op: Omit<RawLineOp, "cursor">): void {
    const cursor = this.#cursorFor(conn, entry);
    try {
      this.#opHandler({ ...op, cursor });
    } catch (error) {
      this.#log("line_op_handler_failed", { error: errorName(error) });
      this.#reconnect(conn, "handler_failed");
      return;
    }
    this.#accepted = cursor;
    const at = entry ? conn.queue.indexOf(entry) : -1;
    if (at >= 0) conn.queue.splice(at, 1);
  }

  #flushMarkers(conn: Connection): void {
    for (let head = conn.queue[0]; head?.marker && !conn.dead; head = conn.queue[0]) {
      this.#deliver(conn, head, {
        key: `baseline:${head.revision}`, kind: "other", chatMid: "", messageId: "", isOwn: false,
        createdTime: this.#clock.now(), payload: serialize({}),
      });
    }
  }

  #onEvent(conn: Connection, op: any): void {
    if (conn.dead) return;
    try {
      // Serialised now: the library decrypts this very object in place after we return.
      const payload = serialize(op);
      const entry = conn.byOp.get(op);
      if (!entry) this.#log("line_op_unannounced");
      this.#deliver(conn, entry, { ...this.#classify(op), payload });
      if (!conn.dead) this.#flushMarkers(conn);
    } catch (error) {
      this.#log("line_event_failed", { error: errorName(error) });
      this.#reconnect(conn, "event_failed");
    }
  }

  #classify(op: any): Omit<RawLineOp, "cursor" | "payload"> {
    const me = this.#session.get("active", "mid");
    const other = {
      key: `op:${op.revision}`, kind: "other" as const, chatMid: "", messageId: "", isOwn: false,
      createdTime: Number(op.createdTime ?? 0),
    };
    if (op.type === "DESTROY_MESSAGE" || op.type === "NOTIFIED_DESTROY_MESSAGE") {
      // The library does not document these parameters, so each is recognised by its shape.
      const params = [op.param1, op.param2, op.param3].map(String);
      const chatMid = params.find((p) => CHAT_MID.test(p));
      const messageId = params.find((p) => /^\d+$/.test(p));
      if (!chatMid || !messageId) {
        this.#log("line_unsend_unmapped");
        return other;
      }
      return { ...other, key: `unsend:${messageId}`, kind: "unsend", chatMid, messageId, isOwn: op.type === "DESTROY_MESSAGE" };
    }
    const message = op.message;
    if ((op.type !== "SEND_MESSAGE" && op.type !== "RECEIVE_MESSAGE") || !message?.id) return other;
    if (message.contentType === "CHATEVENT") return other;
    if (message.toType !== undefined && !["USER", "ROOM", "GROUP"].includes(message.toType)) return other;
    const isOwn = message.from === me;
    const chatMid = String(String(message.to).startsWith("u") && !isOwn ? message.from : message.to);
    if (!CHAT_MID.test(chatMid)) return other;
    // Groups and rooms only: a person can turn Letter Sealing off again.
    if (message.chunks?.length && !chatMid.startsWith("u")) this.#rememberEncrypted(chatMid);
    const messageId = String(message.id);
    return {
      key: messageId, kind: "message", chatMid, messageId, isOwn,
      createdTime: Number(message.createdTime ?? op.createdTime ?? 0),
    };
  }

  #rememberEncrypted(chatMid: string): void {
    if (!this.#session.get("active", `e2ee:${chatMid}`)) this.#session.set("active", `e2ee:${chatMid}`, true);
  }

  // ---- reading ----

  async decode(payload: Uint8Array): Promise<LineEvent> {
    const message = deserialize(payload).message;
    if (!message) throw new LineRejectedError("not a message");
    const { base } = this.#ready();
    const contentType = String(message.contentType ?? "NONE");
    const meta = message.contentMetadata ?? {};
    const encrypted = Boolean(message.chunks?.length);
    const messageId = String(message.id);
    const me = this.#session.get("active", "mid");
    const from = String(message.from);
    const chatMid = String(String(message.to).startsWith("u") && from !== me ? message.from : message.to);
    // decryption changes its argument
    const copy = () => ({ ...deserialize(payload).message, contentType });

    let content: LineContent;
    try {
      if (contentType === "NONE" || contentType === "LOCATION") {
        const plain: any = encrypted
          ? await this.#bounded(base.e2ee.decryptE2EEMessage(copy()), CALL_MS)
          : message;
        const location = plain.location;
        if (contentType === "NONE") content = { type: "text", text: String(plain.text ?? "") };
        else if (!location) content = { type: "unsupported", name: contentType };
        else {
          content = { type: "location", latitude: Number(location.latitude), longitude: Number(location.longitude) };
          if (location.title) content.title = location.title;
          if (location.address) content.address = location.address;
        }
      } else if (MEDIA_TYPES[contentType]) {
        content = { type: "media", media: MEDIA_TYPES[contentType] };
        const secret = encrypted
          ? await this.#bounded(base.e2ee.decryptE2EEDataMessage(copy()), CALL_MS)
          : undefined;
        const filename = usableName(meta.FILE_NAME) ?? usableName(secret?.fileName);
        if (filename) content.filename = filename;
        if (Number(meta.FILE_SIZE) > 0) content.size = Number(meta.FILE_SIZE);
      } else if (contentType === "STICKER" && /^\d+$/.test(meta.STKID)) {
        content = { type: "sticker", url: `https://stickershop.line-scdn.net/stickershop/v1/sticker/${meta.STKID}/android/sticker.png` };
      } else {
        content = { type: "unsupported", name: contentType };
      }
    } catch (error) {
      this.#log("line_decode_failed", { error: errorName(error) });
      if (isAuth(error)) throw new LineSessionError("LINE session rejected");
      if (!this.#neverDecryptable(messageId, error)) throw new Error("LINE decode failed");
      content = { type: "undecryptable" };
    }

    const event: LineEvent = { messageId, chatMid, sender: { mid: from, name: await this.#senderName(base, from) }, content };
    if (message.relatedMessageId && (message.messageRelationType ?? "REPLY") === "REPLY") {
      event.replyToMessageId = String(message.relatedMessageId);
    }
    this.#raw.set(event, deserialize(payload).message);
    return event;
  }

  #neverDecryptable(messageId: string, error: unknown): boolean {
    if (isPermanentDecrypt(error)) return true;
    return !isNetwork(error) && this.#exhausted(`decode:${messageId}`);
  }

  /** Counts a failure; true once one message has had enough of them. */
  #exhausted(key: string): boolean {
    const failures = (this.#failures.get(key) ?? 0) + 1;
    this.#failures.delete(key);
    this.#failures.set(key, failures);
    if (this.#failures.size > COUNTED_MAX) this.#failures.delete(this.#failures.keys().next().value!);
    return failures >= ATTEMPTS;
  }

  async #contact(base: BaseClient, mid: string): Promise<any> {
    const response: any = await this.#bounded(base.talk.getContactsV2({ mids: [mid] }), CALL_MS);
    const contact = response.contacts?.[mid]?.contact;
    if (contact) return contact;
    // people who are not friends
    const others: any = await this.#bounded(base.talk.getContacts({ mids: [mid] }), CALL_MS);
    return others?.[0];
  }

  async #senderName(base: BaseClient, mid: string): Promise<string> {
    const cached = this.#names.get(mid);
    if (cached) return cached;
    try {
      const contact = await this.#contact(base, mid);
      const name = contact?.displayNameOverridden || contact?.displayName;
      if (name) {
        this.#names.set(mid, String(name));
        return String(name);
      }
    } catch (error) {
      this.#log("line_name_failed", { error: errorName(error) });
    }
    return `LINE ${mid.slice(-4)}`;
  }

  async getChat(mid: string): Promise<LineChat> {
    const { base } = this.#ready();
    const fallback = `LINE ${mid.slice(-4)}`;
    const kind = mid.startsWith("u") ? "user" : mid.startsWith("r") ? "room" : "group";
    try {
      return await this.#describeChat(base, mid, kind, fallback);
    } catch (error) {
      if (!isRefusal(error) || isAuth(error)) throw error;
      this.#log("line_chat_refused", { error: errorName(error) });
      throw new LineRejectedError("LINE will not describe this chat");
    }
  }

  async #describeChat(base: BaseClient, mid: string, kind: LineChat["kind"], fallback: string): Promise<LineChat> {
    if (kind !== "user") {
      const response: any = await this.#bounded(
        base.talk.getChats({ chatMids: [mid], withMembers: false, withInvitees: false }), CALL_MS);
      const chat = response.chats?.[0];
      return {
        kind,
        name: chat?.chatName || fallback,
        muted: Boolean(chat?.notificationDisabled),
        official: false,
      };
    }
    const contact = await this.#contact(base, mid);
    let official = Boolean(contact?.capableBuddy);
    if (!official) {
      try {
        const response: any = await this.#bounded(base.relation.getContactsV3({ mids: [mid] }), CALL_MS);
        const type = response.responses?.[0]?.userType;
        official = type === "BOT" || type === 2;
      } catch (error) {
        this.#log("line_official_check_failed", { error: errorName(error) });
      }
    }
    return {
      kind: "user",
      name: contact?.displayNameOverridden || contact?.displayName || fallback,
      muted: (BigInt(contact?.settings ?? 0) & 1n) === 1n,
      official,
    };
  }

  async listChats(): Promise<LineListedChat[]> {
    const { base } = this.#ready();
    const epoch = this.#epoch; // moves on a login, which makes the list another login's
    const cached = this.#listed;
    if (cached?.epoch === epoch && this.#clock.now() - cached.at < LIST_MS) return cached.chats;
    try {
      const chats = [...await this.#friends(base), ...await this.#groups(base)];
      this.#listed = { chats, at: this.#clock.now(), epoch };
      return chats;
    } catch (error) {
      this.#log("line_list_failed", { error: errorName(error) });
      if (isAuth(error)) throw new LineSessionError("LINE session rejected");
      throw new Error("LINE chat list failed");
    }
  }

  /** The calls the live spike used, one batch at a time. */
  async #friends(base: BaseClient): Promise<LineListedChat[]> {
    const mids: string[] = [];
    let userPageToken = "";
    for (let page = 0; page < LIST_PAGES; page++) {
      const request: any = { blockStatus: "NOT_BLOCK", ...(userPageToken && { userPageToken }) };
      const response: any = await this.#bounded(base.relation.getUserFriendIds({ request }), CALL_MS);
      mids.push(...(response.userFriendMids ?? []));
      userPageToken = response.nextUserPageToken ?? "";
      if (!userPageToken) break;
    }
    const chats: LineListedChat[] = [];
    for (let i = 0; i < mids.length; i += LIST_BATCH) {
      const batch = mids.slice(i, i + LIST_BATCH);
      let contacts: any[];
      try {
        const response: any = await this.#bounded(base.talk.getContactsV2({ mids: batch }), CALL_MS);
        contacts = batch.map((mid) => response.contacts?.[mid]?.contact);
      } catch (error) {
        if (isAuth(error) || isNetwork(error)) throw error;
        const others: any = await this.#bounded(base.talk.getContacts({ mids: batch }), CALL_MS);
        contacts = batch.map((mid) => others?.find((contact: any) => contact?.mid === mid));
      }
      batch.forEach((mid, at) => {
        const name = contacts[at]?.displayNameOverridden || contacts[at]?.displayName;
        if (name) chats.push({ mid, kind: "user", name: String(name) });
      });
    }
    return chats;
  }

  /** Joined groups only, not invitations. */
  async #groups(base: BaseClient): Promise<LineListedChat[]> {
    const all: any = await this.#bounded(
      base.talk.getAllChatMids({ request: { withMemberChats: true } as any, syncReason: "INTERNAL" }), CALL_MS);
    const mids: string[] = all.memberChatMids ?? [];
    const chats: LineListedChat[] = [];
    for (let i = 0; i < mids.length; i += LIST_BATCH) {
      const response: any = await this.#bounded(base.talk.getChats(
        { chatMids: mids.slice(i, i + LIST_BATCH), withMembers: false, withInvitees: false }), CALL_MS);
      for (const chat of response.chats ?? []) {
        if (!chat?.chatMid || !chat.chatName) continue;
        const mid = String(chat.chatMid);
        chats.push({ mid, kind: mid.startsWith("r") ? "room" : "group", name: String(chat.chatName) });
      }
    }
    return chats;
  }

  async download(event: LineEvent): Promise<LineFile> {
    const { content, messageId } = event;
    if (content.type !== "sticker" && content.type !== "media") throw new LineRejectedError("nothing to download");
    // not being connected is no fault of the message, so it is not counted below
    const media = content.type === "media" ? { base: this.#ready().base, message: this.#raw.get(event) } : undefined;
    try {
      const file = content.type === "sticker"
        ? await this.#sticker(content.url)
        : await this.#media(media!.base, media!.message, content, messageId);
      this.#failures.delete(`download:${messageId}`);
      return file;
    } catch (error: any) {
      this.#log("line_download_failed", { error: errorName(error) });
      if (error instanceof LineRejectedError) throw error;
      if (isAuth(error)) throw new LineSessionError("LINE session rejected");
      if ([404, 410].includes(error?.data?.status) || isPermanentDecrypt(error) ||
        (!isNetwork(error) && this.#exhausted(`download:${messageId}`))) {
        throw new LineRejectedError("LINE media is gone or unreadable");
      }
      throw new Error("LINE download failed");
    }
  }

  async #media(
    base: BaseClient,
    message: any,
    content: Extract<LineContent, { type: "media" }>,
    messageId: string,
  ): Promise<LineFile> {
    if (!message) throw new Error("message no longer at hand");
    const call: Call = { submitted: false, expired: false };
    let bytes: Uint8Array;
    let fileName: unknown;
    try {
      const file = await this.#bounded(this.#calls.run(call, () => this.#fetchMedia(base, message)), MEDIA_MS);
      if (!file) throw new LineRejectedError("LINE media is not available");
      bytes = new Uint8Array(await file.arrayBuffer());
      fileName = (file as File).name;
    } catch (error) {
      // Longer than the bridge's limit is all it needs to know.
      if (call.overflow) return { bytes: new Uint8Array(MEDIA_MAX + 1), filename: "too-large", mime: "application/octet-stream" };
      throw error;
    }
    const type = sniff(bytes);
    return {
      bytes,
      filename: content.filename ?? usableName(fileName) ?? `${content.media}-${messageId}.${type?.[0] ?? "bin"}`,
      mime: type?.[1] ?? "application/octet-stream",
    };
  }

  async #fetchMedia(base: BaseClient, message: any): Promise<Blob | null> {
    if (message.chunks?.length) return base.obs.downloadMediaByE2EE(message);
    const external = message.contentMetadata?.DOWNLOAD_URL;
    if (!external) {
      return base.obs.downloadMessageData({ messageId: String(message.id), isPreview: false, isSquare: false });
    }
    const response = await this.#cdn(external, (url) => base.fetch(url, { redirect: "error" }));
    return response.blob();
  }

  /** A URL taken from message content: https on LINE's own hosts only. */
  async #cdn(address: string, get: (url: string) => Promise<Response>): Promise<Response> {
    const url = URL.parse(address);
    if (url?.protocol !== "https:" || !/\.(line-scdn\.net|line-apps\.com)$/.test(url.hostname)) {
      throw new LineRejectedError("not a LINE address");
    }
    const response = await get(url.href);
    if (response.status === 404 || response.status === 410) throw new LineRejectedError("LINE file is gone");
    if (!response.ok) throw Object.assign(new Error("LINE file request failed"), { data: { status: response.status } });
    return response;
  }

  async #sticker(address: string): Promise<LineFile> {
    const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(CALL_MS)]);
    const response = await this.#cdn(address, (url) => this.#fetch(url, { redirect: "error", signal }));
    const bytes = new Uint8Array(await this.#bounded(response.arrayBuffer(), CALL_MS));
    return { bytes, filename: "sticker.png", mime: "image/png" };
  }

  /** Watches LINE's object store: failed uploads must throw, and downloads must not fill the memory. */
  #wrapFetch(base: BaseClient): void {
    const original = base.fetch;
    const watched: BaseClient["fetch"] = async (info, init) => {
      const request = new Request(info, init);
      const call = this.#calls.getStore();
      if (request.method === "POST" && new URL(request.url).hostname.startsWith("obs")) {
        if (call?.expired) throw new Error("send abandoned");
        if (call?.plainUpload) call.submitted = true;
        // The library ignores the status, and would send a message pointing at nothing.
        const response = await original(request);
        if (!response.ok || !response.headers.get("x-obs-oid")) throw new UploadError(response.status);
        return response;
      }
      const response = await original(request);
      // only downloads made by download() carry a call here
      if (!call || request.method !== "GET" || !response.body) return response;
      const reader = response.body.getReader();
      let received = 0;
      const limited = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) return controller.close();
          received += value.length;
          if (received <= DOWNLOAD_LIMIT) return controller.enqueue(value);
          call.overflow = true;
          controller.error(new Error("download too large"));
          await reader.cancel();
        },
        cancel: (reason) => reader.cancel(reason),
      });
      return new Response(limited, { status: response.status, headers: response.headers });
    };
    Object.assign(base, { fetch: watched });
  }

  // ---- sending ----

  async sendText(chatMid: string, text: string, options?: { replyTo?: string }): Promise<LineSendResult> {
    return this.#send(async (base) => {
      const encrypted = await this.#encrypts(base, chatMid);
      const sent = await base.talk.sendMessage({
        to: chatMid,
        text,
        ...(options?.replyTo ? { relatedMessageId: options.replyTo } : {}),
        ...(encrypted ? { e2ee: true } : {}),
      });
      return { messageId: sent?.id ? String(sent.id) : null };
    });
  }

  /** replyTo is ignored: the library cannot attach a reply to an upload. */
  async sendMedia(
    chatMid: string,
    media: LineFile & { type: "image" | "file" },
    _options?: { replyTo?: string },
  ): Promise<LineSendResult> {
    return this.#send(async (base, call) => {
      const encrypted = await this.#encrypts(base, chatMid);
      const data = new Blob([new Uint8Array(media.bytes)], { type: media.mime });
      if (encrypted) {
        if (chatMid.startsWith("r")) throw new LineRejectedError("encrypted media cannot be sent to a room");
        const sent = await base.obs.uploadMediaByE2EE({ data, oType: media.type, to: chatMid, filename: media.filename });
        return { messageId: sent?.id ? String(sent.id) : null };
      }
      call.plainUpload = true;
      const { objId } = await base.obs.uploadObjTalk(chatMid, media.type, data, undefined, media.filename);
      return { messageId: objId || null };
    }, MEDIA_MS);
  }

  async #encrypts(base: BaseClient, chatMid: string): Promise<boolean> {
    if (chatMid.startsWith("u")) {
      const key: any = await base.talk.negotiateE2EEPublicKey({ mid: chatMid });
      return key.specVersion !== -1;
    }
    // seen encrypted: the library then registers a new group key rather than sending plaintext
    if (this.#session.get("active", `e2ee:${chatMid}`)) return true;
    try {
      await base.talk.getLastE2EEGroupSharedKey({ keyVersion: 2, chatMid });
      return true;
    } catch (error) {
      if (codeOf(error) === "NOT_FOUND") return false;
      throw error;
    }
  }

  async #send(
    send: (base: BaseClient, call: Call) => Promise<LineSendResult>,
    ms = SEND_MS,
  ): Promise<LineSendResult> {
    // which of "sent" and "no session" it will be is only known afterwards
    if (this.#leaving) await this.#leaving.catch(() => {});
    if (this.#lost) throw new LineSessionError("LINE session lost");
    const api = this.#api;
    if (!api) throw new LineRejectedError("LINE is not connected");
    const call: Call = { submitted: false, expired: false };
    try {
      return await this.#bounded(this.#calls.run(call, () => send(api.base, call)), ms);
    } catch (error) {
      this.#log("line_send_failed", { error: errorName(error) });
      if (error instanceof LineRejectedError) throw error;
      if (isAuth(error)) {
        this.#lose();
        throw new LineSessionError("LINE session rejected");
      }
      // an explicit answer from LINE, or a refused upload
      const refused = isRefusal(error) ||
        (error instanceof UploadError && error.status >= 400 && error.status < 500);
      if (!call.submitted || refused) throw new LineRejectedError("LINE did not accept the message");
      throw new Error("LINE send outcome unknown");
    } finally {
      call.expired = true;
    }
  }

  async markRead(chatMid: string, messageId: string): Promise<void> {
    const { base } = this.#ready();
    const send = async () => base.talk.sendChatChecked({ chatMid, lastMessageId: messageId, seq: await base.getReqseq() });
    await this.#bounded(send(), CALL_MS);
  }

  #ready(): Connection {
    if (this.#lost) throw new LineSessionError("LINE session lost");
    if (!this.#api) throw new Error("LINE is not connected");
    return this.#api;
  }

  /** Settles within `ms`, or when the signal aborts (stop() by default). */
  #bounded<T>(work: Promise<T>, ms: number, signal: AbortSignal = this.#lifetime.signal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const abort = () => done(() => reject(signal.reason));
      const timer = this.#clock.setTimeout(
        () => done(() => reject(new DOMException("LINE call timed out", "TimeoutError"))), ms);
      const done = (settle: () => void) => {
        this.#clock.clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        settle();
      };
      work.then((value) => done(() => resolve(value)), (error) => done(() => reject(error)));
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort);
    });
  }

  // ---- logout ----

  async logout(): Promise<void> {
    if (this.#login) throw new Error("LINE login in progress");
    this.#leaving ??= this.#leave().finally(() => (this.#leaving = undefined));
    return this.#leaving;
  }

  async #leave(): Promise<void> {
    // The stream first, so that the session ending cannot look like losing it.
    this.#generation++;
    this.#clock.clearTimeout(this.#retry);
    if (this.#api) this.#halt(this.#api);
    try {
      // its new tokens must be saved in case the logout fails, and used if it does not
      await this.#refreshing?.catch(() => {});
      await this.#verifyPending();
      if (this.#session.get("active", "authToken")) await this.#endSession();
    } catch (error) {
      this.#log("line_logout_failed", { error: errorName(error) });
      throw new Error("LINE logout failed");
    }
    // From here on nothing an older connection saves is stored.
    this.#epoch++;
    this.#generation++;
    this.#dropConnection();
    this.#session.forget();
    this.#lost = true;
    this.#status = undefined;
    this.#log("line_logged_out");
  }

  /** Returns once LINE has ended this session, or says that it is not valid any more. */
  async #endSession(): Promise<void> {
    const epoch = this.#epoch;
    const current = () => !this.#closed && epoch === this.#epoch;
    const { base } = this.#create(this.#session.storage("active", current));
    base.authToken = this.#session.get("active", "authToken");
    base.on("update:authtoken", (token: string) => {
      if (!current()) return;
      base.authToken = token;
      this.#session.set("active", "authToken", token);
    });
    this.#shareRefresh(base);
    try {
      // through the library first: it refreshes an expired token
      await this.#bounded(base.talk.getProfile(), CALL_MS);
      const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(CALL_MS)]);
      await this.#bounded(logoutCall(base, signal), CALL_MS);
    } catch (error) {
      // "must refresh" means the session lives on
      if (!isAuth(error) || codeOf(error).startsWith("MUST_REFRESH")) throw error;
    }
  }

  // ---- login ----

  async login(callbacks: {
    onQr: (png: Uint8Array) => void | Promise<void>;
    onPin: (pin: string) => void | Promise<void>;
  }): Promise<void> {
    if (this.#login) throw new Error("LINE login already in progress");
    if (this.#leaving) throw new Error("LINE logout in progress");
    const abort = (this.#login = new AbortController());
    const stopped = this.#lifetime.signal;
    const running: Promise<unknown>[] = [];
    let open = true;
    try {
      this.#session.beginPending();
      const { base } = this.#create(this.#session.storage("pending", () => open));
      const fail = (error: unknown) => abort.abort(error);
      // Saved at once: the new token may already have replaced the old one.
      base.on("update:authtoken", (token: string) => {
        if (open) this.#session.set("pending", "authToken", token);
      });
      // A callback never starts once the attempt is over, and login() outlasts those that did.
      const over = () => !open || abort.signal.aborted;
      // The URL carries a secret: it only ever leaves as a picture.
      base.on("qrcall", (url: string) => running.push((async () => {
        const png = await QRCode.toBuffer(url);
        if (!over()) await callbacks.onQr(png);
      })().catch(fail)));
      base.on("pincall", (pin: string) => running.push((async () => {
        if (!over()) await callbacks.onPin(pin);
      })().catch(fail)));
      const original = base.fetch;
      const abortable: BaseClient["fetch"] = async (info, init) => {
        const request = new Request(info, init);
        return original(new Request(request, { signal: AbortSignal.any([request.signal, abort.signal]) }));
      };
      Object.assign(base, { fetch: abortable });
      try {
        await this.#bounded(base.loginProcess.login({ qr: true }), LOGIN_MS, abort.signal);
        const mid = base.profile?.mid;
        if (!mid) throw new Error("LINE login gave no profile");
        this.#promote(mid);
      } catch (error: any) {
        this.#log("line_login_failed", { error: errorName(error) });
        if (error instanceof LineRejectedError) throw error;
        const token = this.#session.get("pending", "authToken");
        if (!token || error?.name === "E2EEKeyMismatch" || isAuth(error)) {
          this.#session.clear("pending");
          throw new Error("LINE login failed");
        }
        // Kept for start() to verify. Resolving makes the caller start now.
        if (abort.signal.aborted || !isTransient(error)) throw new Error("LINE login not verified yet");
      } finally {
        base.disabled = true;
      }
    } finally {
      open = false;
      // bounded, and cut short by stop()
      if (running.length) await this.#bounded(Promise.all(running), CALL_MS, stopped).catch(() => {});
      abort.abort(new Error("login over"));
      this.#login = undefined;
    }
  }

  #promote(mid: string): void {
    this.#session.promote(mid);
    // The old token is no longer ours to use; start() connects with the new one.
    this.#epoch++;
    this.#generation++;
    this.#dropConnection();
    this.#lost = false;
  }

  async #verifyPending(): Promise<void> {
    const token = this.#session.get("pending", "authToken");
    if (!token || this.#login) return;
    let open = true;
    const { base } = this.#create(this.#session.storage("pending", () => open));
    base.authToken = token;
    base.on("update:authtoken", (next: string) => {
      if (!open) return;
      base.authToken = next;
      this.#session.set("pending", "authToken", next);
    });
    try {
      await this.#bounded(base.loginProcess.ready(), CALL_MS);
      const mid = base.profile?.mid;
      if (!mid) throw new Error("no profile");
      this.#session.promote(mid);
      this.#epoch++;
    } catch (error: any) {
      this.#log("line_pending_login_failed", { error: errorName(error) });
      if (error instanceof LineRejectedError) return;
      if (!isAuth(error) && error?.name !== "E2EEKeyMismatch") throw new Error("LINE login not verified yet");
      this.#session.clear("pending");
    } finally {
      open = false;
    }
  }
}
