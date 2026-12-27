// Throwaway spike: proves linejs can do what the LINE <-> Telegram bridge needs.
// Run with a SPARE LINE account only. See spike/README.md.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { createInterface } from "node:readline";
import { Client } from "@evex-dev/linejs";
import { BaseClient } from "@evex-dev/linejs/base";
import { FileStorage } from "@evex-dev/linejs/storage";
import type { Contact, Message, Operation } from "@evex-dev/linejs-types";
import QRCode from "qrcode";

const DATA = join(import.meta.dirname, ".data");
const SESSION = join(DATA, "session.json");
const CURSOR = join(DATA, "cursor.json");
const QR_PNG = join(DATA, "login-qr.png");

const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith("--")));
const command = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "help";
const SHOW_TEXT = flags.has("--show-text");
const DEBUG = flags.has("--debug");
const startedAt = Date.now();

type Cursor = { revision?: number | bigint; globalRev?: number | bigint; individualRev?: number | bigint };
type ChatEntry = { mid: string; name: string; mute: string };
type Route = "plain" | "e2ee";

// ---------- output helpers (never print tokens, keys, QR URL or full mids) ----------
const redact = (s: string) =>
  s
    .replace(/\b([ucrmpst])[0-9a-f]{32}\b/g, (m) => mask(m))
    .replace(/line:\/\/\S+|https?:\/\/\S+/g, "<url>")
    .replace(/[A-Za-z0-9+/=_.\-]{40,}/g, "<redacted>");
const mask = (mid?: string) => (mid ? `${mid.slice(0, 5)}…` : "?");
const short = (id?: string) => (id ? `…${id.slice(-6)}` : "?");
function errText(e: unknown): string {
  if (!(e instanceof Error)) return redact(String(e)).slice(0, 300);
  const code = (e as { data?: { code?: unknown } }).data?.code;
  return redact(`${e.name}${code === undefined ? "" : `[${String(code)}]`}: ${e.message}`).slice(0, 300);
}
const isAuthError = (e: unknown) =>
  /AUTHENTICATION_FAILED|NOT_AUTHORIZED|NOT_AUTHENTICATED|NOT_AVAILABLE_SESSION|MUST_REFRESH|RefreshError/.test(errText(e));
const toJson = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
const log = (s: string) => console.log(`${new Date().toLocaleTimeString("en-GB")} ${s}`);

process.on("unhandledRejection", (e) => log(`! unhandledRejection ${errText(e)}`));
process.on("uncaughtException", (e) => log(`! uncaughtException ${errText(e)}`));

// ---------- session / cursor ----------
function openStorage(): FileStorage {
  mkdirSync(DATA, { recursive: true, mode: 0o700 });
  if (!existsSync(SESSION)) {
    closeSync(openSync(SESSION, "a", 0o600));
    writeFileSync(SESSION, "{}");
  }
  chmodSync(SESSION, 0o600); // no real effect on Windows
  return new FileStorage(SESSION);
}

function savedToken(): string | undefined {
  if (!existsSync(SESSION)) return undefined;
  const token = (JSON.parse(readFileSync(SESSION, "utf-8")) as { authToken?: unknown }).authToken;
  return typeof token === "string" && token ? token : undefined;
}

function makeBase(storage: FileStorage) {
  // LINE's extra-encrypted gateway (/enc) answers empty 404s since 2026-11-18, so use the plain
  // path, which is still HTTPS: https://github.com/evex-dev/linejs/issues/280
  const base = new BaseClient({ device: "ANDROIDSECONDARY", storage, legy: { encrypted: false } });
  // FileStorage does not persist the access token itself. Must be registered before login.
  base.on("update:authtoken", (token) => {
    storage.set("authToken", token).catch((e) => log(`! token save failed ${errText(e)}`));
  });
  return base;
}

function loadCursor(): Cursor | undefined {
  if (!existsSync(CURSOR)) return undefined;
  const raw = JSON.parse(readFileSync(CURSOR, "utf-8")) as Record<string, string>;
  const out: Cursor = {};
  for (const k of ["revision", "globalRev", "individualRev"] as const) {
    const v = raw[k];
    if (v !== undefined) out[k] = Number.isSafeInteger(Number(v)) ? Number(v) : BigInt(v);
  }
  return out;
}

function saveCursor(c: Cursor) {
  writeFileSync(`${CURSOR}.tmp`, toJson({ revision: String(c.revision ?? 0), globalRev: String(c.globalRev ?? 0), individualRev: String(c.individualRev ?? 0) }), { mode: 0o600 });
  renameSync(`${CURSOR}.tmp`, CURSOR);
}

// ---------- login ----------
const removeQr = () => { if (existsSync(QR_PNG)) unlinkSync(QR_PNG); };

async function login() {
  if (savedToken() && !flags.has("--force")) throw new Error("A session already exists. Use `run`, or `login --force` to log in again");
  const storage = openStorage();
  const previousMid = await storage.get("mid");
  const base = makeBase(storage);
  base.on("qrcall", (url) => {
    void (async () => {
      await QRCode.toFile(QR_PNG, url, { width: 512 });
      console.log(await QRCode.toString(url, { type: "terminal", small: true }));
      console.log(`Scan with LINE (spare account) on your phone, or open ${QR_PNG}`);
    })().catch((e) => log(`! QR render failed ${errText(e)}`));
  });
  base.on("pincall", (pin) => console.log(`\n  PIN: ${pin}  (enter it on your phone)\n`));
  process.on("SIGINT", () => { removeQr(); process.exit(130); });
  try {
    await base.loginProcess.login({ qr: true }); // one attempt only: no loop, no retry
    const mid = base.profile?.mid ?? "";
    if (previousMid && previousMid !== mid && existsSync(CURSOR)) unlinkSync(CURSOR);
    await storage.set("mid", mid);
    if (!savedToken()) throw new Error("Login succeeded but the token could not be saved");
    log(`login ok mid=${mask(mid)} session=${SESSION}`);
  } finally {
    removeQr();
  }
}

// ---------- run ----------
async function run() {
  const token = savedToken();
  if (!token) throw new Error(`No session found (${SESSION}). Run \`node spike/line-spike.ts login\` first`);
  const storage = openStorage();
  const base = makeBase(storage);
  base.authToken = token;
  try {
    await base.loginProcess.ready(); // getProfile(): validates the token. Never falls back to QR.
  } catch (e) {
    throw new Error(`${isAuthError(e) ? "session no longer valid (auth failure), run `login --force`" : "could not connect to LINE (possibly a network problem)"} — ${errText(e)}`);
  }
  const myMid = base.profile?.mid ?? "";
  const client = new Client(base);
  log(`resumed with saved token, me=${mask(myMid)}`);

  const names = new Map<string, string>();
  const lastIn = new Map<string, string>(); // chat mid -> last received message id
  const e2eeSeen = new Map<string, boolean>(); // chat mid -> was the last message encrypted
  const seenSends = new Map<string, number>(); // SEND_MESSAGE echo id -> arrival time
  const awaitingEcho = new Map<string, number>(); // message id -> send resolved time
  let listed: ChatEntry[] = [];
  let lastMedia: Message | undefined;
  let uploadedOid: string | undefined; // object id of the latest OBS upload, "" if LINE returned none
  let ops = 0, catchUp = 0, reconnects = 0, errors = 0, syncs = 0;
  let lastPing = 0, lastSync = 0;
  const lastErrorAt = new Map<string, number>();

  // ----- library log: may contain secrets, so only type names / specific safe fields -----
  base.on("log", ({ type, data }) => {
    const t = String(type);
    // Some type strings embed raw packet hex after "raw:", so cut before printing.
    if (DEBUG) log(`[debug] ${redact((t.split(/raw:|extra data/)[0] ?? "").replace(/[0-9a-f]{12,}/gi, "…"))}`);
    if (t.includes("receives ping frame")) lastPing = Date.now();
    else if (t.includes("CONN died")) { reconnects++; log("! push connection closed, library will reconnect in 4s"); }
    else if (t.includes("sync error:")) log("!! push sync returned an error: the library stops requesting ops here. Restart `run`.");
    else if (t === "Obs.uploadObjectForServiceResponse") uploadedOid = (data as { objId?: string }).objId ?? "";
    else if (t === "sync_result") {
      lastSync = Date.now();
      const res = (data as { res?: { success?: { fullSyncResponse?: { reasons?: unknown; nextRevision?: unknown }; operationResponse?: { operations?: unknown[] } } } }).res?.success;
      const full = res?.fullSyncResponse;
      if (syncs++ === 0 || full?.nextRevision) {
        log(`sync #${syncs}: ops=${res?.operationResponse?.operations?.length ?? 0} fullSync=${full ? toJson({ reasons: full.reasons, nextRevision: full.nextRevision }) : "no"}`);
      }
    } else if (t.includes("LegyPusherError") || t.includes("noop failed") || t.includes("parse error")) {
      errors++;
      const msg = `${t.split(":")[0]} ${errText((data as { error?: unknown } | undefined)?.error ?? "")}`;
      if (Date.now() - (lastErrorAt.get(msg) ?? 0) > 30_000) { lastErrorAt.set(msg, Date.now()); log(`! ${msg}`); }
    }
  });

  // ----- cursor -----
  const saved = loadCursor();
  if (saved) {
    base.poll.sync.talk = { ...saved };
    log(`restored cursor ${toJson(saved)}`);
  } else log("no saved cursor (first run): sync starts at revision 0, watch the sync #1 line");
  let cursor: Cursor = { ...(saved ?? {}) };
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (fn: () => Promise<void> | void) => { queue = queue.then(fn).catch((e) => log(`! handler ${errText(e)}`)); };
  if (!saved) {
    // Save a baseline even if revision 0 replays nothing, so a later restart can catch up.
    base.on("update:syncdata", (sync) => {
      setTimeout(() => enqueue(() => {
        if (existsSync(CURSOR) || !sync.talk.revision) return;
        cursor = { ...sync.talk };
        saveCursor(cursor);
        log(`baseline cursor saved ${toJson(cursor)}`);
      }), 1000);
    });
  }

  // ----- incoming ops -----
  async function handleOp(op: Operation) {
    ops++;
    if (Number(op.createdTime) < startedAt) catchUp++;
    const type = String(op.type);
    if ((type === "SEND_MESSAGE" || type === "RECEIVE_MESSAGE") && op.message) {
      const raw = op.message;
      const out = type === "SEND_MESSAGE";
      const chat = raw.to.startsWith("u") && !out ? raw.from : raw.to;
      const kind = chat.startsWith("c") ? "group" : chat.startsWith("r") ? "room" : "1:1";
      const contentType = String(raw.contentType ?? "NONE");
      const e2ee = Boolean(raw.chunks?.length || raw.contentMetadata?.e2eeVersion);
      // Work on a copy: decrypt mutates, and Client also decrypts the same object.
      const msg = {
        ...raw,
        contentType: raw.contentType ?? "NONE",
        contentMetadata: { ...raw.contentMetadata },
        toType: raw.toType ?? (kind === "group" ? "GROUP" : kind === "room" ? "ROOM" : "USER"),
      } as Message;
      let decrypt = "n/a";
      if (msg.chunks?.length) {
        try {
          if (contentType === "NONE" || contentType === "LOCATION") await base.e2ee.decryptE2EEMessage(msg);
          else await base.e2ee.decryptE2EEDataMessage(msg); // checks the media key only
          decrypt = "ok";
        } catch (e) {
          decrypt = `FAILED(${errText(e)})`;
        }
      }
      e2eeSeen.set(chat, e2ee);
      if (!out) lastIn.set(chat, raw.id);
      if (!out && ["IMAGE", "VIDEO", "AUDIO", "FILE"].includes(contentType)) lastMedia = { ...msg };
      const text = SHOW_TEXT && msg.text ? ` text=${JSON.stringify(msg.text)}` : "";
      log(`${type} ${out ? "out" : "in"} ${kind} chat=${mask(chat)} from=${mask(raw.from)} id=${short(raw.id)} ct=${contentType} e2ee=${e2ee ? "yes" : "no"} decrypt=${decrypt} related=${raw.relatedMessageId ? short(raw.relatedMessageId) : "no"}${text}`);
    } else if (DEBUG) log(`op ${type}`);
    cursor = { revision: op.revision, globalRev: base.poll.sync.talk.globalRev, individualRev: base.poll.sync.talk.individualRev };
    saveCursor(cursor);
  }

  client.on("event", (op) => {
    // Echo timing is recorded here, synchronously, not in the serialized queue.
    const id = String(op.type) === "SEND_MESSAGE" ? op.message?.id : undefined;
    if (id) {
      seenSends.set(id, Date.now());
      const resolved = awaitingEcho.get(id);
      if (resolved !== undefined) {
        awaitingEcho.delete(id);
        log(`echo for id=${id}: same id, arrived AFTER send resolved (+${Date.now() - resolved}ms)`);
      }
    }
    enqueue(() => handleOp(op));
  });

  // ----- sending -----
  function reportSent(id: string, how: string) {
    const now = Date.now();
    log(`sent id=${id} route=${how}`);
    const echo = seenSends.get(id);
    if (echo !== undefined) return log(`echo for id=${id}: same id, arrived BEFORE send resolved (-${now - echo}ms)`);
    awaitingEcho.set(id, now);
    setTimeout(() => {
      if (awaitingEcho.delete(id)) log(`! no SEND_MESSAGE echo with id=${id} after 30s`);
    }, 30_000).unref();
  }

  async function routeFor(mid: string): Promise<Route> {
    const seen = e2eeSeen.get(mid);
    if (seen !== undefined) return seen ? "e2ee" : "plain";
    if (mid.startsWith("u")) return (await base.talk.negotiateE2EEPublicKey({ mid })).specVersion === -1 ? "plain" : "e2ee";
    try {
      await base.talk.getLastE2EEGroupSharedKey({ keyVersion: 2, chatMid: mid });
      return "e2ee";
    } catch (e) {
      if (errText(e).includes("NOT_FOUND")) return "plain";
      throw e;
    }
  }

  async function sendText(mid: string, text: string, relatedMessageId?: string) {
    const route = await routeFor(mid);
    // e2ee undefined = the library sends plain first and retries encrypted if LINE demands it.
    const sent = await base.talk.sendMessage({ to: mid, text, relatedMessageId, e2ee: route === "e2ee" ? true : undefined });
    reportSent(sent.id, `${route} (server message ${sent.chunks?.length ? "has" : "has no"} E2EE chunks)`);
  }

  async function sendMedia(mid: string, type: "image" | "file", arg: string) {
    const forced = /\s+(plain|e2ee)$/.exec(arg)?.[1] as Route | undefined;
    const path = arg.replace(/\s+(plain|e2ee)$/, "").replace(/^["']|["']$/g, "");
    const mime = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".pdf": "application/pdf", ".txt": "text/plain" }[extname(path).toLowerCase()];
    const data = new Blob([new Uint8Array(await readFile(path))], { type: mime ?? "application/octet-stream" });
    // E2EE OBS upload only accepts user (u) and group (c) mids.
    const route = mid.startsWith("r") ? "plain" : (forced ?? (await routeFor(mid)));
    log(`uploading ${type} (${data.size} bytes) route=${route}${forced ? " (forced)" : ""}`);
    if (route === "e2ee") {
      uploadedOid = undefined;
      const sent = await base.obs.uploadMediaByE2EE({ data, oType: type, to: mid, filename: basename(path) });
      reportSent(sent.id, `e2ee media, upload OID ${uploadedOid ? "present" : "EMPTY (upload failed)"}, OID in send response ${sent.contentMetadata?.OID ? "present" : "absent"}`);
    } else {
      const { objId } = await base.obs.uploadObjTalk(mid, type, data, undefined, basename(path));
      if (!objId) throw new Error("plain upload returned no object id (the library does not check HTTP status)");
      reportSent(objId, "plain OBS upload (returned id is the object id)");
    }
  }

  async function saveLast() {
    if (!lastMedia) return log("no media received yet in this run");
    let file: File | null;
    const url = lastMedia.contentMetadata.DOWNLOAD_URL;
    if (url) {
      const res = await base.fetch(url);
      if (!res.ok) throw new Error(`download HTTP ${res.status}`);
      file = new File([await res.blob()], "download.bin");
    } else if (lastMedia.chunks?.length) file = await base.obs.downloadMediaByE2EE(lastMedia);
    else file = await base.obs.downloadMessageData({ messageId: lastMedia.id });
    if (!file) throw new Error("download returned nothing");
    const named = file.name && file.name !== "undefined" ? file.name : String(lastMedia.contentType) === "IMAGE" ? "image.jpg" : "media.bin";
    const safe = basename(named).replace(/[^\p{L}\p{M}\p{N}._ -]/gu, "_").slice(-80);
    const target = join(DATA, `${Date.now()}-${safe}`);
    await writeFile(target, new Uint8Array(await file.arrayBuffer()), { mode: 0o600 });
    log(`saved ${file.size} bytes -> ${target} (${lastMedia.chunks?.length ? "e2ee" : "plain"})`);
  }

  // ----- chat list and mute state -----
  async function listChats() {
    const groups = await client.fetchJoinedChats();
    const { userFriendMids = [] } = await base.relation.getUserFriendIds({ request: { blockStatus: "ALL" } });
    const contacts = new Map<string, Contact>();
    for (let i = 0; i < userFriendMids.length; i += 100) {
      const mids = userFriendMids.slice(i, i + 100);
      try {
        for (const [mid, entry] of Object.entries((await base.talk.getContactsV2({ mids })).contacts ?? {})) contacts.set(mid, entry.contact);
      } catch (e) {
        log(`! getContactsV2 ${errText(e)}, trying getContacts`);
        for (const c of await base.talk.getContacts({ mids })) contacts.set(c.mid, c);
      }
    }
    // Second source for mute, to compare against the two fields in the design doc.
    const all = [...groups.map((g) => g.mid), ...contacts.keys()];
    const notify = new Map<string, boolean>();
    try {
      // Group mids are refused here (ILLEGAL_ARGUMENT); groups have Chat.notificationDisabled.
      const users = all.filter((mid) => mid.startsWith("u"));
      for (let i = 0; i < users.length; i += 100) {
        const res = await base.talk.getNotificationSettings({ request: { chatMids: users.slice(i, i + 100), syncReason: "INTERNAL" } });
        for (const [mid, entry] of Object.entries(res.notificationSettingEntries ?? {})) notify.set(mid, Boolean(entry.notificationSetting?.mute));
      }
    } catch (e) {
      log(`! getNotificationSettings ${errText(e)}`);
    }
    const entries: ChatEntry[] = groups.map((g) => ({
      mid: g.mid,
      name: g.name,
      mute: `muted=${g.raw.notificationDisabled} (Chat.notificationDisabled) notifSetting=${notify.get(g.mid) ?? "?"}`,
    }));
    for (const [mid, c] of contacts) {
      // ContactSetting bit 1 = CONTACT_SETTING_NOTIFICATION_DISABLE
      const settings = BigInt(c.settings ?? 0);
      entries.push({ mid, name: c.displayNameOverridden || c.displayName, mute: `muted=${(settings & 1n) === 1n} (Contact.settings=${settings}) notifSetting=${notify.get(mid) ?? "?"}` });
    }
    for (const e of entries) names.set(e.mid, e.name);
    const recent = [...lastIn.keys()].reverse();
    for (const mid of recent) if (!names.has(mid)) entries.push({ mid, name: "(not in friend/group list)", mute: "muted=?" });
    const rank = (mid: string) => (recent.includes(mid) ? recent.indexOf(mid) : recent.length);
    listed = entries.sort((a, b) => rank(a.mid) - rank(b.mid));
    listed.forEach((c, i) => console.log(`${String(i + 1).padStart(3)}  ${c.mid.startsWith("u") ? "1:1  " : c.mid.startsWith("c") ? "group" : "room "} ${mask(c.mid)}  ${c.name}  ${c.mute}`));
  }

  // ----- shutdown -----
  const abort = new AbortController();
  let stopping = false;
  async function quit(code = 0) {
    if (stopping) return;
    stopping = true;
    abort.abort();
    await Promise.race([queue, new Promise((r) => setTimeout(r, 5000))]);
    if (cursor.revision) saveCursor(cursor);
    // FileStorage writes are queued and not atomic: flush them before exiting.
    await storage.set("lastQuit", Date.now()).catch(() => {});
    log(`cursor saved ${toJson(cursor)}, bye`);
    process.exit(code);
  }

  const age = (t: number) => (t ? `${Math.round((Date.now() - t) / 1000)}s ago` : "never");
  const status = () => log(`up=${age(startedAt).replace(" ago", "")} ops=${ops} catchUp=${catchUp} lastPing=${age(lastPing)} lastSync=${age(lastSync)} reconnects=${reconnects} errors=${errors} cursor=${toJson(cursor)}`);

  async function onCommand(line: string) {
    const [, cmd = "", n = "", arg = ""] = /^\s*(\S*)\s*(\S*)\s*(.*?)\s*$/.exec(line) ?? [];
    if (!cmd) return;
    if (cmd === "chats") return listChats();
    if (cmd === "status") return status();
    if (cmd === "save") return saveLast();
    if (cmd === "quit") return quit();
    if (!["send", "reply", "image", "file"].includes(cmd)) return log("commands: chats | send <n> <text> | reply <n> <text> | image <n> <path> [plain|e2ee] | file <n> <path> [plain|e2ee] | save | status | quit");
    const chat = listed[Number(n) - 1];
    if (!chat || !arg) return log("usage: <cmd> <n> <text|path>  (run `chats` first for <n>)");
    // Numbers move when the list is reordered, so never message a chat that is not part of this test.
    if (!lastIn.has(chat.mid)) return log(`! not sent: "${chat.name}" has not messaged this account in this run. Run \`chats\` and check the number`);
    log(`to: ${chat.name}`);
    if (cmd === "send") return sendText(chat.mid, arg);
    if (cmd === "reply") {
      const last = lastIn.get(chat.mid);
      return last ? sendText(chat.mid, arg, last) : log("nothing received from that chat in this run");
    }
    return sendMedia(chat.mid, cmd as "image" | "file", arg);
  }

  client.listen({ talk: true, square: false, signal: abort.signal });

  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "" });
  let commands: Promise<unknown> = Promise.resolve();
  rl.on("line", (line) => {
    commands = commands.then(() => onCommand(line)).catch((e) => log(`! command failed (not retried) ${errText(e)}`));
  });
  rl.on("SIGINT", () => void quit());
  process.on("SIGINT", () => void quit());
  process.on("SIGTERM", () => void quit());

  setTimeout(() => log(`catch-up so far: ${catchUp} of ${ops} ops were created before this process started`), 10_000);
  // The push loop retries forever without surfacing auth errors, so probe the token ourselves.
  setInterval(() => {
    base.talk.getProfile().catch(async (e) => {
      if (!isAuthError(e)) return log(`! health check ${errText(e)}`);
      log(`!! session lost (auth failure): ${errText(e)}; not logging in again automatically`);
      await quit(1);
    });
    if (lastPing && Date.now() - lastPing > 120_000) log(`! no push ping for ${age(lastPing)}: stream may be dead`);
  }, 60_000);
  log("listening. commands: chats | send | reply | image | file | save | status | quit");
}

const HELP = `usage (from line_telegram_bridge/):
  node spike/line-spike.ts login [--force]                QR login once (spare account)
  node spike/line-spike.ts run [--show-text] [--debug]    resume session and listen
  node spike/line-spike.ts help
commands while running:
  chats | send <n> <text> | reply <n> <text> | image <n> <path> [plain|e2ee]
  file <n> <path> [plain|e2ee] | save | status | quit`;

try {
  if (command === "login") {
    await login();
    process.exit(0);
  } else if (command === "run") await run();
  else {
    console.log(HELP);
    if (command !== "help") process.exitCode = 1;
  }
} catch (e) {
  console.error(e instanceof Error && e.name === "Error" ? redact(e.message.replaceAll(DATA, ".data")) : errText(e));
  process.exit(1);
}
