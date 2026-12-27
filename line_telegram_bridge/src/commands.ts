import type { Logger } from "./bridge.ts";
import { errorName } from "./bridge.ts";
import { oneLine, splitText } from "./format.ts";
import type { Health } from "./health.ts";
import { LineSessionError } from "./line/port.ts";
import type { LineListedChat, LinePort } from "./line/port.ts";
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
  /** True when logged out. */
  logout(): Promise<boolean>;
  /** Opens the chat's topic; the answer comes when it is done. */
  open(chat: ChatRow, replyTo: number): void;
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

const GENERAL = ["status", "login", "logout", "chats", "new"];
const TOPIC = ["on", "off", "read"];
const HELP = "Commands in General: /status /login /logout /chats /new /on <number> /off <number>\nCommands in a chat topic: /on /off /read";
const NUMBER_USAGE = "Find chat numbers with /chats, then send /on <number> or /off <number>";
const NEW_USAGE = "Send /new <part of a name> to find a friend or group, then /new <number> to open it";
const MATCHES_MAX = 10;
const LOGOUT_ASK =
  "This ends this app's LINE session. Nothing is forwarded until you /login again. Send /logout confirm to go ahead";

function chatLine(chat: ChatRow): string {
  let state = "forwarding";
  if (chat.override === "on") state = "on";
  else if (chat.override === "off") state = "off";
  else if (chat.muted) state = "not forwarded (muted)";
  else if (chat.official) state = "not forwarded (official account)";
  // found by /new, or not looked up yet: whether it is muted is not known
  else if (chat.fetchedAt === null && chat.topicId === null) state = "not checked yet";
  return `${chat.num}. ${displayName(chat)} — ${state}`;
}

function displayName(chat: ChatRow): string {
  return oneLine(chat.name) || "(name not known yet)";
}

export class Commands {
  #context: CommandContext;
  #loggingIn = false;
  #searching = false;
  #loggingOut = false;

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
      if (name === "logout") return this.#logout(arg, reply);
      if (name === "new") return this.#new(arg, messageId, reply);
      const chats = store.allChats().map(chatLine);
      const list = chats.length ? [NUMBER_USAGE, ...chats].join("\n") : "No chats yet";
      for (const part of splitText(list)) notify(null, part);
      return;
    }

    if (!TOPIC.includes(name)) return reply(HELP);
    const chat = store.chatByTopic(topicId);
    if (!chat) return reply("This topic is not linked to a LINE chat");
    if (name === "on" || name === "off") {
      // A number here would be ambiguous: this topic's chat, or that one?
      if (arg) return reply("In a chat topic, send /on or /off without a number (numbers work in General)");
      store.setOverride(chat.mid, name);
      return reply(name === "on" ? "Forwarding is on for this chat" : "Forwarding is off for this chat");
    }
    const last = chat.lastIncomingId;
    if (!last) return reply("No message to mark as read yet");
    this.#context.track(
      this.#context.line.markRead(chat.mid, last).then(
        () => reply("Marked as read"),
        (error) => {
          this.#context.log("read_failed", { error: errorName(error) });
          reply("Could not mark as read");
        },
      ),
    );
  }

  #new(arg: string, messageId: number, reply: (text: string) => void): void {
    if (!arg) return reply(NEW_USAGE);
    // digits are always a number from a list, never a name
    if (/^\d+$/.test(arg)) {
      const chat = this.#context.store.chatByNumber(Number(arg));
      if (!chat) return reply(`No chat number ${arg}. Search with /new <name>`);
      return this.#context.open(chat, messageId);
    }
    if (this.#searching) return reply("A search is already running");
    this.#searching = true;
    this.#context.track(this.#search(arg, reply).finally(() => (this.#searching = false)));
  }

  async #search(query: string, reply: (text: string) => void): Promise<void> {
    const { line, store, log } = this.#context;
    let list: LineListedChat[];
    try {
      list = await line.listChats();
    } catch (error) {
      log("search_failed", { error: errorName(error) });
      return reply(error instanceof LineSessionError
        ? "LINE session lost. Use /login, then try again"
        : "Could not reach LINE. Try again later");
    }
    const fold = (text: string) => oneLine(text).normalize("NFC").toLowerCase();
    const wanted = fold(query);
    const rank = (name: string) => (name === wanted ? 0 : name.startsWith(wanted) ? 1 : 2);
    const matches = list
      .map((chat) => ({ chat, key: fold(chat.name) }))
      .filter(({ key }) => key.includes(wanted))
      .sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key));
    if (!matches.length) return reply("No friend or group found with that name. Add new friends in the LINE app");
    const lines = matches.slice(0, MATCHES_MAX).map(({ chat: { mid, kind, name } }) =>
      `${store.listChat(mid, kind, name)}. ${oneLine(name)}${kind === "user" ? "" : " (group)"}`);
    if (matches.length > MATCHES_MAX) {
      lines.push(`${matches.length} matches, showing ${MATCHES_MAX}. Type a longer name to narrow it down`);
    }
    reply([...lines, "Open one with /new <number>"].join("\n"));
  }

  #setByNumber(override: "on" | "off", arg: string): string {
    const chat = /^\d+$/.test(arg) ? this.#context.store.chatByNumber(Number(arg)) : undefined;
    if (!chat) return NUMBER_USAGE;
    this.#context.store.setOverride(chat.mid, override);
    return `${displayName(chat)}: forwarding ${override}`;
  }

  #status(): string {
    const names = {
      unknown: "not known yet",
      connected: "connected",
      disconnected: "disconnected",
      session_lost: "session lost (use /login)",
      logged_out: "logged out (use /login)",
    };
    const c = this.#context.store.counts();
    return [
      `LINE: ${names[this.#context.health.status]}`,
      `Waiting to be forwarded to Telegram: ${c.pending}`,
      `Waiting to be sent to LINE: ${c.queued}`,
      `Failed to forward to Telegram: ${c.failed}`,
      `Not sure they reached LINE: ${c.uncertain}`,
    ].join("\n");
  }

  #logout(arg: string, reply: (text: string) => void): void {
    if (arg.toLowerCase() !== "confirm") return reply(LOGOUT_ASK);
    if (this.#loggingIn) return reply("A login is running. Send /logout confirm when it has finished");
    if (this.#loggingOut) return reply("A logout is already running");
    this.#loggingOut = true;
    this.#context.track(this.#context.logout()
      .then((done) => reply(done
        ? "Logged out of LINE. Nothing is forwarded until you /login"
        : "⚠️ Not logged out: no clear answer from LINE. Try again, or remove this device in the LINE app"))
      .finally(() => (this.#loggingOut = false)));
  }

  #login(reply: (text: string) => void): void {
    if (this.#loggingIn) return reply("A login is already running");
    if (this.#loggingOut) return reply("A logout is running. Send /login when it has finished");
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
        onPin: (pin) => post(() => telegram.sendText(null, `PIN code: ${pin}`)),
      });
      // At once, so that an older failing start is already stale.
      restarted = this.#context.afterLogin();
    } catch (error) {
      log("login_failed", { error: errorName(error) });
    } finally {
      await Promise.allSettled(posted);
      this.#context.deleteLoginMessages();
    }
    if (!restarted) return reply("LINE login failed. Send /login to try again");
    reply("LINE login succeeded");
    await restarted;
  }
}
