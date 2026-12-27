import type { ChatKind, LineContent, LineEvent } from "./line/port.ts";

export const TG_TEXT_MAX = 4096;
export const TG_CAPTION_MAX = 1024;
export const TOPIC_NAME_MAX = 128;
export const LINE_MEDIA_MAX = 50 * 1024 * 1024;
export const TG_DOWNLOAD_MAX = 20 * 1024 * 1024;

export function prefix(event: LineEvent, isOwn: boolean, chatKind: ChatKind): string {
  if (isOwn) return "คุณ (จาก LINE): ";
  return chatKind === "user" ? "" : `${event.sender.name}: `;
}

/** Text shown for everything that is not forwarded as a file. */
export function describe(content: LineContent): string {
  switch (content.type) {
    case "text":
      return content.text.trim() ? content.text : "[ข้อความว่าง]";
    case "location": {
      const link = `https://maps.google.com/?q=${content.latitude},${content.longitude}`;
      return ["📍 ตำแหน่ง", content.title, content.address, link].filter(Boolean).join("\n");
    }
    case "undecryptable":
      return "[ถอดรหัสไม่ได้ เปิดดูใน LINE]";
    case "unsupported":
      return `[ข้อความชนิด ${content.name} ยังไม่รองรับ เปิดดูใน LINE]`;
    case "media":
      return `[${content.media}]`;
    case "sticker":
      return "[สติกเกอร์]";
  }
}

/** Cuts at `max` UTF-16 units without leaving half a surrogate pair. */
function cutPoint(text: string, max: number): number {
  if (text.length <= max) return text.length;
  const last = text.charCodeAt(max - 1);
  return last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
}

export function truncate(text: string, max: number): string {
  return text.slice(0, cutPoint(text, max));
}

export function splitText(text: string, max = TG_TEXT_MAX): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    // Prefer a line break, unless that would leave a very short chunk.
    const newline = rest.lastIndexOf("\n", max);
    const atNewline = newline > max / 2;
    const end = atNewline ? newline : cutPoint(rest, max);
    parts.push(rest.slice(0, end));
    rest = rest.slice(atNewline ? end + 1 : end);
  }
  parts.push(rest);
  // Telegram rejects blank messages.
  return parts.length > 1 ? parts.filter((p) => p.trim() !== "") : parts;
}

export function topicName(name: string): string {
  return truncate(name.trim(), TOPIC_NAME_MAX).trim() || "แชต LINE";
}
