import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { test } from "node:test";
import { LineRejectedError } from "../src/line/port.ts";
import { TelegramPermanentError, TelegramTopicGoneError } from "../src/telegram-port.ts";
import { flush, Gate, setup, T0 } from "./fakes.ts";

const op = (key: string, revision: string, extra = {}) => ({
  key, kind: "message" as const, chatMid: "u1", messageId: key, isOwn: false, createdTime: T0 + 1,
  cursor: { revision, globalRev: "5", individualRev: "7" }, payload: new Uint8Array([1]), ...extra,
});

test("rule 1: op and cursor commit together; a failed insert leaves the cursor alone", (t) => {
  const w = setup(t);
  const store = w.openStore();
  store.acceptOp(op("a", "10"));
  assert.throws(() => store.acceptOp(op("b", "11", { payload: {} as Uint8Array })));
  assert.equal(store.cursor()!.revision, "10");
  assert.equal(store.pendingInbox("u1", 10).length, 1);
});

test("rule 1: duplicates and 'other' ops only move the cursor, never backwards, compared as BigInt", (t) => {
  const w = setup(t);
  const store = w.openStore();
  assert.equal(store.acceptOp(op("a", "9")), true);
  assert.equal(store.acceptOp(op("a", "10")), false);
  assert.equal(store.cursor()!.revision, "10");
  assert.equal(store.acceptOp(op("o", "90071992547409930", { kind: "other" })), false);
  store.acceptOp(op("c", "90071992547409929", { cursor: { revision: "90071992547409929", globalRev: "4", individualRev: "8" } }));
  assert.deepEqual(store.cursor(), { revision: "90071992547409930", globalRev: "5", individualRev: "8" });
  assert.equal(store.pendingInbox("u1", 10).length, 2);
});

test("database is WAL with synchronous=FULL and private", async (t) => {
  const w = setup(t);
  await w.start();
  assert.deepEqual(w.store.durability(), { journal: "wal", synchronous: 2 });
  if (process.platform !== "win32") assert.equal(statSync(w.path).mode & 0o777, 0o600);
});

test("rule 2: messages from before installation are skipped, also after a restart", async (t) => {
  const w = setup(t);
  await w.start();
  w.line.emit("u1", "old", { createdTime: T0 - 1 });
  await flush();
  assert.equal(w.tg.sent.length, 0);
  assert.equal(w.store.cursor()!.revision, "101");
  await w.stop();
  w.clock.time += 100_000;
  await w.start();
  w.line.emit("u1", "sent while down", { createdTime: T0 + 5 });
  await flush();
  assert.deepEqual(w.tg.texts(), ["sent while down"]);
  assert.equal(w.line.startedWith.at(-1)!.revision, "101");
});

test("rule 3: a blocked chat and a failing chat do not block others", async (t) => {
  const w = setup(t);
  await w.start();
  const gate = new Gate<number>();
  w.tg.hooks.sendText = (topic, text) => {
    if (text === "stuck") return gate.promise;
    if (text === "failing") throw new Error("net");
    return w.tg.sent.push({ id: 1, topicId: topic, text });
  };
  w.line.emit("a", "stuck");
  w.line.emit("b", "failing");
  w.line.emit("c", "fine");
  await flush();
  assert.deepEqual(w.tg.texts(), ["fine"]);
});

test("rule 3: order per chat is kept through capped exponential backoff, forever", async (t) => {
  const w = setup(t);
  await w.startWithTopic();
  w.tg.fail.sendText = Array.from({ length: 10 }, () => new Error("net"));
  w.line.emit("u1", "first", { replyTo: "none" });
  await flush();
  w.line.emit("u1", "second", { replyTo: "none" });
  const start = w.clock.time;
  const delays: number[] = [];
  for (let i = 0; i < 10; i++) {
    const [timer] = [...w.clock.timers.values()];
    delays.push(timer!.at - w.clock.time);
    await w.clock.advance(timer!.at - w.clock.time);
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000]);
  assert.ok(w.clock.time > start);
  assert.deepEqual(w.tg.texts().slice(1), ["first", "second"]);
});

test("rule 3: pending rows survive restart and are done only after Telegram accepts", async (t) => {
  const w = setup(t);
  await w.start();
  w.tg.fail.sendText = [new Error("net")];
  w.line.emit("u1", "keep me");
  await flush();
  assert.equal(w.store.counts().pending, 1);
  await w.stop();
  await w.start();
  assert.deepEqual(w.tg.texts(), ["keep me"]);
  assert.equal(w.store.counts().pending, 0);
  assert.equal(w.tg.topics.length, 1);
});

test("rule 3: permanent errors post a notice and mark failed, and the chat moves on", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  w.tg.fail.sendText = [new TelegramPermanentError("bad")];
  w.line.emit("u1", "poison", { replyTo: "none" });
  w.line.emit("u1", "next", { replyTo: "none" });
  await w.clock.advance(100);
  assert.equal(w.store.counts().failed, 1);
  assert.equal(w.tg.texts(topic).filter((s) => s.includes("Could not forward")).length, 1);
  assert.ok(w.tg.texts(topic).includes("next"));
  assert.ok(!w.tg.texts(topic).includes("poison"));
});

test("rule 3: a download LINE rejects for good does not block the chat", async (t) => {
  const w = setup(t);
  await w.startWithTopic();
  w.line.fail.download = [new LineRejectedError("expired")];
  w.line.emit("u1", { type: "media", media: "image" });
  w.line.emit("u1", "after");
  await flush();
  assert.equal(w.store.counts().failed, 1);
  assert.equal(w.tg.texts().at(-1), "after");
});

test("rule 4: one topic per chat, persisted at once and reused after restart", async (t) => {
  const w = setup(t);
  await w.start();
  const gate = new Gate<number>();
  w.tg.hooks.createTopic = () => gate.promise;
  w.line.emit("u1", "a");
  await flush();
  w.line.emit("u1", "b");
  await flush();
  w.tg.hooks.sendText = () => { throw new Error("net"); };
  gate.resolve(77);
  await flush();
  assert.equal(w.store.chat("u1")!.topicId, 77); // saved although nothing was delivered yet
  await w.stop();
  w.tg.hooks.sendText = undefined;
  await w.start();
  assert.equal(w.tg.of("createTopic").length, 1);
  assert.deepEqual(w.tg.texts(77), ["a\nb"]);
});

test("rule 4: a deleted topic is recreated and the message resent", async (t) => {
  const w = setup(t);
  const old = await w.startWithTopic();
  w.tg.fail.sendText = [new TelegramTopicGoneError("gone")];
  w.line.emit("u1", "again");
  await flush();
  const fresh = w.tg.topics.at(-1)!.id;
  assert.notEqual(fresh, old);
  assert.deepEqual(w.tg.texts(fresh), ["again"]);
  assert.equal(w.store.chat("u1")!.topicId, fresh);
});

test("rule 4: topic name is at most 128, not cut inside a code point, never empty", async (t) => {
  const w = setup(t);
  w.line.chats.set("long", { kind: "group", name: "a".repeat(127) + "😀tail", muted: false, official: false });
  w.line.chats.set("blank", { kind: "user", name: "   ", muted: false, official: false });
  await w.start();
  w.line.emit("long", "x");
  w.line.emit("blank", "x");
  await flush();
  assert.deepEqual(w.tg.topics.map((x) => x.name).sort(), ["a".repeat(127), "LINE chat"].sort());
});

test("rule 5: a text backlog is merged up to 4096, replies stay alone, ids all map", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  w.tg.fail.sendText = [new Error("net")];
  const a = w.line.emit("u1", "a".repeat(2000), { replyTo: "none" });
  await flush();
  const b = w.line.emit("u1", "b".repeat(2000));
  const c = w.line.emit("u1", "c".repeat(95)); // 2000 + 1 + 95 fits after b
  const d = w.line.emit("u1", "d");
  const e = w.line.emit("u1", "reply", { replyTo: a });
  const f = w.line.emit("u1", "f");
  await w.clock.advance(1000);
  const out = w.tg.texts(topic).slice(1);
  assert.deepEqual(out, ["a".repeat(2000), `${"b".repeat(2000)}\n${"c".repeat(95)}\nd`, "reply", "f"]);
  const merged = w.store.tgIdForLine("u1", b);
  assert.equal(w.store.tgIdForLine("u1", c), merged);
  assert.equal(w.store.tgIdForLine("u1", d), merged);
  assert.notEqual(w.store.tgIdForLine("u1", e), merged);
  assert.ok(f);
});

test("rule 5: exactly 4096 merges, 4097 does not", async (t) => {
  for (const [size, messages] of [[2047, 1], [2048, 2]] as const) {
    const w = setup(t);
    const topic = await w.startWithTopic();
    const gate = new Gate<number>();
    w.tg.hooks.sendText = () => gate.promise;
    w.line.emit("u1", "blocker");
    await flush();
    const x = w.line.emit("u1", "x".repeat(2048));
    const y = w.line.emit("u1", "y".repeat(size));
    w.tg.hooks.sendText = undefined;
    gate.resolve(1);
    await flush();
    assert.equal(w.tg.texts(topic).length - 1, messages);
    const rows = w.tg.of("sendText").slice(-messages);
    assert.equal(rows[0]![1].length, messages === 1 ? 4096 : 2048);
    const ids = [x, y].map((id) => w.store.tgIdForLine("u1", id));
    assert.equal(new Set(ids).size, messages);
    await w.stop();
  }
});

test("rule 5: long text is split without breaking surrogate pairs, and resumes where it failed", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  const long = "a".repeat(4095) + "😀" + "b".repeat(5000);
  let calls = 0;
  w.tg.hooks.sendText = (topicId, text) => {
    if (++calls === 2) throw new Error("net");
    w.tg.sent.push({ id: 2000 + calls, topicId, text });
    return 2000 + calls;
  };
  const id = w.line.emit("u1", long);
  await w.clock.advance(1000);
  const chunks = w.tg.texts(topic).slice(1);
  assert.equal(chunks.join(""), long);
  assert.equal(chunks[0], "a".repeat(4095));
  assert.ok(chunks.every((c) => c.length <= 4096 && c.isWellFormed()));
  assert.equal(w.store.tgIdForLine("u1", id), 2001);
  assert.equal(w.store.lineIdForTg("u1", 2003), id);
});

test("rule 6: prefixes for groups and own messages, placeholders for the rest", async (t) => {
  const w = setup(t);
  w.line.chats.set("g1", { kind: "group", name: "Family", muted: false, official: false });
  await w.start();
  const send = async (mid: string, content: Parameters<typeof w.line.emit>[1], extra = {}) => {
    w.line.emit(mid, content, extra);
    await flush();
    return w.tg.texts().at(-1);
  };
  assert.equal(await send("u1", "hi"), "hi");
  assert.equal(await send("g1", "hi", { sender: "Nok" }), "Nok: hi");
  assert.equal(await send("u1", "mine", { isOwn: true }), "You (from LINE): mine");
  assert.equal(await send("g1", "mine", { isOwn: true }), "You (from LINE): mine");
  assert.equal(await send("u1", { type: "undecryptable" }), "[Cannot decrypt, open it in LINE]");
  assert.match((await send("u1", { type: "unsupported", name: "CONTACT" }))!, /CONTACT/);
  assert.match((await send("u1", { type: "location", latitude: 13.7, longitude: 100.5 }))!, /q=13\.7,100\.5/);
  await send("g1", { type: "sticker", url: "https://x" }, { sender: "Nok" });
  assert.equal(w.tg.sent.at(-1)!.media!.type, "image");
  assert.equal(w.tg.sent.at(-1)!.text, "Nok");
});

test("rule 6: a LINE reply replies to the mapped Telegram message", async (t) => {
  const w = setup(t);
  await w.start();
  const a = w.line.emit("u1", "question");
  await flush();
  w.line.emit("u1", "answer", { replyTo: a });
  await flush();
  assert.equal(w.tg.sent.at(-1)!.replyTo, w.tg.sent[0]!.id);
});

test("rule 6: unsend keeps the original and notes it, even right behind its message", async (t) => {
  const w = setup(t);
  await w.start();
  const gate = new Gate<number>();
  w.tg.hooks.createTopic = () => gate.promise;
  const id = w.line.emit("u1", "oops");
  w.line.unsend("u1", id);
  gate.resolve(77);
  await flush();
  assert.equal(w.tg.sent.length, 2);
  assert.equal(w.tg.sent[0]!.text, "oops");
  assert.match(w.tg.sent[1]!.text!, /was unsent in LINE/);
  assert.equal(w.tg.sent[1]!.replyTo, w.tg.sent[0]!.id);
  w.line.unsend("u1", "never-seen");
  await flush();
  assert.equal(w.tg.sent.length, 2);
  assert.equal(w.store.counts().pending, 0);
});

test("rule 7: oversize LINE media is not downloaded when the size is known", async (t) => {
  const w = setup(t);
  await w.start();
  w.line.emit("u1", { type: "media", media: "video", size: 50 * 1024 * 1024 + 1 });
  await flush();
  assert.equal(w.line.of("download").length, 0);
  assert.match(w.tg.texts().at(-1)!, /50 MB/);
  w.line.hooks.download = () => ({ bytes: new Uint8Array(50 * 1024 * 1024 + 1), filename: "v", mime: "video/mp4" });
  w.line.emit("u1", { type: "media", media: "video" });
  await flush();
  assert.match(w.tg.texts().at(-1)!, /50 MB/);
  assert.equal(w.tg.of("sendMedia").length, 0);
});

test("rule 8: muted and official are skipped, overrides win", async (t) => {
  const w = setup(t);
  w.line.chats.set("muted", { kind: "user", name: "m", muted: true, official: false });
  w.line.chats.set("oa", { kind: "user", name: "o", muted: false, official: true });
  await w.start();
  w.line.emit("muted", "1");
  w.line.emit("oa", "2");
  await flush();
  assert.equal(w.tg.sent.length, 0);
  assert.equal(w.store.counts().pending, 0);
  w.store.setOverride("muted", "on");
  w.line.emit("muted", "3");
  w.line.emit("u1", "4");
  await flush();
  w.store.setOverride("u1", "off");
  w.line.emit("u1", "5");
  await flush();
  assert.deepEqual(w.tg.texts().sort(), ["3", "4"]);
});

test("rule 8: chat info is cached 10 minutes, stale cache is used on failure, none means retry", async (t) => {
  const w = setup(t);
  await w.start();
  w.line.fail.getChat = [new Error("net")];
  w.line.emit("u1", "a");
  await flush();
  assert.equal(w.tg.sent.length, 0);
  await w.clock.advance(1000);
  assert.deepEqual(w.tg.texts(), ["a"]);
  await w.clock.advance(9 * 60_000);
  w.line.emit("u1", "b");
  await flush();
  assert.equal(w.line.of("getChat").length, 2);
  await w.clock.advance(2 * 60_000);
  w.line.fail.getChat = [new Error("net")];
  w.line.emit("u1", "c");
  await flush();
  assert.equal(w.line.of("getChat").length, 3);
  assert.deepEqual(w.tg.texts(), ["a", "b", "c"]);
});

test("a group setup problem keeps messages pending, notifies once, and delivers in order later", async (t) => {
  const w = setup(t);
  await w.start();
  let broken = true;
  let next = 500;
  w.tg.hooks.createTopic = () => {
    if (broken) throw new TelegramPermanentError("no rights");
    return next++;
  };
  const warnings = () => w.tg.texts(null).filter((s) => s.includes("Cannot create topics")).length;
  w.line.emit("a", "a1", { replyTo: "none" });
  w.line.emit("b", "b1", { replyTo: "none" });
  w.line.emit("a", "a2", { replyTo: "none" });
  await w.clock.advance(10 * 60_000);
  assert.equal(warnings(), 1);
  assert.equal(w.store.counts().pending, 3);
  assert.equal(w.store.counts().failed, 0);
  broken = false;
  await w.clock.advance(60_000);
  assert.equal(w.store.counts().pending, 0);
  const topicA = w.store.chat("a")!.topicId!;
  assert.deepEqual(w.tg.texts(topicA), ["a1", "a2"]);
  assert.deepEqual(w.tg.texts(w.store.chat("b")!.topicId), ["b1"]);
  assert.equal(warnings(), 1);
  broken = true;
  w.line.emit("c", "c1");
  await w.clock.advance(10 * 60_000);
  assert.equal(warnings(), 2);
});

test("rule 8: a refused chat lookup keeps what is known, and falls back only for an unknown chat", async (t) => {
  const w = setup(t);
  w.line.chats.set("c1", { kind: "group", name: "Muted", muted: true, official: false });
  await w.start();
  w.line.emit("c1", "a");
  await flush();
  await w.clock.advance(11 * 60_000);
  w.line.fail.getChat = [new LineRejectedError()];
  w.line.emit("c1", "b");
  await flush();
  assert.equal(w.tg.topics.length, 0, "still muted");
  w.line.fail.getChat = [new LineRejectedError()];
  w.line.emit("cabcd", "c");
  await flush();
  assert.deepEqual(w.tg.topics.map((x) => x.name), ["LINE abcd"]);
  assert.deepEqual(w.tg.texts(), ["Somchai: c"]);
});
