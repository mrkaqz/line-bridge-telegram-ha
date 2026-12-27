import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { SetupBot, Telegram } from "../src/telegram.ts";
import type { TgIncoming } from "../src/telegram-port.ts";
import { fail, fakeBotApi, GROUP, TOKEN, until } from "./telegram-fake.ts";

async function setup(t: TestContext, handler?: (m: TgIncoming) => void) {
  const api = await fakeBotApi(t);
  const got: TgIncoming[] = [];
  const logs: string[] = [];
  const tg = new Telegram({
    token: TOKEN, chatId: GROUP, apiRoot: api.root,
    log: (event, data) => logs.push(`${event} ${JSON.stringify(data ?? {})}`),
    limits: { retryMs: 5, retryMaxMs: 20 },
  });
  tg.onIncoming(handler ?? ((m) => got.push(m)));
  t.after(() => tg.stop());
  tg.start();
  return { api, tg, got, logs };
}

test("A1: asks for messages only, keeps pending updates and confirms after handling", async (t) => {
  const api0 = await fakeBotApi(t);
  api0.push({ text: "sent while down" });
  const got: string[] = [];
  const tg = new Telegram({ token: TOKEN, chatId: GROUP, apiRoot: api0.root });
  tg.onIncoming((m) => got.push(m.text!));
  t.after(() => tg.stop());
  tg.start();
  await until(() => got.length === 1);
  await until(() => api0.unconfirmed().length === 0);
  const first = api0.of("getUpdates")[0]!;
  assert.deepEqual(first.allowed_updates, ["message"]);
  assert.equal(first.offset, undefined);
  assert.equal(api0.of("deleteWebhook").length, 0);
});

test("A1: an update whose handler threw is not confirmed and is delivered again", async (t) => {
  const seen: string[] = [];
  let failures = 3;
  const { api, logs } = await setup(t, (m) => {
    seen.push(m.text!);
    if (m.text === "b" && failures-- > 0) throw new Error("disk full");
  });
  api.push({ text: "a" });
  api.push({ text: "b" });
  api.push({ text: "c" });
  await until(() => seen.includes("c"));
  assert.deepEqual(seen, ["a", "b", "b", "b", "b", "c"]);
  assert.ok(logs.some((l) => l.startsWith("tg_update_failed")));
});

test("A1: polling survives network errors, 5xx, 429 and 409", async (t) => {
  const api = await fakeBotApi(t);
  api.script.getUpdates = [
    "drop", fail(502, "Bad Gateway"), fail(429, "Too Many Requests", 0), fail(409, "Conflict: other poller"),
  ];
  api.push({ text: "still here" });
  const got: string[] = [];
  const logs: string[] = [];
  const tg = new Telegram({
    token: TOKEN, chatId: GROUP, apiRoot: api.root, limits: { retryMs: 5, retryMaxMs: 20 },
    log: (event) => logs.push(event),
  });
  tg.onIncoming((m) => got.push(m.text!));
  t.after(() => tg.stop());
  tg.start();
  await until(() => got.length === 1);
  assert.ok(logs.includes("tg_poll_conflict"));
});

test("A2: topic id only for topic messages, the topic-root quirk is not a reply", async (t) => {
  const { api, got } = await setup(t);
  const root = { message_id: 7, forum_topic_created: { name: "x", icon_color: 0 } };
  api.push({ text: "plain in topic", is_topic_message: true, message_thread_id: 7, reply_to_message: root });
  api.push({ text: "root without marker", is_topic_message: true, message_thread_id: 7, reply_to_message: { message_id: 7 } });
  api.push({ text: "real reply", is_topic_message: true, message_thread_id: 7, reply_to_message: { message_id: 9 } });
  api.push({ text: "general reply thread", message_thread_id: 3, reply_to_message: { message_id: 3 } });
  await until(() => got.length === 4);
  assert.deepEqual(got.map((m) => [m.topicId, m.replyToMessageId]), [[7, undefined], [7, undefined], [7, 9], [null, 3]]);
  assert.deepEqual([got[0]!.chatId, got[0]!.fromId], [GROUP, 42]);
});

test("A2: service messages and bots are dropped, and confirmed", async (t) => {
  const { api, got } = await setup(t);
  for (const service of [
    { forum_topic_created: {} }, { forum_topic_edited: {} }, { forum_topic_closed: {} },
    { general_forum_topic_hidden: {} }, { pinned_message: {} }, { new_chat_members: [] },
    { left_chat_member: {} }, { new_chat_title: "t" }, { message_auto_delete_timer_changed: {} },
    { video_chat_started: {} }, { boost_added: {} },
  ]) api.push(service);
  api.push({ text: "from a bot", from: { id: 5, is_bot: true, first_name: "b" } });
  api.push({ text: "real" });
  await until(() => got.length > 0 && api.unconfirmed().length === 0);
  assert.deepEqual(got.map((m) => m.text), ["real"]);
});

test("A3: every supported file kind, with names and types when Telegram gives none", async (t) => {
  const { api, got } = await setup(t);
  const f = (file_id: string, extra = {}) => ({ file_id, file_unique_id: `u${file_id}`, file_size: 5, ...extra });
  api.push({ photo: [f("small", { width: 90, height: 90 }), f("big", { width: 800, height: 600 })], caption: "c" });
  api.push({ video: f("v") });
  api.push({ audio: f("a", { file_name: "song.flac", mime_type: "audio/flac" }) });
  api.push({ voice: f("o") });
  api.push({ video_note: f("n") });
  api.push({ animation: f("g"), document: f("g-doc") });
  api.push({ document: f("d", { mime_type: "application/pdf" }) });
  api.push({ document: f("e", { file_name: "../a;b\"\n.txt" }) });
  api.push({ sticker: f("s", { emoji: "🎉" }) });
  api.push({ sticker: f("s2") });
  api.push({ location: { latitude: 1, longitude: 2 } });
  api.push({ poll: {} });
  await until(() => got.length === 12);
  assert.deepEqual(got.slice(0, 8).map((m) => [m.file!.id, m.file!.name, m.file!.mime, m.file!.type, m.file!.size]), [
    ["big", "photo_ubig.jpg", "image/jpeg", "image", 5],
    ["v", "video_uv.mp4", "video/mp4", "video", 5],
    ["a", "song.flac", "audio/flac", "audio", 5],
    ["o", "voice_uo.ogg", "audio/ogg", "audio", 5],
    ["n", "video_note_un.mp4", "video/mp4", "video", 5],
    ["g", "animation_ug.mp4", "video/mp4", "video", 5],
    ["d", "file_ud.pdf", "application/pdf", "file", 5],
    ["e", ".._a_b__.txt", "application/octet-stream", "file", 5],
  ]);
  assert.equal(got[0]!.caption, "c");
  assert.deepEqual(got.slice(8, 10).map((m) => [m.stickerEmoji, m.file]), [["🎉", undefined], ["🙂", undefined]]);
  for (const m of got.slice(10)) assert.deepEqual([m.text, m.caption, m.file, m.stickerEmoji], Array(4).fill(undefined));
  assert.equal(api.calls.filter((c) => c.method !== "getUpdates").length, 0, "no work on incoming messages");
});

test("A8: stop during a long poll is prompt and confirms nothing unhandled", async (t) => {
  const { api, tg, got } = await setup(t);
  await until(() => api.of("getUpdates").length === 1);
  const started = Date.now();
  await tg.stop();
  assert.ok(Date.now() - started < 1000);
  const polls = api.of("getUpdates").length;
  api.push({ text: "after stop" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(api.of("getUpdates").length, polls);
  assert.equal(got.length, 0);
  assert.equal(api.unconfirmed().length, 1);
});

test("A8: stop while a handler keeps failing leaves the update unconfirmed", async (t) => {
  let tries = 0;
  const { api, tg } = await setup(t, () => {
    tries++;
    throw new Error("disk full");
  });
  api.push({ text: "a" });
  await until(() => tries > 1);
  await tg.stop();
  assert.equal(api.unconfirmed().length, 1);
});

test("setup mode: /id is answered in that chat and topic with both ids, all else ignored", async (t) => {
  const api = await fakeBotApi(t);
  const bot = new SetupBot({ token: TOKEN, apiRoot: api.root });
  t.after(() => bot.stop());
  bot.start();
  api.push({ text: "hello" });
  api.push({ text: "/status" });
  api.push({ text: "/id", from: { id: 5, is_bot: true, first_name: "b" } });
  api.push({ text: "/id@my_bot", chat: { id: -777, type: "supergroup" }, is_topic_message: true, message_thread_id: 12 });
  await until(() => api.of("sendMessage").length === 1 && api.unconfirmed().length === 0);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const [reply, ...rest] = api.of("sendMessage");
  assert.equal(rest.length, 0);
  assert.equal(reply!.chat_id, -777);
  assert.equal(reply!.message_thread_id, 12);
  assert.match(reply!.text, /^owner_id: 42\nchat_id: -777\n.*then restart the app/s);
  assert.equal(api.calls.some((c) => c.method !== "getUpdates" && c.method !== "sendMessage"), false);
});
