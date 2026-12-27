import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface Config {
  token: string;
  /** null = setup mode: the owner still has to find these out. */
  ids: { ownerId: number; chatId: number } | null;
}

/** Messages are shown to the owner and must never repeat a value. */
export function readConfig(dataDir: string): Config {
  let options: Record<string, unknown>;
  try {
    options = JSON.parse(readFileSync(join(dataDir, "options.json"), "utf8"));
    if (typeof options !== "object" || options === null || Array.isArray(options)) throw new Error();
  } catch {
    throw new Error("อ่านไฟล์ตั้งค่า options.json ไม่ได้");
  }

  const text = (name: string) => String(options[name] ?? "").trim();
  const token = text("telegram_bot_token");
  if (!token) throw new Error("ยังไม่ได้ใส่ telegram_bot_token");
  // It becomes part of a URL.
  if (!/^\d+:[\w-]+$/.test(token)) throw new Error("telegram_bot_token ไม่ถูกต้อง ให้คัดลอกจาก @BotFather");

  /** 0 when not filled in yet. */
  const id = (name: string, pattern: RegExp): number => {
    const value = text(name);
    if (value === "" || value === "0") return 0;
    if (!pattern.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`${name} ต้องเป็นตัวเลข ID`);
    return Number(value);
  };
  const ownerId = id("owner_id", /^\d+$/);
  const chatId = id("chat_id", /^-?\d+$/);
  return { token, ids: ownerId && chatId ? { ownerId, chatId } : null };
}
