export interface TgMedia {
  type: "image" | "video" | "audio" | "file";
  bytes: Uint8Array;
  filename: string;
  mime: string;
}

export interface TgIncoming {
  updateId: number;
  messageId: number;
  chatId: number;
  fromId: number;
  /** null = the General topic. */
  topicId: number | null;
  replyToMessageId?: number;
  text?: string;
  caption?: string;
  file?: { id: string; name: string; mime: string; size: number; type: "image" | "video" | "audio" | "file" };
  stickerEmoji?: string;
}

/**
 * One configured group. Adapter contract:
 * - The adapter owns 429/retry_after waiting and pacing.
 * - Every call settles within a bounded time: adapters own their timeouts.
 * - TelegramPermanentError means this specific message can never work (bad content, too large).
 *   Lost rights, bot removed, chat not found, network and 5xx are plain errors, so they are retried.
 * - One exception: createTopic throws TelegramPermanentError when the group is not set up for it
 *   (Topics off, no Manage Topics right). The bridge keeps the messages, retries, and tells the owner.
 */
export interface TelegramPort {
  /** The handler is synchronous and has persisted the message when it returns. */
  onIncoming(handler: (message: TgIncoming) => void): void;
  createTopic(name: string): Promise<number>;
  sendText(topicId: number | null, text: string, opts?: { replyTo?: number }): Promise<number>;
  sendMedia(topicId: number | null, media: TgMedia, caption: string, opts?: { replyTo?: number }): Promise<number>;
  sendQr(png: Uint8Array): Promise<number>;
  deleteMessage(messageId: number): Promise<void>;
  downloadFile(fileId: string): Promise<Uint8Array>;
  memberCount(): Promise<number>;
}

export class TelegramTopicGoneError extends Error {}
export class TelegramPermanentError extends Error {}
