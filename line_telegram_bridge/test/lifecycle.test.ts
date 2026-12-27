import assert from "node:assert/strict";
import { test } from "node:test";
import { LineSessionError } from "../src/line/port.ts";
import { flush, Gate, setup } from "./fakes.ts";

const notices = (w: ReturnType<typeof setup>) => w.tg.texts(null);

test("rule 13: one notice after 5 continuous minutes, one on recovery", async (t) => {
  const w = setup(t);
  await w.start();
  w.line.statusHandler("disconnected");
  await w.clock.advance(4 * 60_000);
  w.line.statusHandler("connected");
  await w.clock.advance(10 * 60_000);
  assert.equal(notices(w).length, 0);
  w.line.statusHandler("disconnected");
  await w.clock.advance(3 * 60_000);
  w.line.statusHandler("disconnected");
  await w.clock.advance(2 * 60_000);
  assert.equal(notices(w).length, 1);
  w.line.statusHandler("disconnected");
  await w.clock.advance(60 * 60_000);
  assert.equal(notices(w).length, 1);
  w.line.statusHandler("connected");
  w.line.statusHandler("connected");
  await flush();
  assert.equal(notices(w).length, 2);
});

test("rule 13: session loss notifies at once, once, and never logs in", async (t) => {
  const w = setup(t);
  await w.start();
  w.line.statusHandler("session_lost");
  w.line.statusHandler("disconnected");
  w.line.statusHandler("session_lost");
  await w.clock.advance(60 * 60_000);
  assert.equal(notices(w).length, 1);
  assert.match(notices(w)[0]!, /\/login/);
  assert.equal(w.line.of("login").length, 0);
});

test("starting without a session stays up and asks for /login; other failures retry", async (t) => {
  const w = setup(t);
  w.line.fail.start = [new LineSessionError()];
  await w.start();
  assert.match(notices(w)[0]!, /\/login/);
  await w.stop();
  w.line.fail.start = [new Error("net"), new Error("net")];
  await w.start();
  await w.clock.advance(10_000);
  assert.equal(w.line.of("start").length, 4);
  assert.equal(w.line.of("login").length, 0);
});

test("rule 13: warns at startup when others are in the group", async (t) => {
  const w = setup(t);
  await w.start();
  assert.equal(notices(w).length, 0);
  await w.stop();
  w.tg.members = 3;
  await w.start();
  assert.match(notices(w)[0]!, /members besides you/);
});

test("rule 14: nothing private reaches the log", async (t) => {
  const w = setup(t);
  const secret = "SENTINEL";
  const mid = `u${secret}-0000`;
  w.line.chats.set(mid, { kind: "group", name: `${secret}-name`, muted: false, official: false });
  await w.start();
  w.tg.fail.sendText = [new Error(secret)];
  w.line.emit(mid, `${secret}-text`, { sender: `${secret}-sender` });
  await w.clock.advance(1000);
  const topic = w.tg.topics[0]!.id;
  w.line.fail.sendText = [new Error(secret)];
  w.tg.say(topic, `${secret}-reply`);
  w.tg.fail.downloadFile = [new Error(secret)];
  w.tg.say(topic, { file: { id: secret, name: secret, mime: "a/b", size: 1, type: "file" } });
  w.line.fail.markRead = [new Error(secret)];
  w.tg.say(topic, "/read");
  w.line.hooks.login = async (c: Parameters<typeof w.line.login>[0]) => {
    w.tg.fail.sendQr = [new Error(secret)];
    await c.onQr(Buffer.from(secret));
    await c.onPin(secret);
    throw new Error(secret);
  };
  w.tg.say(null, "/login");
  w.line.fail.getChat = [new Error(secret)];
  w.line.emit(`${mid}-2`, secret);
  w.line.statusHandler("disconnected");
  await w.clock.advance(10 * 60_000);
  assert.ok(w.logs.length >= 6, w.logs.join("\n"));
  const log = w.logs.join("\n");
  assert.ok(!log.includes(secret), log);
  assert.ok(!log.includes(Buffer.from(secret).toString("base64")));
});

test("rule 15: stop waits for in-flight work, then closes", async (t) => {
  const w = setup(t);
  await w.start();
  const gate = new Gate<number>();
  w.tg.hooks.sendText = () => gate.promise;
  w.line.emit("u1", "hi");
  await flush();
  let stopped = false;
  const done = w.bridge.stop().then(() => (stopped = true));
  await flush();
  assert.equal(stopped, false);
  gate.resolve(5);
  await done;
  w.tg.hooks.sendText = undefined;
  await w.start();
  assert.equal(w.store.counts().pending, 0, "the finished send was recorded before closing");
  assert.equal(w.tg.sent.length, 0);
});

test("rule 15: stop gives up after the timeout and a late result causes no crash", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  const gate = new Gate<{ messageId: string }>();
  w.line.hooks.sendText = () => gate.promise;
  w.tg.say(topic, "a");
  w.tg.say(topic, "b");
  await flush();
  const unhandled: unknown[] = [];
  const listen = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", listen);
  t.after(() => process.off("unhandledRejection", listen));
  await w.stop();
  assert.ok(w.logs.some((l) => l.startsWith("stop_timeout")));
  gate.resolve({ messageId: "late" });
  await flush();
  assert.equal(w.line.of("sendText").length, 1, "no new work after stop");
  assert.deepEqual(unhandled, []);
  assert.equal(w.clock.timers.size, 0);
});

test("rule 15: after stop begins, the next pending message is not started", async (t) => {
  const w = setup(t);
  await w.startWithTopic();
  const gate = new Gate<number>();
  w.tg.hooks.sendText = () => gate.promise;
  w.line.emit("u1", "one", { replyTo: "none" });
  w.line.emit("u1", "two", { replyTo: "none" });
  await flush();
  const done = w.bridge.stop();
  gate.resolve(5);
  await done;
  assert.equal(w.tg.of("sendText").length, 2); // "hello" and "one"
});

test("rule 15: a file still downloading at stop is not sent to LINE until after restart", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  const gate = new Gate<Uint8Array>();
  w.tg.hooks.downloadFile = () => gate.promise;
  w.tg.say(topic, { file: { id: "F", name: "a", mime: "a/b", size: 1, type: "file" } });
  await flush();
  const done = w.bridge.stop();
  gate.resolve(new Uint8Array([1]));
  await done;
  assert.equal(w.line.of("sendMedia").length, 0);
  w.tg.hooks.downloadFile = undefined;
  await w.start();
  assert.equal(w.line.of("sendMedia").length, 1);
  assert.equal(w.store.counts().uncertain, 0);
});

test("a successful /login cancels the pending start retry", async (t) => {
  const w = setup(t);
  w.line.fail.start = [new Error("net")];
  await w.start();
  w.tg.say(null, "/login");
  await flush();
  await w.clock.advance(10 * 60_000);
  assert.equal(w.line.of("start").length, 2);
});

test("only one LINE start at a time, and a stale failing retry is ignored", async (t) => {
  const w = setup(t);
  w.line.fail.start = [new Error("net")];
  await w.start();
  const gate = new Gate();
  w.line.hooks.start = () => gate.promise;
  await w.clock.advance(1000); // the retry is now in flight
  w.line.hooks.start = undefined;
  w.tg.say(null, "/login");
  await flush();
  assert.equal(w.line.of("start").length, 2, "the new start waits for the one in flight");
  gate.reject(new LineSessionError());
  await flush();
  assert.equal(w.line.of("start").length, 3);
  assert.ok(!notices(w).some((s) => s.includes("session")), notices(w).join());
  await w.clock.advance(10 * 60_000);
  assert.equal(w.line.of("start").length, 3);
});

test("a start that fails after /login is retried with backoff", async (t) => {
  const w = setup(t);
  w.line.fail.start = [new LineSessionError()];
  await w.start();
  w.line.fail.start = [new Error("net"), new Error("net")];
  w.tg.say(null, "/login");
  await w.clock.advance(999);
  assert.equal(w.line.of("start").length, 2);
  await w.clock.advance(1);
  assert.equal(w.line.of("start").length, 3);
  await w.clock.advance(2000);
  assert.equal(w.line.of("start").length, 4);
});

test("after /login a start that keeps failing is reported as a disconnect", async (t) => {
  const w = setup(t);
  w.line.fail.start = [new LineSessionError(), ...Array.from({ length: 30 }, () => new Error("net"))];
  await w.start();
  assert.equal(notices(w).filter((n) => n.includes("LINE session lost")).length, 1);
  w.tg.say(null, "/login");
  await flush();
  for (let i = 0; i < 6; i++) await w.clock.advance(60_000);
  assert.equal(notices(w).filter((n) => n.includes("disconnected for over 5 minutes")).length, 1);
});
