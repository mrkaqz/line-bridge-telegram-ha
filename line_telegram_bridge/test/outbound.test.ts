import assert from "node:assert/strict";
import { test } from "node:test";
import { LineRejectedError, LineSessionError } from "../src/line/port.ts";
import { CHAT_ID, flush, Gate, OWNER_ID, setup } from "./fakes.ts";

const file = { id: "F", name: "a.jpg", mime: "image/jpeg", size: 10, type: "image" as const };

test("rule 9: only the owner in the configured group is accepted and stored", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  w.tg.say(topic, { text: "x", fromId: OWNER_ID + 1 });
  w.tg.say(topic, { text: "x", chatId: CHAT_ID + 1 });
  w.tg.say(topic, { text: "/off", fromId: 1 });
  await flush();
  assert.equal(w.line.of("sendText").length, 0);
  assert.equal(w.store.counts().queued, 0);
  assert.equal(w.store.chat("u1")!.override, null);
});

test("rule 9: stored before the handler returns, and a redelivered update is sent once", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  const message = w.tg.say(topic, "hi");
  assert.equal(w.store.counts().queued, 1);
  w.tg.handler(message);
  await flush();
  w.tg.handler(message);
  await flush();
  assert.equal(w.line.of("sendText").length, 1);
});

test("rule 9: media with caption is media then text; order per chat; stickers as emoji", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  const gate = new Gate<{ messageId: string }>();
  w.line.hooks.sendMedia = () => gate.promise;
  w.tg.say(topic, { file, caption: "look" });
  w.tg.say(topic, { stickerEmoji: "🎉", file: { ...file, type: "file" } });
  await flush();
  assert.equal(w.line.of("sendText").length, 0);
  gate.resolve({ messageId: "p1" });
  await flush();
  assert.deepEqual(w.line.of("sendText").map((a) => a[1]), ["look", "🎉"]);
  assert.equal(w.line.of("sendMedia").length, 1);
  assert.equal(w.line.of("sendMedia")[0]![1].type, "image");
});

test("rule 9: a Telegram reply targets the LINE id, the last one for a merged message", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  w.tg.fail.sendText = [new Error("net")];
  w.line.emit("u1", "a");
  await flush();
  const last = w.line.emit("u1", "b");
  await w.clock.advance(1000);
  w.tg.say(topic, { text: "re", replyToMessageId: w.tg.sent.at(-1)!.id });
  await flush();
  assert.deepEqual(w.line.of("sendText")[0]![2], { replyTo: last });
});

test("rule 9: General text gets a hint, an unknown topic a notice, nothing is sent", async (t) => {
  const w = setup(t);
  await w.startWithTopic();
  w.tg.say(null, "hello");
  w.tg.say(999, "hello");
  await flush();
  assert.match(w.tg.texts(null).at(-1)!, /in a chat topic.*\/new/);
  assert.match(w.tg.texts(999).at(-1)!, /not linked/);
  assert.equal(w.line.of("sendText").length, 0);
});

test("rule 7: oversize Telegram files are refused before and after download", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  w.tg.say(topic, { file: { ...file, size: 20 * 1024 * 1024 + 1 } });
  await flush();
  assert.equal(w.tg.of("downloadFile").length, 0);
  w.tg.hooks.downloadFile = () => new Uint8Array(20 * 1024 * 1024 + 1);
  w.tg.say(topic, { file: { ...file, size: 0 } });
  await flush();
  assert.equal(w.line.of("sendMedia").length, 0);
  assert.equal(w.tg.texts(topic).filter((s) => s.includes("20 MB")).length, 2);
});

for (const [name, error, wording, state] of [
  ["rejected", new LineRejectedError(), /^❌ Not sent: LINE refused/, "failed"],
  ["session", new LineSessionError(), /\/login/, "failed"],
  ["unknown", new Error("timeout"), /Not sure whether/, "uncertain"],
] as const) {
  test(`rule 10: ${name} error gives one notice replying to the message and no resend`, async (t) => {
    const w = setup(t);
    const topic = await w.startWithTopic();
    w.line.fail.sendText = [error];
    const message = w.tg.say(topic, "hi");
    await w.clock.advance(600_000);
    await w.stop();
    await w.start();
    assert.equal(w.line.of("sendText").length, 1);
    const notices = w.tg.sent.filter((s) => wording.test(s.text!));
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.replyTo, message.messageId);
    assert.equal(w.store.counts().uncertain, state === "uncertain" ? 1 : 0);
    assert.equal(w.store.counts().queued, 0);
  });
}

test("rule 10: a Telegram download error is a definite failure", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  w.tg.fail.downloadFile = [new Error("net")];
  w.tg.say(topic, { file });
  await w.clock.advance(60_000);
  assert.equal(w.line.of("sendMedia").length, 0);
  assert.match(w.tg.texts(topic).at(-1)!, /Not sent/);
  assert.equal(w.store.counts().uncertain, 0);
});

test("rule 10: after a restart 'sending' is uncertain and 'queued' is sent", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  w.line.hooks.sendText = () => new Gate().promise;
  const first = w.tg.say(topic, "in flight");
  w.tg.say(topic, "waiting");
  await flush();
  await w.stop();
  w.line.hooks.sendText = undefined;
  await w.start();
  assert.deepEqual(w.line.of("sendText").map((a) => a[1]), ["in flight", "waiting"]);
  const notice = w.tg.sent.find((s) => s.text!.includes("Not sure whether"))!;
  assert.equal(notice.replyTo, first.messageId);
  assert.equal(w.store.counts().uncertain, 1);
});

test("rule 10: a notice that fails is retried, even across a restart", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  w.line.fail.sendText = [new Error("timeout")];
  w.tg.fail.sendText = [new Error("net"), new Error("net")];
  w.tg.say(topic, "hi");
  await w.clock.advance(1000);
  await w.stop();
  await w.start();
  assert.equal(w.tg.sent.filter((s) => s.text!.includes("Not sure whether")).length, 1);
});

for (const order of ["echo before the send resolves", "echo after the send resolves"]) {
  test(`rule 11: ${order} is suppressed; a real phone message appears once`, async (t) => {
    const w = setup(t);
    const topic = await w.startWithTopic();
    const gate = new Gate<{ messageId: string }>();
    w.line.hooks.sendText = () => gate.promise;
    const message = w.tg.say(topic, "from telegram");
    await flush();
    const echo = () => w.line.emit("u1", "from telegram", { isOwn: true, messageId: "E1" });
    w.line.emit("u1", "from phone", { isOwn: true });
    if (order.includes("before")) echo();
    await flush();
    assert.equal(w.tg.sent.length, 1, "own messages are held while sending");
    gate.resolve({ messageId: "E1" });
    await flush();
    if (order.includes("after")) echo();
    await flush();
    assert.deepEqual(w.tg.texts(topic).slice(1), ["You (from LINE): from phone"]);
    assert.equal(w.store.counts().pending, 0);
    assert.equal(w.store.tgIdForLine("u1", "E1"), message.messageId);
  });
}

test("rule 11: after an uncertain outcome the own message is shown", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  const gate = new Gate<never>();
  w.line.hooks.sendText = () => gate.promise;
  w.tg.say(topic, "maybe");
  await flush();
  w.line.emit("u1", "maybe", { isOwn: true });
  await flush();
  gate.reject(new Error("timeout"));
  await flush();
  assert.ok(w.tg.texts(topic).includes("You (from LINE): maybe"));
});
