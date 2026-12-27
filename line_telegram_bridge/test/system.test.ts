/** The bridge and the real Telegram adapter together, over HTTP; only LINE is a fake. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { Bridge } from "../src/bridge.ts";
import { Store } from "../src/store.ts";
import { Telegram } from "../src/telegram.ts";
import { FakeLine } from "./fakes.ts";
import { fail, fakeBotApi, GROUP, OWNER, TOKEN, until } from "./telegram-fake.ts";

async function setup(t: TestContext) {
  const api = await fakeBotApi(t);
  const dir = mkdtempSync(join(tmpdir(), "system-"));
  const line = new FakeLine();
  const emit = line.emit.bind(line);
  line.emit = (mid, content, extra) => emit(mid, content, { createdTime: Date.now() + 1000, ...extra }); // real clock here
  const logs: string[] = [];
  const log = (event: string, data?: object) => void logs.push(`${event} ${JSON.stringify(data ?? {})}`);
  let stop = async () => {};
  const world = {
    api, line, logs,
    async start() {
      const store = new Store(join(dir, "db"), Date.now());
      const telegram = new Telegram({
        token: TOKEN, apiRoot: api.root, chatId: GROUP, log,
        limits: { gapMs: 0, perWindow: 1000, retryMs: 5, pollSeconds: 1 },
      });
      const bridge = new Bridge({ store, line, telegram, chatId: GROUP, ownerId: OWNER, log });
      const ready = bridge.start();
      telegram.start();
      await ready;
      let stopped: Promise<unknown> | undefined;
      stop = async () => void (await (stopped ??= Promise.all([telegram.stop(), bridge.stop()])));
    },
    stop: () => stop(),
    async topic(mid = "u1") {
      line.emit(mid, "hello");
      await until(() => api.of("sendMessage").some((m) => m.text === "hello"));
      return api.of("sendMessage").find((m) => m.text === "hello")!.message_thread_id as number;
    },
    say: (topic: number, message: object) =>
      api.push({ message_thread_id: topic, is_topic_message: true, ...message }),
  };
  t.after(async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return world;
}

test("a LINE message makes a topic, and the owner's answer there reaches that chat", async (t) => {
  const w = await setup(t);
  await w.start();
  const topic = await w.topic();
  w.say(topic, { text: "hi back" });
  w.say(topic, { text: "from a stranger", from: { id: 7, is_bot: false, first_name: "s" } });
  w.say(topic, { text: "second" });
  await until(() => w.line.of("sendText").length === 2);
  assert.deepEqual(w.line.of("sendText").map(([mid, text]) => [mid, text]), [["u1", "hi back"], ["u1", "second"]]);
  assert.ok(!w.logs.join().includes("hi back") && !w.logs.join().includes("SECRET"));
});

test("20 messages around a restart arrive once each, in order", async (t) => {
  const w = await setup(t);
  await w.start();
  await w.topic();
  for (let i = 1; i <= 10; i++) w.line.emit("u1", `n${i}`);
  await w.stop();
  await w.start();
  for (let i = 11; i <= 20; i++) w.line.emit("u1", `n${i}`);
  const got = () => w.api.of("sendMessage").flatMap((m) => String(m.text).split("\n")).filter((x) => /^n\d+$/.test(x));
  await until(() => got().length >= 20);
  assert.deepEqual(got(), Array.from({ length: 20 }, (_, i) => `n${i + 1}`));
});

test("stopping while Telegram holds up a file keeps the owner's message for the next start", async (t) => {
  const w = await setup(t);
  await w.start();
  const topic = await w.topic();
  w.api.files["docs/F"] = Buffer.from("data");
  w.api.script.getFile = [fail(429, "Too Many Requests", 30)];
  w.say(topic, { document: { file_id: "F", file_unique_id: "u", file_size: 4, file_name: "a b.txt" } });
  await until(() => w.api.of("getFile").length === 1);
  await w.stop();
  await w.start();
  await until(() => w.line.of("sendMedia").length === 1);
  assert.equal(w.line.of("sendMedia")[0]![1].filename, "a b.txt");
  assert.ok(!w.api.of("sendMessage").some((m) => m.text.startsWith("❌")));
});

test("a LINE file keeps a name with spaces and Thai letters", async (t) => {
  const w = await setup(t);
  await w.start();
  await w.topic();
  w.line.hooks.download = () => ({ bytes: new Uint8Array([1]), filename: "ใบ เสร็จ 1.pdf", mime: "application/pdf" });
  w.line.emit("u1", { type: "media", media: "file" });
  await until(() => w.api.of("sendDocument").length === 1);
  assert.equal(w.api.of("sendDocument")[0]!.filename, "ใบ เสร็จ 1.pdf");
});
