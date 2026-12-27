import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCommand } from "../src/commands.ts";
import type { LinePort } from "../src/line/port.ts";
import { flush, Gate, OWNER_ID, setup } from "./fakes.ts";

type Callbacks = Parameters<LinePort["login"]>[0];

test("rule 12: parsing, bot suffix, argument, and paths are not commands", () => {
  assert.deepEqual(parseCommand("/status@my_bot"), { name: "status", arg: "" });
  assert.deepEqual(parseCommand("/ON@my_bot  12 "), { name: "on", arg: "12" });
  assert.equal(parseCommand("/usr/bin"), null);
  assert.equal(parseCommand("a /on"), null);
});

test("rule 12: /off /on /status in their places, never forwarded", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  w.tg.say(topic, "/off@bot");
  assert.equal(w.store.chat("u1")!.override, "off");
  w.tg.say(topic, "/on");
  assert.equal(w.store.chat("u1")!.override, "on");
  w.line.statusHandler("connected");
  w.tg.say(null, "/status");
  w.tg.say(topic, "/status");
  w.tg.say(null, "/on");
  w.tg.say(topic, "/whatever");
  await flush();
  assert.ok(w.tg.texts(null).some((s) => s.includes("LINE: connected")));
  assert.equal(w.line.of("sendText").length, 0);
});

test("rule 12: only /read marks the last incoming message read", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  const last = w.line.emit("u1", "latest");
  w.line.emit("u1", "mine", { isOwn: true });
  w.tg.say(topic, "reply");
  w.tg.say(null, "/status");
  await flush();
  assert.equal(w.line.of("markRead").length, 0);
  w.tg.say(topic, "/read");
  await flush();
  assert.deepEqual(w.line.of("markRead"), [["u1", last]]);
});

for (const succeeds of [true, false]) {
  test(`rule 12: /login posts QR and PIN, one at a time, and deletes them (${succeeds ? "success" : "failure"})`, async (t) => {
    const w = setup(t);
    await w.start();
    const gate = new Gate();
    w.line.hooks.login = async (callbacks: Callbacks) => {
      await callbacks.onQr(new Uint8Array([1]));
      await callbacks.onPin("123456");
      return gate.promise;
    };
    assert.equal(w.line.of("login").length, 0);
    w.tg.say(null, "/login");
    w.tg.say(null, "/login");
    await flush();
    assert.equal(w.line.of("login").length, 1);
    assert.equal(w.tg.deleted.length, 0);
    const posted = w.tg.sent.filter((s) => s.text === "QR" || s.text!.includes("123456")).map((s) => s.id);
    assert.equal(posted.length, 2);
    if (succeeds) gate.resolve();
    else gate.reject(new Error("expired"));
    await flush();
    assert.deepEqual(w.tg.deleted.sort(), posted.sort());
    assert.equal(w.line.startedWith.length, succeeds ? 2 : 1);
    assert.match(w.tg.texts(null).at(-1)!, succeeds ? /^LINE login succeeded$/ : /^LINE login failed/);
    w.tg.say(null, "/login");
    await flush();
    assert.equal(w.line.of("login").length, 2);
  });
}

test("rule 12: a QR left behind by a crash is deleted at the next start, with retry", async (t) => {
  const w = setup(t);
  await w.start();
  w.line.hooks.login = async (callbacks: Callbacks) => {
    await callbacks.onQr(new Uint8Array([1]));
    return new Gate().promise;
  };
  w.tg.say(null, "/login");
  await flush();
  const qr = w.tg.sent.at(-1)!.id;
  await w.stop();
  w.tg.fail.deleteMessage = [new Error("net")];
  await w.start();
  await w.clock.advance(1000);
  assert.deepEqual(w.tg.deleted, [qr]);
});

test("rule 12: /chats is split to fit Telegram", async (t) => {
  const w = setup(t);
  await w.start();
  for (let i = 0; i < 100; i++) {
    w.store.saveChatInfo(`u${i}`, { kind: "user", name: "n".repeat(100), muted: false, official: false }, 0);
  }
  w.tg.say(null, "/chats");
  await flush();
  const parts = w.tg.texts(null);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 4096));
  assert.equal(parts.join("\n").match(/^\d+\. /gm)!.length, 100);
});

const numberOf = (list: string, name: string) => Number(new RegExp(`^(\\d+)\\. ${name} `, "m").exec(list)?.[1]);

async function chatList(w: ReturnType<typeof setup>) {
  w.tg.say(null, "/chats");
  await flush();
  return w.tg.texts(null).at(-1)!;
}

for (const [label, flags] of [
  ["muted", { muted: true, official: false }],
  ["official", { muted: false, official: true }],
] as const) {
  test(`/on <number> in General turns on a ${label} chat; the next message creates its topic`, async (t) => {
    const w = setup(t);
    w.line.chats.set("q", { kind: "user", name: "Quiet", ...flags });
    await w.start();
    w.line.emit("q", "before");
    await flush();
    const n = numberOf(await chatList(w), "Quiet");
    assert.ok(n > 0);
    w.tg.say(null, `/on ${n}`);
    await flush();
    assert.match(w.tg.texts(null).at(-1)!, /Quiet: forwarding on/);
    assert.equal(w.tg.topics.length, 0, "no topic until a message arrives");
    w.line.emit("q", "after");
    await flush();
    assert.deepEqual(w.tg.texts(w.tg.topics[0]!.id), ["after"]);
    w.tg.say(null, `/off@bot ${n}`);
    await flush();
    assert.match(w.tg.texts(null).at(-1)!, /Quiet: forwarding off/);
    assert.equal(w.store.chat("q")!.override, "off");
  });
}

test("/on in General with a missing, malformed or unknown number gives a usage hint", async (t) => {
  const w = setup(t);
  await w.startWithTopic();
  for (const text of ["/on", "/on abc", "/on 0", "/on -1", "/on 1.5", "/on 1 2", "/off 999"]) {
    w.tg.say(null, text);
    await flush();
    assert.match(w.tg.texts(null).at(-1)!, /\/chats.*\/on <number>/s, text);
  }
  assert.equal(w.store.chat("u1")!.override, null);
});

test("/on with a number inside a topic changes nothing", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  w.tg.say(topic, "/off 1");
  await flush();
  assert.equal(w.store.chat("u1")!.override, null);
});

test("chat numbers survive renames, new chats and restart", async (t) => {
  const w = setup(t);
  w.line.chats.set("b", { kind: "user", name: "Bee", muted: true, official: false });
  await w.start();
  w.line.emit("b", "x");
  await flush();
  const first = numberOf(await chatList(w), "Bee");
  w.line.chats.set("a", { kind: "user", name: "Ant", muted: true, official: false });
  w.line.emit("a", "x");
  await flush();
  w.line.chats.set("b", { kind: "user", name: "Zed", muted: true, official: false });
  await w.clock.advance(11 * 60_000);
  w.line.emit("b", "y");
  await flush();
  await w.stop();
  await w.start();
  const list = await chatList(w);
  assert.equal(numberOf(list, "Zed"), first);
  assert.notEqual(numberOf(list, "Ant"), first);
});

test("/on <number> is owner-only", async (t) => {
  const w = setup(t);
  await w.startWithTopic();
  const n = numberOf(await chatList(w), "chat u1");
  w.tg.say(null, { text: `/off ${n}`, fromId: OWNER_ID + 1 });
  await flush();
  assert.equal(w.store.chat("u1")!.override, null);
});
