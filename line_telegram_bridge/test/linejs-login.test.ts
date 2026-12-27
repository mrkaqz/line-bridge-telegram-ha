import assert from "node:assert/strict";
import { test } from "node:test";
import { LineRejectedError } from "../src/line/port.ts";
import { flush, Gate } from "./fakes.ts";
import { ME, OTHER, setup, textOp } from "./linejs-fakes.test.ts";
import type { FakeBase } from "./linejs-fakes.test.ts";

const cursor = { revision: "10", globalRev: "2", individualRev: "3" };
const callbacks = () => {
  const seen = { qr: [] as Uint8Array[], pin: [] as string[] };
  const shown = new Gate();
  return {
    seen, shown: shown.promise,
    onQr: (png: Uint8Array) => {
      seen.qr.push(png);
      shown.resolve();
    },
    onPin: (pin: string) => void seen.pin.push(pin),
  };
};

/** What the library does on a QR login: events, storage writes, then getProfile. */
function scripted(mid: string, scanned?: Promise<void>) {
  return async function (this: FakeBase) {
    this.emit("qrcall", "https://line.me/R/au/lgn/secret");
    this.emit("pincall", "123456");
    await this.storage.set("refreshToken", "refresh-new");
    this.emit("update:authtoken", "token-new");
    await scanned;
    this.profile = { mid };
  };
}
const read = (w: ReturnType<typeof setup>, slot: "active" | "pending", key: string) => {
  const s = w.store();
  const value = s.get(slot, key);
  s.close();
  return value;
};

test("3: the same account is promoted; QR is a PNG and the PIN is passed on", async (t) => {
  const w = setup(t);
  const line = await w.started();
  const old = w.world.last;
  const cb = callbacks();
  // nobody can scan a QR code that has not been shown
  w.world.hooks.login = scripted(ME, cb.shown);
  await line.login(cb);
  assert.equal(Buffer.from(cb.seen.qr[0]!.subarray(1, 4)).toString(), "PNG");
  assert.deepEqual(cb.seen.pin, ["123456"]);
  assert.equal(read(w, "active", "authToken"), "token-new");
  assert.equal(read(w, "active", "refreshToken"), "refresh-new");
  assert.equal(read(w, "pending", "authToken"), undefined);
  assert.equal(old.base.stopped, true);
  old.base.emit("update:authtoken", "stale");
  await old.base.storage.set("refreshToken", "stale");
  old.client.emit(textOp(11));
  assert.equal(read(w, "active", "authToken"), "token-new");
  assert.equal(read(w, "active", "refreshToken"), "refresh-new");
  assert.equal(w.ops.length, 0);
});

test("3: a first login needs no earlier account", async (t) => {
  const w = setup(t);
  const line = w.make();
  w.world.hooks.login = scripted(ME);
  await line.login(callbacks());
  assert.equal(read(w, "active", "mid"), ME);
  await line.start(null);
  assert.equal(w.world.last.base.authToken, "token-new");
});

test("3: another account is refused and the working session is untouched", async (t) => {
  const w = setup(t);
  const line = await w.started();
  const old = w.world.last;
  w.world.hooks.login = scripted(OTHER);
  await assert.rejects(line.login(callbacks()), LineRejectedError);
  assert.equal(read(w, "active", "authToken"), "token-1");
  assert.equal(read(w, "pending", "authToken"), undefined);
  assert.equal(old.base.stopped, false);
});

test("3: a network failure after the token keeps it pending, durably, and start() verifies it", async (t) => {
  const w = setup(t);
  const line = await w.started();
  w.world.hooks.login = async function (this: FakeBase) {
    this.emit("update:authtoken", "token-new");
    assert.equal(read(w, "pending", "authToken"), "token-new", "durable before getProfile");
    throw new TypeError("fetch failed");
  };
  await line.login(callbacks());
  assert.equal(read(w, "active", "authToken"), "token-1");

  w.world.fail.ready = [new TypeError("fetch failed")];
  await assert.rejects(line.start(cursor));
  assert.equal(read(w, "pending", "authToken"), "token-new");
  await line.start(cursor);
  assert.equal(read(w, "active", "authToken"), "token-new");
  assert.equal(w.world.last.base.authToken, "token-new");
});

test("3: a pending session of another account is discarded at start", async (t) => {
  const w = setup(t);
  const line = await w.started();
  w.world.hooks.login = async function (this: FakeBase) {
    this.emit("update:authtoken", "token-other");
    throw new TypeError("fetch failed");
  };
  await line.login(callbacks());
  w.world.mid = OTHER;
  w.world.hooks.ready = async function (this: FakeBase) {
    this.profile = { mid: this.authToken === "token-other" ? OTHER : ME };
  };
  await line.start(cursor);
  assert.equal(read(w, "pending", "authToken"), undefined);
  assert.equal(w.world.last.base.authToken, "token-1");
});

test("3: a failure without a token changes nothing, and is one attempt", async (t) => {
  const w = setup(t);
  const line = await w.started();
  w.world.fail.login = [new TypeError("fetch failed")];
  await assert.rejects(line.login(callbacks()));
  assert.equal(read(w, "active", "authToken"), "token-1");
  assert.equal(w.world.conns.flatMap((c) => c.base.of("login")).length, 1);
});

test("3: login is bounded in time, and stop() aborts it", async (t) => {
  const w = setup(t);
  const line = await w.started();
  w.world.hooks.login = () => new Promise(() => {});
  const timedOut = assert.rejects(line.login(callbacks()));
  await w.clock.advance(6 * 60_000);
  await timedOut;
  const aborted = assert.rejects(line.login(callbacks()));
  await flush();
  await assert.rejects(line.login(callbacks()), /in progress/);
  await line.stop();
  await aborted;
  assert.equal(w.clock.timers.size, 0);
});

/** Real time, for the QR picture being drawn. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
const track = (work: Promise<unknown>) => {
  const state = { done: false };
  void work.finally(() => (state.done = true)).catch(() => {});
  return state;
};

test("3: login does not settle while a QR or PIN callback is still running", async (t) => {
  const w = setup(t);
  const line = w.make();
  const sending = new Gate();
  const shown = new Gate();
  w.world.hooks.login = scripted(ME, shown.promise);
  const login = line.login({
    onQr: () => {
      shown.resolve();
      return sending.promise;
    },
    onPin: () => {},
  });
  const state = track(login);
  await shown.promise;
  await flush();
  assert.equal(state.done, false);
  sending.resolve();
  await login;
});

test("3: a callback that hangs does not hang login", async (t) => {
  const w = setup(t);
  const line = w.make();
  w.world.hooks.login = scripted(ME);
  const state = track(line.login({ onQr: () => {}, onPin: () => new Promise(() => {}) }));
  await w.clock.advance(60_000);
  assert.equal(state.done, true);
});

test("3: no callback starts once login is over", async (t) => {
  const w = setup(t);
  const line = w.make();
  let calls = 0;
  const onQr = () => void calls++;
  w.world.hooks.login = scripted(ME); // ends before the picture is drawn
  await line.login({ onQr, onPin: () => {} });
  w.world.hooks.login = () => new Promise(() => {});
  const aborted = assert.rejects(line.login({ onQr, onPin: () => {} }));
  w.world.last.base.emit("qrcall", "https://line.me/R/au/lgn/secret");
  await line.stop();
  await aborted;
  await settle();
  assert.equal(calls, 0);
});
