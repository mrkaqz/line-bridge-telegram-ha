export interface Cursor {
  revision: string;
  globalRev: string;
  individualRev: string;
}

export interface RawLineOp {
  /** Unique: the message id for messages, "unsend:" + id for unsends. */
  key: string;
  kind: "message" | "unsend" | "other";
  chatMid: string;
  messageId: string;
  isOwn: boolean;
  createdTime: number;
  cursor: Cursor;
  payload: Uint8Array;
}

export type LineContent =
  | { type: "text"; text: string }
  | { type: "media"; media: "image" | "video" | "audio" | "file"; filename?: string; size?: number }
  | { type: "sticker"; url: string }
  | { type: "location"; latitude: number; longitude: number; title?: string; address?: string }
  | { type: "unsupported"; name: string }
  | { type: "undecryptable" };

export interface LineEvent {
  messageId: string;
  chatMid: string;
  sender: { mid: string; name: string };
  content: LineContent;
  replyToMessageId?: string;
}

export interface LineFile {
  bytes: Uint8Array;
  filename: string;
  mime: string;
}

export type ChatKind = "user" | "group" | "room";

export interface LineChat {
  kind: ChatKind;
  name: string;
  muted: boolean;
  official: boolean;
}

export interface LineListedChat {
  mid: string;
  kind: ChatKind;
  name: string;
}

export interface LineSendResult {
  messageId: string | null;
}

export type LineStatus = "connected" | "disconnected" | "session_lost";

/**
 * Adapter contract:
 * - Every call settles within a bounded time: adapters own their timeouts. A send that times out
 *   throws a plain Error, which the bridge treats as "may or may not have been sent".
 * - LineRejectedError and LineSessionError promise that nothing was sent. When unsure, throw Error.
 */
export interface LinePort {
  /** The handler is synchronous and has persisted the op when it returns. */
  onOp(handler: (op: RawLineOp) => void): void;
  onStatus(handler: (status: LineStatus) => void): void;
  /** Throwing means "try again later", except LineRejectedError which is final. */
  decode(payload: Uint8Array): Promise<LineEvent>;
  /** Media and stickers. Same error rules as decode. */
  // `event` is the very object decode() returned, not a copy: adapters may key on it.
  download(event: LineEvent): Promise<LineFile>;
  /** LineRejectedError: LINE refuses to describe this chat (a room, a group we left). */
  getChat(mid: string): Promise<LineChat>;
  /** Friends (not blocked ones) and joined groups. Same error rules as getChat. */
  listChats(): Promise<LineListedChat[]>;
  /** messageId null means the echo of this send cannot be recognised, so it will show up again. */
  sendText(chatMid: string, text: string, opts?: { replyTo?: string }): Promise<LineSendResult>;
  sendMedia(
    chatMid: string,
    media: LineFile & { type: "image" | "file" },
    opts?: { replyTo?: string },
  ): Promise<LineSendResult>;
  markRead(chatMid: string, messageId: string): Promise<void>;
  /**
   * Safe to call again (it is, after a login): replaces the earlier connection.
   * Emits "connected" through onStatus once connected.
   */
  start(cursor: Cursor | null): Promise<void>;
  /**
   * Ends this device's session at LINE and deletes it here; the account is remembered, so login()
   * still refuses another one. Resolves: logged out (also when LINE already held the session
   * invalid, or there was none). Throws: not logged out, nothing deleted, and the stream may be
   * stopped, so call start() again. Refused while a login is in progress.
   */
  logout(): Promise<void>;
  /** Also aborts a login in progress. */
  stop(): Promise<void>;
  /**
   * Must refuse an account other than the one the stored cursor belongs to. The cursor does not
   * name its account, so the adapter has to remember it itself.
   */
  login(callbacks: {
    onQr: (png: Uint8Array) => void | Promise<void>;
    onPin: (pin: string) => void | Promise<void>;
  }): Promise<void>;
}

/** Definitely not sent / will never work. */
export class LineRejectedError extends Error {}
/** Definitely not sent, the session is dead. */
export class LineSessionError extends Error {}
