import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { formatLog } from "../src/main.ts";
import { fakeBotApi, GROUP, OWNER, TOKEN, until } from "./telegram-fake.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

/**
 * Preloaded into the child: reports any connection that leaves this machine, and lets the test
 * raise signals (Windows cannot send SIGTERM to a process).
 */
const GUARD = `data:text/javascript,${encodeURIComponent(`
  import net from "node:net";
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const o = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = typeof o === "object" ? o.host : args[1];
    if (host && !["127.0.0.1", "localhost"].includes(host)) process.stdout.write("OUTSIDE " + host + "\\n");
    return connect.apply(this, args);
  };
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = String(input?.url ?? input);
    if (!url.startsWith("http://127.0.0.1")) {
      process.stdout.write("OUTSIDE fetch\\n");
      return Promise.reject(new TypeError("fetch failed"));
    }
    return real(input, init);
  };
  process.on("message", (name) => name === "throw" ? setImmediate(() => { throw new RangeError("${TOKEN}"); })
    : name === "reject" ? void Promise.reject(new RangeError("${TOKEN}"))
    : process.emit(name, name));
  process.channel.unref();
`)}`;

async function run(t: TestContext, options: unknown) {
  const api = await fakeBotApi(t);
  const dir = mkdtempSync(join(tmpdir(), "main-"));
  if (options !== undefined) writeFileSync(join(dir, "options.json"), JSON.stringify(options));
  const child = spawn(process.execPath, ["--import", GUARD, MAIN], {
    env: { ...process.env, DATA_DIR: dir, TELEGRAM_API_ROOT: api.root },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const out = { text: "" };
  child.stdout!.on("data", (d) => (out.text += d));
  child.stderr!.on("data", (d) => (out.text += d));
  const exit = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  t.after(async () => {
    child.kill("SIGKILL");
    await exit;
    rmSync(dir, { recursive: true, force: true });
  });
  const signal = (name: string) => {
    if (process.platform !== "win32" && name.startsWith("SIG")) child.kill(name as NodeJS.Signals);
    else child.send(name);
  };
  return { api, dir, child, out, exit, signal };
}

const config = { telegram_bot_token: TOKEN, owner_id: OWNER, chat_id: String(GROUP) };
const clean = (text: string) => assert.ok(!text.includes("SECRET") && !text.includes("OUTSIDE"), text);

test("bad configuration: a clear message and exit 1", async (t) => {
  const p = await run(t, { telegram_bot_token: TOKEN, owner_id: "nope" });
  assert.equal(await p.exit, 1);
  assert.match(p.out.text, /owner_id/);
  clean(p.out.text);
});

test("setup mode: answers /id, creates no database, SIGTERM exits 0", async (t) => {
  const p = await run(t, { telegram_bot_token: TOKEN, owner_id: 0, chat_id: "" });
  p.api.push({ text: "/id" });
  await until(() => p.api.of("sendMessage").length === 1);
  assert.match(p.api.of("sendMessage")[0]!.text, /owner_id: 42\nchat_id: -100500/);
  assert.deepEqual(readdirSync(p.dir), ["options.json"]);
  p.signal("SIGTERM");
  assert.equal(await p.exit, 0);
  clean(p.out.text);
});

test("with no LINE session it stays up, serves commands without LINE, and SIGTERM exits in time", async (t) => {
  const p = await run(t, config);
  await until(() => p.api.of("sendMessage").some((m) => m.text.includes("/login")));
  p.api.push({ text: "/status" });
  await until(() => p.api.of("sendMessage").some((m) => m.text.includes("LINE:")));
  assert.equal(p.child.exitCode, null);
  assert.ok(existsSync(join(p.dir, "bridge.db")) && existsSync(join(p.dir, "line-session.db")));
  const started = Date.now();
  p.signal("SIGTERM");
  assert.equal(await p.exit, 0);
  assert.ok(Date.now() - started < 10_000);
  assert.match(p.out.text, /^\d{4}-\d\d-\d\dT[\d:.]+Z stopped$/m);
  assert.ok(!existsSync(join(p.dir, "bridge.db-wal")) && !existsSync(join(p.dir, "line-session.db-wal")), "closed");
  clean(p.out.text);
});

test("a second signal exits at once", async (t) => {
  const p = await run(t, config);
  p.api.script.sendMessage = ["hang"];
  await until(() => p.api.of("sendMessage").length === 1);
  p.signal("SIGINT");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(p.child.exitCode, null, "waiting for the send in flight");
  const started = Date.now();
  p.signal("SIGINT");
  await p.exit;
  assert.ok(Date.now() - started < 3000);
});

for (const name of ["throw", "reject"]) {
  test(`an unexpected ${name} logs only the class and exits 1`, async (t) => {
    const p = await run(t, config);
    await until(() => p.api.of("getUpdates").length > 0);
    p.signal(name);
    assert.equal(await p.exit, 1);
    assert.match(p.out.text, /fatal error=RangeError/);
    clean(p.out.text);
  });
}

test("log lines carry only whitelisted characters", () => {
  const line = formatLog(new Date(0), "send_failed", { chat: "u…ab12", count: 2, error: "x\n{y}\"://z ข้อความ" });
  assert.equal(line, "1970-01-01T00:00:00.000Z send_failed chat=u…ab12 count=2 error=x??y?????z????????");
});
