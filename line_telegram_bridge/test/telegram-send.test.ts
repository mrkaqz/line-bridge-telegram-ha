import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { inspect } from "node:util";
import { Telegram } from "../src/telegram.ts";
import type { Limits } from "../src/telegram.ts";
import { TelegramPermanentError, TelegramTopicGoneError } from "../src/telegram-port.ts";
import type { TgMedia } from "../src/telegram-port.ts";
import { fail, fakeBotApi, GROUP, TOKEN, until } from "./telegram-fake.ts";

async function setup(t: TestContext, limits: Partial<Limits> = {}) {
  const api = await fakeBotApi(t);
  const logs: string[] = [];
  const tg = new Telegram({
    token: TOKEN, chatId: GROUP, apiRoot: api.root,
    log: (event, data) => logs.push(`${event} ${JSON.stringify(data ?? {})}`),
    limits: { gapMs: 0, perWindow: 1000, ...limits },
  });
  t.after(() => tg.stop());
  return { api, tg, logs };
}

const media = (type: TgMedia["type"], size = 3, filename = "a.bin"): TgMedia => ({
  type, bytes: new Uint8Array(size), filename, mime: "application/octet-stream",
});

const kind = async (call: Promise<unknown>) => {
  try {
    await call;
    return "ok";
  } catch (error) {
    return (error as Error).constructor.name;
  }
};

test("A4: plain text, no parse mode or previews, reply allowed to be missing", async (t) => {
  const { api, tg } = await setup(t);
  const id = await tg.sendText(7, "<b>*hi*_", { replyTo: 3 });
  await tg.sendText(null, "general");
  assert.ok(id > 0);
  const [topic, general] = api.of("sendMessage");
  assert.deepEqual(topic, {
    chat_id: GROUP, message_thread_id: 7, text: "<b>*hi*_", link_preview_options: { is_disabled: true },
    reply_parameters: { message_id: 3, allow_sending_without_reply: true },
  });
  assert.deepEqual(general, { chat_id: GROUP, text: "general", link_preview_options: { is_disabled: true } });
});

test("A4: media by type, QR as photo, topics and member count", async (t) => {
  const { api, tg } = await setup(t);
  await tg.sendMedia(7, media("image", 3, "ภาพ.jpg"), "Nok", { replyTo: 3 });
  await tg.sendMedia(7, media("video"), "");
  await tg.sendMedia(7, media("audio"), "");
  await tg.sendMedia(7, media("file", 3, "a;b\"c.txt"), "");
  await tg.sendQr(new Uint8Array([1]));
  assert.ok((await tg.createTopic("name")) > 0);
  assert.equal(await tg.memberCount(), 2);
  assert.deepEqual(api.calls.map((c) => c.method), [
    "sendPhoto", "sendVideo", "sendAudio", "sendDocument", "sendPhoto", "createForumTopic", "getChatMemberCount",
  ]);
  const photo = api.of("sendPhoto")[0]!;
  assert.equal(photo.caption, "Nok");
  assert.equal(photo.message_thread_id, "7");
  assert.equal(photo.filename, "ภาพ.jpg");
  assert.match(photo.reply_parameters, /"allow_sending_without_reply":true/);
  assert.equal(api.of("sendDocument")[0]!.filename, "a_b_c.txt");
  assert.equal(api.of("sendVideo")[0]!.caption, undefined);
  assert.equal(api.of("sendPhoto")[1]!.message_thread_id, undefined);
});

test("A4: a photo over 10 MB or refused by Telegram goes as a document, once", async (t) => {
  const { api, tg } = await setup(t);
  await tg.sendMedia(7, media("image", 10 * 1024 * 1024 + 1), "");
  assert.deepEqual(api.calls.map((c) => c.method), ["sendDocument"]);
  for (const reason of ["PHOTO_INVALID_DIMENSIONS", "IMAGE_PROCESS_FAILED"]) {
    api.calls.length = 0;
    api.script.sendPhoto = [fail(400, `Bad Request: ${reason}`)];
    await tg.sendMedia(7, media("image"), "cap");
    assert.deepEqual(api.calls.map((c) => c.method), ["sendPhoto", "sendDocument"]);
    assert.equal(api.of("sendDocument")[0]!.caption, "cap");
  }
});

test("A4: no document fallback when the photo may already have been sent", async (t) => {
  const { api, tg } = await setup(t, { mediaMs: 100 });
  for (const reply of ["drop", "hang", fail(500, "Internal Server Error")] as const) {
    api.calls.length = 0;
    api.script.sendPhoto = [reply];
    assert.equal(await kind(tg.sendMedia(7, media("image"), "")), "Error");
    assert.deepEqual(api.calls.map((c) => c.method), ["sendPhoto"]);
  }
});

test("A6: errors are mapped by what they mean", async (t) => {
  const { api, tg } = await setup(t);
  const cases: [string, number, string][] = [
    ["TelegramTopicGoneError", 400, "Bad Request: message thread not found"],
    ["TelegramTopicGoneError", 400, "Bad Request: TOPIC_DELETED"],
    ["TelegramPermanentError", 400, "Bad Request: message is too long"],
    ["TelegramPermanentError", 400, "Bad Request: text must be non-empty"],
    ["TelegramPermanentError", 413, "Request Entity Too Large"],
    ["Error", 400, "Bad Request: chat not found"],
    ["Error", 400, "Bad Request: not enough rights to send text messages to the chat"],
    ["Error", 403, "Forbidden: bot was kicked from the supergroup chat"],
    ["Error", 401, "Unauthorized"],
    ["Error", 502, "Bad Gateway"],
    ["Error", 400, "Bad Request: something new"],
  ];
  for (const [expected, code, description] of cases) {
    api.script.sendMessage = [fail(code, description)];
    assert.equal(await kind(tg.sendText(7, description)), expected, description);
  }
  api.script.sendMessage = ["drop"];
  assert.equal(await kind(tg.sendText(7, "x")), "Error");
});

test("A6: an unknown 400 is retried, then given up so it cannot block a chat for ever", async (t) => {
  const { api, tg, logs } = await setup(t);
  const results: string[] = [];
  for (let i = 0; i < 10; i++) {
    api.script.sendMessage = [fail(400, "Bad Request: something new")];
    results.push(await kind(tg.sendText(7, "same")));
  }
  assert.deepEqual(results, [...Array(9).fill("Error"), "TelegramPermanentError"]);
  assert.ok(logs.some((l) => l.startsWith("tg_unknown_400")));
});

test("A6: an unknown-looking group problem is never blamed on the message", async (t) => {
  const { api, tg } = await setup(t);
  for (let i = 0; i < 15; i++) {
    api.script.sendMessage = [fail(400, "Bad Request: chat not found")];
    assert.equal(await kind(tg.sendText(7, "same")), "Error");
  }
});

test("A6: createTopic is permanent only when the group is not set up for topics", async (t) => {
  const { api, tg } = await setup(t);
  for (const [expected, code, description] of [
    ["TelegramPermanentError", 400, "Bad Request: not enough rights to create a topic"],
    ["TelegramPermanentError", 400, "Bad Request: the chat is not a forum"],
    ["TelegramPermanentError", 400, "Bad Request: CHAT_ADMIN_REQUIRED"],
    ["Error", 400, "Bad Request: chat not found"],
    ["Error", 403, "Forbidden: bot was kicked from the supergroup chat"],
    ["Error", 500, "Internal Server Error"],
  ] as const) {
    api.script.createForumTopic = [fail(code, description)];
    assert.equal(await kind(tg.createTopic("n")), expected, description);
  }
});

test("A6: a closed topic is reopened and the message sent", async (t) => {
  const { api, tg } = await setup(t);
  api.script.sendMessage = [fail(400, "Bad Request: TOPIC_CLOSED")];
  await tg.sendText(7, "x");
  assert.deepEqual(api.calls.map((c) => c.method), ["sendMessage", "reopenForumTopic", "sendMessage"]);
  api.calls.length = 0;
  api.script.sendMessage = [fail(400, "Bad Request: TOPIC_CLOSED")];
  api.script.reopenForumTopic = [fail(400, "Bad Request: not enough rights to manage topics")];
  assert.equal(await kind(tg.sendText(7, "x")), "Error", "kept for retry");
});

test("A6: deleting what is already gone is done", async (t) => {
  const { api, tg } = await setup(t);
  api.script.deleteMessage = [fail(400, "Bad Request: message to delete not found")];
  await tg.deleteMessage(5);
  api.script.deleteMessage = [fail(400, "Bad Request: message can't be deleted")];
  assert.equal(await kind(tg.deleteMessage(5)), "TelegramPermanentError");
});

test("A7: downloads a file and stops at 20 MB", async (t) => {
  const { api, tg } = await setup(t);
  api.files["docs/small"] = Buffer.from("hello");
  assert.equal(Buffer.from(await tg.downloadFile("small")).toString(), "hello");
  api.files["docs/edge"] = Buffer.alloc(20 * 1024 * 1024);
  assert.equal((await tg.downloadFile("edge")).length, 20 * 1024 * 1024);
  api.files["docs/big"] = Buffer.alloc(20 * 1024 * 1024 + 1);
  api.script.getFile = [{ ok: true, result: { file_path: "docs/big" } }]; // no size announced
  assert.equal(await kind(tg.downloadFile("big")), "TelegramPermanentError");
  api.script.getFile = [{ ok: true, result: { file_path: "docs/big", file_size: 25_000_000 } }];
  const before = api.urls.filter((u) => u.startsWith("/file/")).length;
  assert.equal(await kind(tg.downloadFile("big")), "TelegramPermanentError");
  assert.equal(api.urls.filter((u) => u.startsWith("/file/")).length, before);
});

test("A7: the 20 MB limit holds while streaming, without a length header", async () => {
  let sent = 0;
  let cancelled = false;
  const body = new ReadableStream({
    pull: (c) => c.enqueue(new Uint8Array(1024 * 1024).fill(sent++ && 0)),
    cancel: () => void (cancelled = true),
  });
  const tg = new Telegram({
    token: TOKEN, chatId: GROUP,
    fetch: (async (url: string) => String(url).includes("/file/")
      ? new Response(body)
      : new Response(JSON.stringify({ ok: true, result: { file_path: "p" } }))) as typeof fetch,
  });
  assert.equal(await kind(tg.downloadFile("f")), "TelegramPermanentError");
  assert.ok(cancelled && sent < 30, `read ${sent} MB`);
  await tg.stop();
});

test("A7: the token is in no error, however it failed, and in no log", async (t) => {
  const { api, tg, logs } = await setup(t, { requestMs: 100, mediaMs: 100 });
  const errors: unknown[] = [];
  const collect = (call: Promise<unknown>) => call.catch((error) => errors.push(error));
  for (const reply of ["drop", "hang", fail(401, "Unauthorized"), fail(400, "Bad Request: message is too long")] as const) {
    api.script.sendMessage = [reply];
    await collect(tg.sendText(7, "private words"));
  }
  api.script.getFile = [{ ok: true, result: { file_path: "docs/missing" } }, "drop"];
  await collect(tg.downloadFile("a"));
  await collect(tg.downloadFile("a"));
  const broken = new Telegram({
    token: TOKEN, chatId: GROUP, apiRoot: api.root,
    fetch: (async (url: string) => {
      throw new Error(`cannot reach ${url}`);
    }) as typeof fetch,
  });
  await collect(broken.sendText(7, "x"));
  await collect(broken.downloadFile("a"));
  await broken.stop();
  // getFile works, then the file request itself fails with the URL in the message.
  const half = new Telegram({
    token: TOKEN, chatId: GROUP,
    fetch: (async (url: string) => {
      if (url.includes("/file/")) throw new Error(`cannot reach ${url}`);
      return new Response(JSON.stringify({ ok: true, result: { file_path: "p" } }));
    }) as typeof fetch,
  });
  await collect(half.downloadFile("a"));
  await half.stop();
  assert.equal(errors.length, 9);
  for (const text of [...errors.map((e) => inspect(e, { depth: 8, showHidden: true })), ...logs]) {
    assert.ok(!text.includes("SECRET") && !text.includes("private words"), text);
  }
});

test("A8: stop settles queued calls with a plain error, and later calls too", async (t) => {
  const { api, tg } = await setup(t, { graceMs: 50 });
  api.script.sendMessage = ["hang"];
  const running = kind(tg.sendText(7, "running"));
  const queued = kind(tg.sendText(7, "queued"));
  await until(() => api.of("sendMessage").length === 1);
  await tg.stop();
  assert.deepEqual(await Promise.all([running, queued, kind(tg.sendText(7, "late"))]), ["Error", "Error", "Error"]);
  assert.equal(api.of("sendMessage").length, 1);
});
