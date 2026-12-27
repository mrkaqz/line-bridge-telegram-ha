import assert from "node:assert/strict";
import { test } from "node:test";
import { createConnection } from "../src/line/linejs.ts";
import { LineRejectedError, LineSessionError } from "../src/line/port.ts";
import { flush, Gate } from "./fakes.ts";
import { FRIEND, GROUP, ME, OTHER, ROOM, setup, sync, textOp } from "./linejs-fakes.test.ts";

const authError = () =>
  Object.assign(new Error("Request internal failed"), { name: "RequestError", data: { code: "NOT_AUTHORIZED_DEVICE" } });
const netError = () => new TypeError("fetch failed");

test("1: the real client is ANDROIDSECONDARY without the /enc gateway", (t) => {
  const w = setup(t);
  const store = w.store();
  const { base } = createConnection(store.storage("active"));
  assert.equal(base.device, "ANDROIDSECONDARY");
  assert.equal(base.legy.encrypted, false);
  store.close();
});

test("2: session storage is durable, and tokens from the library are saved", async (t) => {
  const w = setup(t);
  await w.started();
  const { base } = w.world.last;
  base.emit("update:authtoken", "token-2");
  await base.storage.set("refreshToken", "r");
  const store = w.store();
  assert.equal(store.get("active", "authToken"), "token-2");
  assert.equal(store.get("active", "refreshToken"), "r");
  assert.deepEqual(store.durability(), { journal: "wal", synchronous: 2 });
  store.close();
});

test("4: no session is a session error and never logs in", async (t) => {
  const w = setup(t);
  await assert.rejects(w.make().start(null), LineSessionError);
  assert.equal(w.world.conns.length, 0);
});

test("4: resumes with the token and restores the cursor before listening", async (t) => {
  const w = setup(t);
  await w.started();
  const { base, client } = w.world.last;
  assert.equal(base.authToken, "token-1");
  assert.deepEqual(base.poll.sync.talk, { revision: 10, globalRev: 2, individualRev: 3 });
  assert.equal(client.listening, true);
  assert.equal(base.of("login").length, 0);
});

test("4: start without network is retryable; a dead token is a session error", async (t) => {
  const w = setup(t);
  w.seed();
  const line = w.make();
  w.world.fail.ready = [netError(), authError()];
  await assert.rejects(line.start(null), (e) => !(e instanceof LineSessionError));
  await assert.rejects(line.start(null), LineSessionError);
});

test("4: a first start saves a baseline through an 'other' op, and it survives a restart", async (t) => {
  const w = setup(t);
  await w.started(null);
  sync(w.world.last, [], { full: 500, globalRev: 7, individualRev: 8 });
  await flush();
  assert.equal(w.ops.length, 1);
  assert.equal(w.ops[0]!.kind, "other");
  assert.deepEqual(w.ops[0]!.cursor, { revision: "500", globalRev: "7", individualRev: "8" });
  const line = w.make();
  await line.start(w.ops[0]!.cursor);
  assert.equal(w.world.last.base.poll.sync.talk.revision, 500);
});

test("4/11: starting again replaces the connection and drops its late events", async (t) => {
  const w = setup(t);
  const line = await w.started();
  const old = w.world.last;
  await line.start({ revision: "10", globalRev: "2", individualRev: "3" });
  old.client.emit(textOp(11));
  sync(old, [], { full: 99 });
  old.base.log("[LEGY/PUSH] CONN died on PingId=1");
  await flush();
  assert.equal(old.base.stopped, true);
  assert.equal(w.ops.length, 0);
  assert.equal(w.world.conns.length, 2);
});

test("5: several ops in one sync: no cursor is ahead of an op not yet delivered", async (t) => {
  const w = setup(t);
  await w.started();
  const conn = w.world.last;
  const ops = [textOp(11), textOp(12), textOp(13)];
  sync(conn, ops, { globalRev: 20, individualRev: 30 });
  for (const op of ops) conn.client.emit(op);
  assert.deepEqual(w.ops.map((o) => o.cursor), [
    { revision: "11", globalRev: "2", individualRev: "3" },
    { revision: "12", globalRev: "2", individualRev: "3" },
    { revision: "13", globalRev: "20", individualRev: "30" },
  ]);
});

test("5: ops delivered out of order never move the cursor past a missing one", async (t) => {
  const w = setup(t);
  await w.started();
  const conn = w.world.last;
  const [a, b] = [textOp(11), textOp(12)];
  sync(conn, [a, b]);
  conn.client.emit(b);
  assert.equal(w.ops[0]!.cursor.revision, "10");
});

test("5: a fullSync mid-run is persisted only after the earlier ops", async (t) => {
  const w = setup(t);
  await w.started();
  const conn = w.world.last;
  const op = textOp(11);
  sync(conn, [op]);
  sync(conn, [], { full: 900 });
  await flush();
  assert.equal(w.ops.length, 0);
  conn.client.emit(op);
  await flush();
  assert.deepEqual(w.ops.map((o) => [o.kind, o.cursor.revision]), [["message", "11"], ["other", "900"]]);
});

test("5: a handler that throws stops delivery and reconnects from the last accepted cursor", async (t) => {
  const w = setup(t);
  const line = await w.started();
  const seen: string[] = [];
  line.onOp((op) => {
    if (op.cursor.revision === "12") throw new Error("disk full");
    seen.push(op.cursor.revision);
  });
  const conn = w.world.last;
  const ops = [textOp(11), textOp(12), textOp(13)];
  sync(conn, ops);
  for (const op of ops) conn.client.emit(op);
  assert.deepEqual(seen, ["11"]);
  await w.clock.advance(2000);
  assert.equal(w.world.conns.length, 2);
  assert.equal(w.world.last.base.poll.sync.talk.revision, 11);
});

test("5: ids, direction and kind", async (t) => {
  const w = setup(t);
  await w.started();
  const conn = w.world.last;
  const cases = [
    textOp(11),
    { ...textOp(12, { from: ME, to: FRIEND }), type: "SEND_MESSAGE" },
    textOp(13, { to: GROUP, toType: "GROUP" }),
    textOp(14, { to: ROOM, toType: "ROOM" }),
    textOp(15, { to: GROUP, toType: "GROUP", contentType: "CHATEVENT" }),
    textOp(16, { to: "m" + "5".repeat(32), toType: "SQUARE_CHAT" }),
    { ...textOp(17), type: 999 },
    { ...textOp(18), type: undefined },
  ];
  sync(conn, cases);
  for (const op of cases) conn.client.emit(op);
  assert.deepEqual(w.ops.map((o) => [o.kind, o.chatMid, o.isOwn]), [
    ["message", FRIEND, false], ["message", FRIEND, true], ["message", GROUP, false], ["message", ROOM, false],
    ["other", "", false], ["other", "", false], ["other", "", false], ["other", "", false],
  ]);
  assert.equal(w.ops[0]!.key, "11000");
  assert.equal(w.ops[0]!.messageId, "11000");
});

test("5: unsend ops map to the chat and message id", async (t) => {
  const w = setup(t);
  await w.started();
  const conn = w.world.last;
  const ops = [
    { type: "NOTIFIED_DESTROY_MESSAGE", revision: 11, createdTime: 5, param1: FRIEND, param2: "777" },
    { type: "DESTROY_MESSAGE", revision: 12, createdTime: 5, param1: GROUP, param2: "888" },
    { type: "DESTROY_MESSAGE", revision: 13, createdTime: 5 },
  ];
  sync(conn, ops);
  for (const op of ops) conn.client.emit(op);
  assert.deepEqual(w.ops.map((o) => [o.kind, o.key, o.chatMid, o.messageId, o.isOwn]), [
    ["unsend", "unsend:777", FRIEND, "777", false],
    ["unsend", "unsend:888", GROUP, "888", true],
    ["other", "op:13", "", "", false],
  ]);
});

test("5/6: the payload is taken before the library mutates, and binary and bigint survive", async (t) => {
  const w = setup(t);
  const line = await w.started();
  const conn = w.world.last;
  const chunks = [Buffer.from([0, 255, 128, 1]), "ascii", Buffer.alloc(0)];
  const op = textOp(11, { chunks, text: undefined, createdTime: 2n ** 62n });
  let seen: any;
  w.world.hooks["e2ee.decryptE2EEMessage"] = (m: any) => {
    seen = { chunks: m.chunks, createdTime: m.createdTime };
    m.text = "ok";
    return m;
  };
  sync(conn, [op]);
  conn.client.emit(op);
  const event = await line.decode(w.ops[0]!.payload);
  assert.deepEqual(event.content, { type: "text", text: "ok" });
  assert.deepEqual(seen.chunks, chunks);
  assert.equal(seen.createdTime, 2n ** 62n);
});

async function decodeOne(t: Parameters<typeof setup>[0], message: Record<string, unknown>) {
  const w = setup(t);
  const line = await w.started();
  const conn = w.world.last;
  const op = textOp(11, message);
  sync(conn, [op]);
  conn.client.emit(op);
  return { w, line, payload: w.ops[0]!.payload };
}

test("6: plain text, sender name, reply target", async (t) => {
  const { line, payload } = await decodeOne(t, { relatedMessageId: "5", messageRelationType: "REPLY" });
  assert.deepEqual(await line.decode(payload), {
    messageId: "11000", chatMid: FRIEND, sender: { mid: FRIEND, name: "name-1" },
    content: { type: "text", text: "t11" }, replyToMessageId: "5",
  });
});

test("6: a failing name lookup does not fail the message", async (t) => {
  const { w, line, payload } = await decodeOne(t, {});
  w.world.fail["talk.getContactsV2"] = [netError()];
  assert.equal((await line.decode(payload)).sender.name, `LINE ${FRIEND.slice(-4)}`);
  assert.equal((await line.decode(payload)).sender.name, "name-1");
});

for (const [name, message, content] of [
  ["sticker", { contentType: "STICKER", contentMetadata: { STKID: "52002734" } },
    { type: "sticker", url: "https://stickershop.line-scdn.net/stickershop/v1/sticker/52002734/android/sticker.png" }],
  ["location", { contentType: "LOCATION", location: { latitude: 13.5, longitude: 100.5, title: "here" } },
    { type: "location", latitude: 13.5, longitude: 100.5, title: "here" }],
  ["flex", { contentType: "FLEX" }, { type: "unsupported", name: "FLEX" }],
  ["unknown number", { contentType: 77 }, { type: "unsupported", name: "77" }],
  ["plain file", { contentType: "FILE", contentMetadata: { FILE_NAME: "a.txt", FILE_SIZE: "12" } },
    { type: "media", media: "file", filename: "a.txt", size: 12 }],
  ["encrypted file", { contentType: "FILE", chunks: [Buffer.from([1])] }, { type: "media", media: "file", filename: "secret.pdf" }],
] as const) {
  test(`6: decode ${name}`, async (t) => {
    const { line, payload } = await decodeOne(t, message);
    assert.deepEqual((await line.decode(payload)).content, content);
  });
}

test("6: never decryptable is content; a network failure throws and is retried", async (t) => {
  const { w, line, payload } = await decodeOne(t, { chunks: [Buffer.from([1])] });
  const badTag = new Error("Unsupported state or unable to authenticate data");
  w.world.fail["e2ee.decryptE2EEMessage"] = [netError(), badTag];
  await assert.rejects(line.decode(payload), (e) => !(e instanceof LineRejectedError));
  assert.deepEqual((await line.decode(payload)).content, { type: "undecryptable" });
});

test("6: an unrecognised decrypt error gives up only after many tries", async (t) => {
  const { w, line, payload } = await decodeOne(t, { chunks: [Buffer.from([1])] });
  w.world.hooks["e2ee.decryptE2EEMessage"] = () => { throw new Error("odd"); };
  for (let i = 0; i < 9; i++) await assert.rejects(line.decode(payload));
  assert.deepEqual((await line.decode(payload)).content, { type: "undecryptable" });
});

test("7: media names come from type and bytes, never 'undefined'", async (t) => {
  const { line, payload } = await decodeOne(t, { contentType: "IMAGE", chunks: [Buffer.from([1])] });
  const file = await line.download(await line.decode(payload));
  assert.equal(file.filename, "secret.pdf");
});

test("7: a nameless image gets a name from its bytes", async (t) => {
  const { w, line, payload } = await decodeOne(t, { contentType: "IMAGE", chunks: [Buffer.from([1])] });
  w.world.hooks["e2ee.decryptE2EEDataMessage"] = () => ({ fileName: "undefined" });
  const file = await line.download(await line.decode(payload));
  assert.deepEqual([file.filename, file.mime], ["image-11000.jpg", "image/jpeg"]);
});

test("7: stickers only from the LINE CDN over https", async (t) => {
  const w = setup(t, { fetch: async () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47])) });
  const line = await w.started();
  const event = (url: string) => ({ messageId: "1", chatMid: FRIEND, sender: { mid: FRIEND, name: "n" }, content: { type: "sticker" as const, url } });
  const ok = await line.download(event("https://stickershop.line-scdn.net/x/sticker.png"));
  assert.deepEqual([ok.filename, ok.mime], ["sticker.png", "image/png"]);
  for (const url of ["http://stickershop.line-scdn.net/x", "https://evil.example/x", "https://line-scdn.net.evil.example/x"]) {
    await assert.rejects(line.download(event(url)), LineRejectedError);
  }
});

test("7: gone is rejected, trouble is retried", async (t) => {
  const { w, line, payload } = await decodeOne(t, { contentType: "IMAGE" });
  const event = await line.decode(payload);
  const http = (status: number) => Object.assign(new Error("x"), { name: "ObsError", data: { status } });
  w.world.fail["obs.downloadMessageData"] = [http(404), http(500)];
  await assert.rejects(line.download(event), LineRejectedError);
  await assert.rejects(line.download(event), (e) => !(e instanceof LineRejectedError));
});

test("7: an oversize download stops early and reads as too large", async (t) => {
  const { w, line, payload } = await decodeOne(t, { contentType: "VIDEO" });
  let pulled = 0;
  const chunk = new Uint8Array(1024 * 1024);
  w.world.fetchHook = () => new Response(new ReadableStream({
    pull(c) {
      if (++pulled > 200) return c.close();
      c.enqueue(chunk);
    },
  }));
  const file = await line.download(await line.decode(payload));
  assert.ok(file.bytes.length > 50 * 1024 * 1024);
  assert.ok(pulled < 60);
});

test("7: a media link from the message is capped too, and must be a LINE host", async (t) => {
  const { w, line, payload } = await decodeOne(t, { contentType: "FILE", contentMetadata: { DOWNLOAD_URL: "https://d.line-scdn.net/f" } });
  const event = await line.decode(payload);
  const chunk = new Uint8Array(1024 * 1024);
  let pulled = 0;
  w.world.fetchHook = () => new Response(new ReadableStream({ pull: (c) => (++pulled > 200 ? c.close() : c.enqueue(chunk)) }));
  assert.ok((await line.download(event)).bytes.length > 50 * 1024 * 1024);
  assert.ok(pulled < 60);
});

test("5: ops that follow a fullSync in one response keep their own revision", async (t) => {
  const w = setup(t);
  await w.started();
  const op = textOp(905);
  sync(w.world.last, [op], { full: 900 });
  w.world.last.client.emit(op);
  assert.deepEqual(w.ops.map((o) => o.cursor.revision), ["905", "900"]);
});

test("8: groups, people, official accounts", async (t) => {
  const w = setup(t);
  const line = await w.started();
  w.world.hooks["talk.getChats"] = () => ({ chats: [{ chatName: "G", notificationDisabled: true }] });
  assert.deepEqual(await line.getChat(GROUP), { kind: "group", name: "G", muted: true, official: false });
  w.world.hooks["talk.getContactsV2"] = () => ({
    contacts: { [FRIEND]: { contact: { displayName: "A", displayNameOverridden: "B", settings: 1, capableBuddy: true } } },
  });
  assert.deepEqual(await line.getChat(FRIEND), { kind: "user", name: "B", muted: true, official: true });
  w.world.hooks["talk.getContactsV2"] = () => ({ contacts: { [OTHER]: { contact: { displayName: "C", settings: 8 } } } });
  assert.deepEqual(await line.getChat(OTHER), { kind: "user", name: "C", muted: false, official: false });
  w.world.hooks["relation.getContactsV3"] = () => ({ responses: [{ userType: "BOT" }] });
  assert.equal((await line.getChat(OTHER)).official, true);
});

test("10: connected only once the push stream speaks", async (t) => {
  const w = setup(t);
  await w.started();
  assert.deepEqual(w.statuses, []);
  w.world.last.base.log("[LEGY/PUSH] [PUSH] receives ping frame. pingId:1");
  w.world.last.base.log("[LEGY/PUSH] [PUSH] receives ping frame. pingId:2");
  assert.deepEqual(w.statuses, ["connected"]);
});

test("10: no ping for 100 s rebuilds from the accepted cursor, with capped backoff, without login", async (t) => {
  const w = setup(t);
  await w.started();
  await w.clock.advance(90_000);
  assert.equal(w.world.conns.length, 1);
  w.world.fail.ready = Array.from({ length: 8 }, netError);
  await w.clock.advance(30_000);
  assert.deepEqual(w.statuses, ["disconnected"]);
  await w.clock.advance(10 * 60_000);
  assert.ok(w.world.conns.length >= 10);
  assert.equal(w.world.conns.flatMap((c) => c.base.of("login")).length, 0);
  assert.equal(w.world.conns[0]!.base.stopped, true);
});

for (const [name, type] of [["sync error", "[LEGY/PUSH] sync error:"], ["dead stream", "[LEGY/PUSH] CONN died on PingId=3"], ["pusher that cannot start", "LegyPusherError_cannot_init"]]) {
  test(`10: ${name} rebuilds the connection`, async (t) => {
    const w = setup(t);
    await w.started();
    w.world.last.base.log(type!);
    await w.clock.advance(2000);
    assert.deepEqual(w.statuses, ["disconnected"]);
    assert.equal(w.world.conns.length, 2);
  });
}

test("10: a message the library cannot decrypt does not rebuild the connection", async (t) => {
  const w = setup(t);
  await w.started();
  w.world.last.base.log("LegyPusherError", { error: new Error("No E2EEKey") });
  await w.clock.advance(2000);
  assert.equal(w.world.conns.length, 1);
  assert.deepEqual(w.statuses, []);
});

test("10: the probe finds a dead session and stops for good", async (t) => {
  const w = setup(t);
  await w.started();
  w.world.fail["talk.getProfile"] = [authError()];
  for (let i = 0; i < 30; i++) {
    w.world.last.base.log("[LEGY/PUSH] [PUSH] receives ping frame. pingId:1");
    await w.clock.advance(30_000);
  }
  assert.deepEqual(w.statuses, ["connected", "session_lost"]);
  assert.equal(w.world.conns.length, 1);
  assert.equal(w.clock.timers.size, 0);
});

test("11: stop leaves no timers, and logs carry no content", async (t) => {
  const w = setup(t);
  const line = await w.started();
  const conn = w.world.last;
  conn.base.log("LegyPusherError", { error: new Error(`secret-text ${FRIEND}`) });
  await line.stop();
  assert.equal(w.clock.timers.size, 0);
  assert.equal(conn.base.stopped, true);
  assert.doesNotMatch(w.logs.join("\n"), /secret-text|u1111/);
});

const ping = "[LEGY/PUSH] [PUSH] receives ping frame. pingId:1";

/** How long until a new connection is made, to the second. */
async function delayToReconnect(w: ReturnType<typeof setup>) {
  const before = w.world.conns.length;
  for (let s = 1; s <= 120; s++) {
    await w.clock.advance(1000);
    if (w.world.conns.length > before) return s;
  }
  return Infinity;
}

for (const [name, fail] of [
  ["a sync error", (w: ReturnType<typeof setup>) => {
    sync(w.world.last, []);
    w.world.last.base.log("[LEGY/PUSH] sync error:");
  }],
  ["a failing handler", (w: ReturnType<typeof setup>) => {
    const op = textOp(11);
    sync(w.world.last, [op]);
    w.world.last.client.emit(op);
  }],
] as const) {
  test(`10: ${name} that repeats after every sync is retried ever more slowly`, async (t) => {
    const w = setup(t);
    const line = await w.started();
    line.onOp(() => { throw new Error("disk full"); });
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      fail(w);
      delays.push(await delayToReconnect(w));
    }
    assert.deepEqual(delays, [1, 2, 4, 8, 16, 32, 60, 60]);
  });
}

test("10: a connection healthy for a minute starts the delays over", async (t) => {
  const w = setup(t);
  await w.started();
  for (let i = 0; i < 4; i++) {
    w.world.last.base.log("[LEGY/PUSH] sync error:");
    await delayToReconnect(w);
  }
  for (let i = 0; i < 3; i++) {
    w.world.last.base.log(ping);
    await w.clock.advance(30_000);
  }
  w.world.last.base.log(ping);
  w.world.last.base.log("[LEGY/PUSH] sync error:");
  assert.equal(await delayToReconnect(w), 1);
});

async function pingFor(w: ReturnType<typeof setup>, seconds: number) {
  const conn = w.world.last;
  for (let s = 0; s < seconds; s += 10) {
    conn.base.log(ping);
    await w.clock.advance(10_000);
  }
}

test("10: an announced op that never arrives rebuilds the connection, although pings go on", async (t) => {
  const w = setup(t);
  await w.started();
  sync(w.world.last, [textOp(11)]);
  await pingFor(w, 100);
  assert.equal(w.world.conns.length, 1);
  await pingFor(w, 50);
  assert.equal(w.world.conns.length, 2);
  assert.equal(w.world.last.base.poll.sync.talk.revision, 10);
});

test("10: an idle stream that only pings is left alone", async (t) => {
  const w = setup(t);
  await w.started();
  sync(w.world.last, []);
  await pingFor(w, 600);
  assert.equal(w.world.conns.length, 1);
});

test("10: a parse error with no sync result after it rebuilds the connection", async (t) => {
  const w = setup(t);
  await w.started();
  const error = "[LEGY/PUSH] [PUSH] parse error: secret-text";
  w.world.last.base.log(error);
  sync(w.world.last, []);
  await w.clock.advance(30_000);
  assert.equal(w.world.conns.length, 1);
  w.world.last.base.log(error);
  await w.clock.advance(30_000);
  assert.equal(w.world.conns.length, 2);
  assert.doesNotMatch(w.logs.join("\n"), /secret-text/);
});

test("5: an op that was never announced is logged", async (t) => {
  const w = setup(t);
  await w.started();
  w.world.last.client.emit(textOp(11));
  assert.match(w.logs.join("\n"), /line_op_unannounced/);
});

const coded = (code: string) =>
  Object.assign(new Error("Request internal failed"), { name: "RequestError", data: { code } });
const refused = (e: unknown) => e instanceof LineRejectedError;
const retried = (e: unknown) => !(e instanceof LineRejectedError);

test("6: a key that LINE says is not there gives up after many tries; the network never does", async (t) => {
  const { w, line, payload } = await decodeOne(t, { chunks: [Buffer.from([1])] });
  let error: Error = netError();
  w.world.hooks["e2ee.decryptE2EEMessage"] = () => { throw error; };
  for (let i = 0; i < 30; i++) await assert.rejects(line.decode(payload));
  error = coded("NOT_FOUND");
  for (let i = 0; i < 9; i++) await assert.rejects(line.decode(payload));
  assert.deepEqual((await line.decode(payload)).content, { type: "undecryptable" });
});

test("7: a download LINE keeps refusing is given up; network and server trouble are not", async (t) => {
  const { w, line, payload } = await decodeOne(t, { contentType: "IMAGE" });
  const event = await line.decode(payload);
  const http = (status: number) => Object.assign(new Error("x"), { name: "ObsError", data: { status } });
  let error: Error = netError();
  w.world.hooks["obs.downloadMessageData"] = () => { throw error; };
  for (let i = 0; i < 15; i++) await assert.rejects(line.download(event), retried);
  error = http(503);
  for (let i = 0; i < 15; i++) await assert.rejects(line.download(event), retried);
  error = http(403);
  for (let i = 0; i < 9; i++) await assert.rejects(line.download(event), retried);
  await assert.rejects(line.download(event), refused);
});

test("6: the failure counts are bounded", async (t) => {
  const w = setup(t);
  const line = await w.started();
  const conn = w.world.last;
  w.world.hooks["e2ee.decryptE2EEMessage"] = () => { throw new Error("odd"); };
  const payload = async (n: number) => {
    const op = textOp(n, { chunks: [Buffer.from([1])] });
    sync(conn, [op]);
    conn.client.emit(op);
    return w.ops.at(-1)!.payload;
  };
  const first = await payload(11);
  for (let i = 0; i < 9; i++) await assert.rejects(line.decode(first));
  for (let n = 12; n < 1100; n++) await assert.rejects(line.decode(await payload(n)));
  await assert.rejects(line.decode(first), "its count was evicted");
});

test("8: a chat LINE refuses to describe is rejected for good; network trouble is retried", async (t) => {
  const w = setup(t);
  const line = await w.started();
  w.world.fail["talk.getChats"] = [coded("NOT_A_MEMBER"), coded("ILLEGAL_ARGUMENT"), netError()];
  await assert.rejects(line.getChat(GROUP), LineRejectedError);
  await assert.rejects(line.getChat(ROOM), LineRejectedError);
  await assert.rejects(line.getChat(GROUP), (e) => !(e instanceof LineRejectedError));
  w.world.fail["talk.getContactsV2"] = [coded("NOT_FOUND"), netError(), coded("NOT_AUTHORIZED_DEVICE")];
  await assert.rejects(line.getChat(FRIEND), LineRejectedError);
  await assert.rejects(line.getChat(FRIEND));
  await assert.rejects(line.getChat(FRIEND));
});

test("4: after start() finds no session, sends report a lost session", async (t) => {
  const w = setup(t);
  const line = w.make();
  await assert.rejects(line.start(null), LineSessionError);
  await assert.rejects(line.sendText(FRIEND, "a"), LineSessionError);
});

test("4: after start() finds a dead token, sends report a lost session", async (t) => {
  const w = setup(t);
  w.seed();
  const line = w.make();
  w.world.fail.ready = [authError()];
  await assert.rejects(line.start(null), LineSessionError);
  await assert.rejects(line.sendText(FRIEND, "a"), LineSessionError);
  await assert.rejects(line.markRead(FRIEND, "1"), LineSessionError);
});

test("10: simultaneous token refreshes become one", async (t) => {
  const w = setup(t);
  await w.started();
  const { base } = w.world.last;
  const gate = new Gate();
  w.world.hooks["auth.tryRefreshToken"] = () => gate.promise;
  const both = Promise.all([base.auth.tryRefreshToken(), base.auth.tryRefreshToken()]);
  await flush();
  assert.equal(base.of("auth.tryRefreshToken").length, 1);
  gate.resolve();
  await both;
  await base.auth.tryRefreshToken();
  assert.equal(base.of("auth.tryRefreshToken").length, 2);
});

test("10: a refresh shared with a newer connection hands it the new token, and it is saved", async (t) => {
  const w = setup(t);
  await w.started();
  const old = w.world.last;
  const gate = new Gate();
  w.world.hooks["auth.tryRefreshToken"] = async function (this: typeof old.base) {
    await gate.promise;
    this.emit("update:authtoken", "token-2");
    await this.storage.set("refreshToken", "refresh-2");
  };
  const first = old.base.auth.tryRefreshToken();
  old.base.log("[LEGY/PUSH] sync error:");
  await w.clock.advance(2000);
  const next = w.world.last.base;
  const second = next.auth.tryRefreshToken();
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(next.of("auth.tryRefreshToken").length, 0);
  assert.equal(next.authToken, "token-2");
  const store = w.store();
  assert.equal(store.get("active", "authToken"), "token-2");
  assert.equal(store.get("active", "refreshToken"), "refresh-2");
  store.close();
});

test("10: a refresh that fails on the network, or hangs, is not a lost session", async (t) => {
  const w = setup(t);
  await w.started();
  const { base } = w.world.last;
  w.world.fail["auth.tryRefreshToken"] = [netError()];
  w.world.hooks["talk.getProfile"] = async function (this: typeof base) {
    await this.auth.tryRefreshToken();
  };
  for (let i = 0; i < 12; i++) {
    w.world.last.base.log(ping);
    await w.clock.advance(30_000);
  }
  assert.ok(!w.statuses.includes("session_lost"));
  w.world.hooks["auth.tryRefreshToken"] = () => new Promise(() => {});
  const hung = assert.rejects(base.auth.tryRefreshToken());
  await w.clock.advance(60_000);
  await hung;
});

test("5: an unsend that cannot be mapped is logged without its content", async (t) => {
  const w = setup(t);
  await w.started();
  const op = { type: "NOTIFIED_DESTROY_MESSAGE", revision: 11, createdTime: 5, param1: "secret-text" };
  sync(w.world.last, [op]);
  w.world.last.client.emit(op);
  assert.match(w.logs.join("\n"), /line_unsend_unmapped/);
  assert.doesNotMatch(w.logs.join("\n"), /secret-text/);
});

test("5: a fullSync after a restored cursor is logged; the first baseline is not", async (t) => {
  const w = setup(t);
  await w.started(null);
  sync(w.world.last, [], { full: 500 });
  assert.doesNotMatch(w.logs.join("\n"), /line_full_sync_after_restore/);
  sync(w.world.last, [], { full: 900 });
  assert.match(w.logs.join("\n"), /line_full_sync_after_restore/);
});
