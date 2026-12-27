import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { BaseClient } from "@evex-dev/linejs/base";
import { LineRejectedError, LineSessionError } from "../src/line/port.ts";
import { flush, Gate } from "./fakes.ts";
import { FRIEND, ME, OTHER, setup } from "./linejs-fakes.test.ts";
import type { FakeBase } from "./linejs-fakes.test.ts";

const NAME = [..."logoutZ"].map((c) => c.charCodeAt(0));
/** Compact protocol: version, message type, sequence 0, name, result struct. */
const message = (type: number, ...result: number[]) => new Uint8Array([0x82, (type << 5) | 1, 0, NAME.length, ...NAME, ...result]);
const OK = message(2, 0);
/** A TalkException with this code, as field 1 of the result. */
const refused = (code: number) => message(2, 0x1c, 0x15, ...varint(code * 2), 0, 0);
const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) + 128, ...varint(Math.floor(n / 128))]);
const coded = (code: string) => Object.assign(new Error(code), { name: "RequestError", data: { code } });

const rows = (w: ReturnType<typeof setup>) => {
  const s = w.store();
  const keys = ["authToken", "refreshToken", "qrCert", "e2ee:1", "mid", "expire"];
  const found = (["active", "pending"] as const)
    .flatMap((slot) => keys.filter((key) => s.get(slot, key) !== undefined).map((key) => `${slot}.${key}`));
  s.close();
  return found;
};

async function world(t: TestContext) {
  const w = setup(t);
  const line = await w.started();
  const s = w.store();
  for (const [key, value] of [["refreshToken", "refresh-1"], ["qrCert", "cert"], ["e2ee:1", "key"]]) s.set("active", key!, value);
  s.set("pending", "refreshToken", "half-done");
  s.close();
  const answer = { body: OK as Uint8Array | "drop", status: 200 };
  w.world.fetchHook = () => {
    if (answer.body === "drop") throw new TypeError("fetch failed");
    return new Response(answer.body as Uint8Array<ArrayBuffer>, { status: answer.status });
  };
  const logouts = () => w.world.requests.filter((r) => r.url.endsWith("/RS4"));
  return { ...w, line, answer, logouts };
}

test("logout sends the library's logoutZ bytes with this session's token, and forgets all but the account", async (t) => {
  const w = await world(t);
  const old = w.world.last;
  await w.line.logout();
  assert.equal(w.logouts().length, 1);
  assert.equal(w.logouts()[0]!.headers.get("x-line-access"), "token-1");
  // the very request the library would make
  const sent: Uint8Array[] = [];
  const real = new BaseClient({
    device: "ANDROIDSECONDARY",
    fetch: async (info: any, init?: RequestInit) => {
      sent.push(new Uint8Array(await new Request(info, init).arrayBuffer()));
      return new Response(OK as Uint8Array<ArrayBuffer>);
    },
  });
  await real.auth.logoutZ();
  assert.deepEqual(new Uint8Array(await w.logouts()[0]!.arrayBuffer()), sent[0]);
  assert.deepEqual(rows(w), ["active.mid"]);
  assert.equal(old.base.stopped, true);
  assert.ok(!w.statuses.includes("session_lost"));
  await w.clock.advance(20 * 60_000);
  assert.equal(w.world.conns.length, 2, "nothing reconnects; the second one only logged out");
  await assert.rejects(w.line.sendText(FRIEND, "x"), LineSessionError);
  await assert.rejects(w.line.getChat(FRIEND), LineSessionError);
  await assert.rejects(w.line.start(null), LineSessionError);
});

test("why the library's own logoutZ is not used: it reports success when LINE refuses", async () => {
  const real = new BaseClient({ device: "ANDROIDSECONDARY", fetch: async () => new Response(refused(20) as Uint8Array<ArrayBuffer>) });
  assert.equal(await real.auth.logoutZ(), true);
});

for (const [label, arrange] of [
  ["LINE cannot be reached", (w: any) => (w.answer.body = "drop")],
  ["the answer is not readable", (w: any) => (w.answer.body = new Uint8Array([1, 2, 3]))],
  ["LINE answers with another error", (w: any) => (w.answer.body = refused(20))],
  ["LINE answers with an application exception", (w: any) => (w.answer.body = message(3, 0))],
  ["the HTTP status is an error", (w: any) => (w.answer.status = 500)],
  ["the token cannot be checked first", (w: any) => (w.world.fail["talk.getProfile"] = [new TypeError("fetch failed")])],
] as const) {
  test(`logout deletes nothing when ${label}, and start() works as before`, async (t) => {
    const w = await world(t);
    const before = rows(w);
    arrange(w);
    await assert.rejects(w.line.logout(), (e) => !(e instanceof LineSessionError));
    assert.deepEqual(rows(w).filter((r) => r.startsWith("active")), before.filter((r) => r.startsWith("active")));
    await w.line.start(null);
    await flush();
    await w.line.sendText(FRIEND, "still here");
  });
}

for (const [label, arrange] of [
  ["answers logout with NOT_AUTHORIZED_DEVICE", (w: any) => (w.answer.body = refused(8))],
  ["already rejects the token", (w: any) => (w.world.fail["talk.getProfile"] = [coded("NOT_AVAILABLE_SESSION")])],
] as const) {
  test(`logout counts as done when LINE ${label}`, async (t) => {
    const w = await world(t);
    arrange(w);
    await w.line.logout();
    assert.deepEqual(rows(w), ["active.mid"]);
  });
}

test("a token refresh or storage write that arrives late is not stored", async (t) => {
  const w = await world(t);
  const old = w.world.last.base;
  await w.line.logout();
  old.emit("update:authtoken", "token-late");
  await old.storage.set("refreshToken", "refresh-late");
  await old.storage.set("e2ee:1", "key-late");
  w.world.conns.at(-1)!.base.emit("update:authtoken", "token-later");
  assert.deepEqual(rows(w), ["active.mid"]);
});

test("logout waits for a refresh already under way, then deletes what it saved", async (t) => {
  const w = await world(t);
  const gate = new Gate();
  w.world.hooks["auth.tryRefreshToken"] = async function (this: FakeBase) {
    await gate.promise;
    await this.storage.set("refreshToken", "refresh-2");
    this.emit("update:authtoken", "token-2");
  };
  const refreshing = (w.world.last.base as any).auth.tryRefreshToken();
  const done = w.line.logout();
  await flush();
  assert.equal(w.logouts().length, 0);
  gate.resolve();
  await Promise.all([refreshing, done]);
  assert.equal(w.logouts()[0]!.headers.get("x-line-access"), "token-2");
  assert.deepEqual(rows(w), ["active.mid"]);
});

test("a send during logout waits for the outcome, and the stream's auth errors raise no alarm", async (t) => {
  const w = await world(t);
  const gate = new Gate<Response>();
  w.world.fetchHook = () => gate.promise;
  const done = w.line.logout();
  await flush();
  const send = assert.rejects(w.line.sendText(FRIEND, "x"), LineSessionError);
  await flush();
  assert.equal(w.world.conns[0]!.base.of("talk.sendMessage").length, 0);
  gate.resolve(new Response(OK as Uint8Array<ArrayBuffer>));
  await Promise.all([done, send]);
  assert.ok(!w.statuses.includes("session_lost"));
});

test("stop() cuts a logout short and nothing is deleted", async (t) => {
  const w = await world(t);
  w.world.fetchHook = () => new Promise<Response>(() => {});
  const done = assert.rejects(w.line.logout());
  await flush();
  await w.line.stop();
  await done;
  assert.ok(rows(w).includes("active.authToken"));
});

test("a logout nobody answers gives up after a bounded time", async (t) => {
  const w = await world(t);
  w.world.fetchHook = () => new Promise<Response>(() => {});
  const done = assert.rejects(w.line.logout());
  await w.clock.advance(31_000);
  await done;
});

test("after logout the same account can log in again and another is refused", async (t) => {
  const w = await world(t);
  await w.line.logout();
  const scan = (mid: string) => async function (this: FakeBase) {
    this.emit("update:authtoken", "token-new");
    this.profile = { mid };
  };
  const callbacks = { onQr: () => {}, onPin: () => {} };
  w.world.hooks.login = scan(OTHER);
  await assert.rejects(w.line.login(callbacks), LineRejectedError);
  assert.deepEqual(rows(w), ["active.mid"]);
  w.world.hooks.login = scan(ME);
  await w.line.login(callbacks);
  await w.line.start(null);
  await flush();
  await w.line.sendText(FRIEND, "back");
});

test("logout is refused during a login, and works with no session at all", async (t) => {
  const w = setup(t);
  const line = w.make();
  await line.logout();
  const gate = new Gate();
  w.world.hooks.login = () => gate.promise;
  const login = line.login({ onQr: () => {}, onPin: () => {} }).catch(() => {});
  await assert.rejects(line.logout());
  gate.resolve();
  await login;
});
