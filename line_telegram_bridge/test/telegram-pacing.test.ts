import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { Telegram } from "../src/telegram.ts";
import type { Limits } from "../src/telegram.ts";
import { FakeClock, flush } from "./fakes.ts";
import { GROUP, TOKEN } from "./telegram-fake.ts";

/** A fetch that answers at once, so that only the adapter's own timers decide when things go. */
function setup(t: TestContext, limits: Partial<Limits> = {}) {
  const clock = new FakeClock();
  const start = clock.time;
  const sent: { at: number; method: string; text?: string }[] = [];
  const script: (Record<string, unknown> | "hang")[] = [];
  const fakeFetch = async (url: string, init: { body?: unknown; signal?: any }) => {
    const method = url.split("/").pop()!;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
    if (init.body && typeof init.body !== "string") for await (const _ of init.body as AsyncIterable<unknown>);
    sent.push({ at: clock.time - start, method, text: body.text });
    const reply = script.shift();
    if (reply === "hang") {
      return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    return new Response(JSON.stringify(reply ?? { ok: true, result: { message_id: sent.length, message_thread_id: 1 } }));
  };
  const tg = new Telegram({ token: TOKEN, chatId: GROUP, clock, fetch: fakeFetch as unknown as typeof fetch, limits });
  t.after(async () => {
    const done = tg.stop();
    await clock.advance(60_000);
    await done;
  });
  return { tg, clock, sent, script };
}

const busy = { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 30 } };
const outcome = (call: Promise<unknown>) => call.then(() => "sent", (e: Error) => e.constructor.name);

test("A5: FIFO at one a second and about twenty a minute, keeping room for urgent sends", async (t) => {
  const { tg, clock, sent } = setup(t);
  const calls = Array.from({ length: 19 }, (_, i) => tg.sendText(7, `${i}`));
  await clock.advance(16_000);
  assert.deepEqual(sent.map((s) => s.at), Array.from({ length: 17 }, (_, i) => i * 1000));
  await clock.advance(40_000);
  assert.equal(sent.length, 17, "the last three of the minute are reserved");
  const qr = outcome(tg.sendQr(new Uint8Array([1])));
  await clock.advance(1000);
  assert.equal(sent.at(-1)!.method, "sendPhoto");
  await clock.advance(10_000);
  await Promise.all(calls);
  assert.deepEqual(sent.filter((s) => s.method === "sendMessage").map((s) => s.text), Array.from({ length: 19 }, (_, i) => `${i}`));
  assert.ok(sent.at(-2)!.at >= 60_000, "the minute limit held");
  assert.equal(await qr, "sent");
});

test("A5: QR, PIN, deletions and General notices go ahead of queued forwarding", async (t) => {
  const { tg, clock, sent } = setup(t);
  const calls = [tg.sendText(7, "f1"), tg.sendText(7, "f2"), tg.sendText(7, "f3")];
  await flush();
  calls.push(tg.sendQr(new Uint8Array([1])), tg.sendText(null, "PIN"), tg.deleteMessage(1) as Promise<any>);
  await clock.advance(10_000);
  await Promise.all(calls);
  assert.deepEqual(sent.map((s) => s.text ?? s.method), ["f1", "sendPhoto", "PIN", "deleteMessage", "f2", "f3"]);
});

test("A5: a long upload does not hold up the QR", async (t) => {
  const { tg, clock, sent, script } = setup(t);
  script.push("hang");
  const slow = outcome(tg.sendText(7, "slow"));
  await flush();
  const qr = tg.sendQr(new Uint8Array([1]));
  await clock.advance(2000);
  await qr;
  assert.equal(sent.at(-1)!.method, "sendPhoto");
  await clock.advance(60_000);
  assert.equal(await slow, "Error", "and the hung request times out");
});

test("A5: 429 pauses the whole queue for retry_after, then the same call goes first", async (t) => {
  const { tg, clock, sent, script } = setup(t);
  script.push(busy);
  const first = tg.sendText(7, "first");
  const second = tg.sendText(7, "second");
  await flush();
  const rest = [second, tg.sendText(null, "urgent"), tg.deleteMessage(1), tg.memberCount()];
  await clock.advance(29_999);
  assert.equal(sent.length, 1);
  await clock.advance(5000);
  await Promise.all([first, ...rest]);
  const order = sent.map((s) => s.text ?? s.method);
  assert.ok(order.indexOf("first", 1) < order.indexOf("second"));
  assert.ok(sent.slice(1).every((s) => s.at >= 30_000));
});

test("A5: a call that gives up while queued is never sent", async (t) => {
  const { tg, clock, sent, script } = setup(t, { waitMs: 10_000 });
  script.push(busy);
  const results = [outcome(tg.sendText(7, "refused")), outcome(tg.sendText(7, "queued"))];
  await clock.advance(10_000);
  assert.deepEqual(await Promise.all(results), ["Error", "Error"]);
  await clock.advance(120_000);
  assert.deepEqual(sent.map((s) => s.text), ["refused"]);
});

test("A5: the wait limit covers only the queue, a started request has its own timeout", async (t) => {
  const { tg, clock, script } = setup(t, { waitMs: 1000, requestMs: 30_000 });
  script.push("hang");
  let done = false;
  const call = outcome(tg.sendText(7, "x")).finally(() => (done = true));
  await clock.advance(20_000);
  assert.equal(done, false);
  await clock.advance(10_000);
  assert.equal(await call, "Error");
});

test("A8: stop leaves no timers behind", async (t) => {
  const { tg, clock, script } = setup(t);
  script.push(busy);
  const results = [outcome(tg.sendText(7, "a")), outcome(tg.sendText(7, "b"))];
  await flush();
  await tg.stop();
  assert.deepEqual(await Promise.all(results), ["Error", "Error"]);
  assert.equal(clock.timers.size, 0);
});

test("A8: stop waits for a download, aborts it after the grace time and leaves no timers", async (t) => {
  const clock = new FakeClock();
  const tg = new Telegram({
    token: TOKEN, chatId: GROUP, clock, limits: { graceMs: 5000 },
    fetch: (async (url: string, init: { signal: AbortSignal }) => url.includes("/file/")
      ? new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error(url))))
      : new Response(JSON.stringify({ ok: true, result: { file_path: "p" } }))) as typeof fetch,
  });
  const download = outcome(tg.downloadFile("f"));
  await flush();
  let stopped = false;
  const done = tg.stop().then(() => (stopped = true));
  await clock.advance(4999);
  assert.equal(stopped, false);
  await clock.advance(1);
  await done;
  assert.equal(await download, "Error");
  assert.equal(clock.timers.size, 0);
});
