/** /logout: the owner ends the LINE session. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { LineSessionError } from "../src/line/port.ts";
import type { LinePort } from "../src/line/port.ts";
import { flush, Gate, OWNER_ID, setup } from "./fakes.ts";

const ASK = "This ends this app's LINE session. Nothing is forwarded until you /login again. Send /logout confirm to go ahead";
const DONE = "Logged out of LINE. Nothing is forwarded until you /login";
const FAILED = "⚠️ Not logged out: no clear answer from LINE. Try again, or remove this device in the LINE app";

const last = (w: ReturnType<typeof setup>, topic: number | null = null) => w.tg.texts(topic).at(-1)!;
async function say(w: ReturnType<typeof setup>, text: string, topic: number | null = null) {
  w.tg.say(topic, text);
  await flush();
  return last(w, topic);
}

test("/logout alone only asks; in a chat topic it is the help", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  assert.equal(await say(w, "/logout"), ASK);
  assert.equal(await say(w, "/logout now"), ASK);
  assert.match(await say(w, "/logout confirm", topic), /^Commands in General: .*\/logout/);
  w.tg.say(null, { text: "/logout confirm", fromId: OWNER_ID + 1 });
  await flush();
  assert.equal(w.line.of("logout").length, 0);
});

test("/logout confirm: one confirmation, no alarm, and /status points to /login", async (t) => {
  const w = setup(t);
  const topic = await w.startWithTopic();
  w.line.statusHandler("connected");
  const before = w.tg.texts(null).length;
  await say(w, "/logout confirm");
  // whatever the dying connection still reports is not news
  w.line.statusHandler("disconnected");
  w.line.statusHandler("session_lost");
  await w.clock.advance(10 * 60_000);
  assert.deepEqual(w.tg.texts(null).slice(before), [DONE]);
  assert.match(await say(w, "/status"), /^LINE: logged out \(use \/login\)/);
  w.line.fail.sendText = [new LineSessionError()];
  assert.equal(await say(w, "hi", topic), "❌ Not sent: LINE session lost. Use /login, then send it again");
  assert.equal(w.line.startedWith.length, 1);
});

test("/logout confirm that fails: says so, reconnects, and nothing is retried", async (t) => {
  const w = setup(t);
  await w.startWithTopic();
  w.line.fail.logout = [new Error("net")];
  assert.equal(await say(w, "/logout confirm"), FAILED);
  assert.equal(w.line.startedWith.length, 2);
  await w.clock.advance(120_000);
  assert.equal(w.line.of("logout").length, 1);
});

test("/logout cancels a start retry that was waiting", async (t) => {
  const w = setup(t);
  w.line.fail.start = [new Error("net"), new Error("net"), new Error("net")];
  await w.start();
  await say(w, "/logout confirm");
  await w.clock.advance(120_000);
  assert.equal(w.line.startedWith.length, 1);
});

test("/login and /logout refuse each other", async (t) => {
  const w = setup(t);
  await w.start();
  const out = new Gate();
  w.line.hooks.logout = () => out.promise;
  w.tg.say(null, "/logout confirm");
  assert.equal(await say(w, "/logout confirm"), "A logout is already running");
  assert.equal(await say(w, "/login"), "A logout is running. Send /login when it has finished");
  out.resolve();
  await flush();
  assert.equal(w.line.of("login").length, 0);
  const scan = new Gate();
  w.line.hooks.login = (_callbacks: Parameters<LinePort["login"]>[0]) => scan.promise;
  w.tg.say(null, "/login");
  assert.equal(await say(w, "/logout confirm"), "A login is running. Send /logout confirm when it has finished");
  assert.equal(w.line.of("logout").length, 1);
  scan.resolve();
  await flush();
  assert.match(await say(w, "/status"), /^LINE: (?!logged out)/);
});
