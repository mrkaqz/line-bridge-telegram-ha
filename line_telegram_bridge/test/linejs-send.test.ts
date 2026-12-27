import assert from "node:assert/strict";
import { test } from "node:test";
import { BaseClient } from "@evex-dev/linejs/base";
import type { LineConnection } from "../src/line/linejs.ts";
import { LineRejectedError, LineSessionError } from "../src/line/port.ts";
import { flush, Gate } from "./fakes.ts";
import { FakeClient, FRIEND, GROUP, ME, OTHER, ROOM, setup, sync, textOp } from "./linejs-fakes.test.ts";

const lineError = (code: string) =>
  Object.assign(new Error("Request internal failed"), { name: "RequestError", data: { code } });
const media = { type: "image" as const, bytes: new Uint8Array([0xff, 0xd8, 0xff]), filename: "p.jpg", mime: "image/jpeg" };
const submit = function (this: { log(type: string, data: unknown): void }) {
  this.log("request", { methodName: "sendMessage" });
};

test("9: text to an encrypting peer is encrypted from the start, with reply", async (t) => {
  const w = setup(t);
  const line = await w.started();
  assert.deepEqual(await line.sendText(FRIEND, "hi", { replyTo: "7" }), { messageId: "900" });
  assert.deepEqual(w.world.last.base.of("talk.sendMessage")[0]![0], { to: FRIEND, text: "hi", relatedMessageId: "7", e2ee: true });
});

test("9: a peer without E2EE is sent plain", async (t) => {
  const w = setup(t);
  const line = await w.started();
  w.world.hooks["talk.negotiateE2EEPublicKey"] = () => ({ specVersion: -1 });
  await line.sendText(FRIEND, "hi");
  assert.equal(w.world.last.base.of("talk.sendMessage")[0]![0].e2ee, undefined);
});

test("9: a chat seen encrypted never goes plain, even after a sticker or a restart", async (t) => {
  const w = setup(t);
  const line = await w.started();
  const conn = w.world.last;
  const ops = [
    textOp(11, { to: GROUP, toType: "GROUP", chunks: [Buffer.from([1])] }),
    textOp(12, { to: GROUP, toType: "GROUP", contentType: "STICKER" }),
    textOp(13, { to: GROUP, toType: "GROUP" }),
  ];
  sync(conn, ops);
  for (const op of ops) conn.client.emit(op);
  w.world.fail["talk.getLastE2EEGroupSharedKey"] = [lineError("NOT_FOUND")];
  await line.sendText(GROUP, "hi");
  const again = w.make();
  await again.start(null);
  await again.sendText(GROUP, "hi");
  for (const c of w.world.conns) for (const [sent] of c.base.of("talk.sendMessage")) assert.equal(sent.e2ee, true);
});

test("9: a group seen only in plain text, with no key, is sent plain", async (t) => {
  const w = setup(t);
  const line = await w.started();
  const conn = w.world.last;
  const op = textOp(11, { to: GROUP, toType: "GROUP" });
  sync(conn, [op]);
  conn.client.emit(op);
  w.world.fail["talk.getLastE2EEGroupSharedKey"] = [lineError("NOT_FOUND")];
  await line.sendText(GROUP, "hi");
  assert.equal(conn.base.of("talk.sendMessage")[0]![0].e2ee, undefined);
});

test("9: anything before submission is a definite failure", async (t) => {
  const w = setup(t);
  const line = await w.started();
  w.world.fail["talk.negotiateE2EEPublicKey"] = [new TypeError("fetch failed"), lineError("NOT_AUTHORIZED_DEVICE")];
  await assert.rejects(line.sendText(FRIEND, "a"), LineRejectedError);
  await assert.rejects(line.sendText(FRIEND, "b"), LineSessionError);
});

test("9: after submission only an explicit LINE error is definite", async (t) => {
  const w = setup(t);
  const line = await w.started();
  const errors: unknown[] = [
    lineError("ABUSE_BLOCK"), new TypeError("fetch failed"),
    new Error("Request internal failed: status=200 method=sendMessage bodyLength=0"),
    new DOMException("aborted", "TimeoutError"),
  ];
  w.world.hooks["talk.sendMessage"] = function (this: never) {
    submit.call(this);
    throw errors.shift();
  };
  await assert.rejects(line.sendText(FRIEND, "a"), LineRejectedError);
  for (let i = 0; i < 3; i++) {
    await assert.rejects(line.sendText(FRIEND, "a"), (e) => !(e instanceof LineRejectedError || e instanceof LineSessionError));
  }
  assert.equal(w.world.last.base.of("talk.sendMessage").length, 4);
});

test("9/11: a hung send times out; if nothing was submitted yet, it can no longer be", async (t) => {
  const w = setup(t);
  const line = await w.started();
  const gate = new Gate();
  let late: unknown;
  w.world.hooks["talk.sendMessage"] = async function (this: never) {
    await gate.promise;
    try {
      submit.call(this);
    } catch (e) {
      late = e;
    }
  };
  const result = assert.rejects(line.sendText(FRIEND, "a"), LineRejectedError);
  await w.clock.advance(120_000);
  await result;
  gate.resolve();
  await flush();
  assert.ok(late, "the late submission must be stopped");
});

test("9: a hung send after submission is uncertain", async (t) => {
  const w = setup(t);
  const line = await w.started();
  w.world.hooks["talk.sendMessage"] = function (this: never) {
    submit.call(this);
    return new Promise(() => {});
  };
  const result = assert.rejects(line.sendText(FRIEND, "a"), (e) => !(e instanceof LineRejectedError));
  await w.clock.advance(120_000);
  await result;
});

test("9: media routes; rooms and plain peers upload plain", async (t) => {
  const w = setup(t);
  const line = await w.started();
  assert.deepEqual(await line.sendMedia(FRIEND, media, { replyTo: "1" }), { messageId: "901" });
  w.world.hooks["talk.negotiateE2EEPublicKey"] = () => ({ specVersion: -1 });
  assert.deepEqual(await line.sendMedia(OTHER, media), { messageId: "12345" });
  assert.equal(w.world.last.base.of("obs.uploadMediaByE2EE").length, 1);
});

test("9: an encrypted room cannot take media, and nothing is uploaded", async (t) => {
  const w = setup(t);
  const line = await w.started();
  const conn = w.world.last;
  const op = textOp(11, { to: ROOM, toType: "ROOM", chunks: [Buffer.from([1])] });
  sync(conn, [op]);
  conn.client.emit(op);
  await assert.rejects(line.sendMedia(ROOM, media), LineRejectedError);
  assert.equal(w.world.requests.length, 0);
});

test("9: a plain upload is the submission: 4xx is definite, 5xx and a missing id are not", async (t) => {
  const w = setup(t);
  const line = await w.started();
  w.world.hooks["talk.negotiateE2EEPublicKey"] = () => ({ specVersion: -1 });
  const answers = [new Response("", { status: 400 }), new Response("", { status: 500 }), new Response("")];
  w.world.fetchHook = () => answers.shift()!;
  await assert.rejects(line.sendMedia(FRIEND, media), LineRejectedError);
  await assert.rejects(line.sendMedia(FRIEND, media), (e) => !(e instanceof LineRejectedError));
  await assert.rejects(line.sendMedia(FRIEND, media), (e) => !(e instanceof LineRejectedError));
});

/** The real library client, with every way to the network replaced. */
function realSetup(t: Parameters<typeof setup>[0], answer: (url: string) => Response | Promise<Response>) {
  const urls: string[] = [];
  let base!: BaseClient;
  const w = setup(t, {
    createConnection: (storage) => {
      base = new BaseClient({ device: "ANDROIDSECONDARY", storage, legy: { encrypted: false } });
      const offline: BaseClient["fetch"] = async (info, init) => {
        const request = new Request(info, init);
        urls.push(request.url);
        return answer(request.url);
      };
      const noPush = async () => { throw new Error("no push in tests"); };
      Object.assign(base, { fetch: offline, fetchPush: noPush });
      base.talk.getProfile = async () => (base.profile = { mid: ME } as never);
      return { base, client: new FakeClient() } as unknown as LineConnection;
    },
  });
  return { w, urls, base: () => base };
}

test("9 (real library): an upload without an object id never sends the message, also concurrently", async (t) => {
  let n = 0;
  const { w, urls, base } = realSetup(t, () =>
    new Response("", { headers: n++ === 0 ? {} : { "x-obs-oid": "55" } }));
  const line = await w.started();
  base().talk.negotiateE2EEPublicKey = async () => ({ specVersion: 2 }) as never;
  const sent: string[] = [];
  base().e2ee.encryptE2EEMessage = async (to: string) => [to] as never;
  base().talk.sendMessage = async ({ to }) => {
    sent.push(to);
    return { id: "1" } as never;
  };
  // whichever upload reaches the server first is the one that fails
  const results = await Promise.allSettled([line.sendMedia(FRIEND, media), line.sendMedia(OTHER, media)]);
  const failed = results.findIndex((r) => r.status === "rejected");
  assert.ok((results[failed] as PromiseRejectedResult).reason instanceof LineRejectedError);
  assert.equal(results[1 - failed]!.status, "fulfilled");
  assert.deepEqual(sent, [[FRIEND, OTHER][1 - failed]]);
  assert.ok(urls.length >= 3);
});

test("9 (real library): the request log marks submission, so a dropped connection is uncertain", async (t) => {
  const { w, urls, base } = realSetup(t, () => { throw new TypeError("fetch failed"); });
  const line = await w.started();
  base().talk.negotiateE2EEPublicKey = async () => ({ specVersion: -1 }) as never;
  await assert.rejects(line.sendText(FRIEND, "hi"), (e) => !(e instanceof LineRejectedError));
  assert.equal(urls.length, 1);
});

test("9: markRead", async (t) => {
  const w = setup(t);
  const line = await w.started();
  await line.markRead(FRIEND, "5");
  assert.deepEqual(w.world.last.base.of("talk.sendChatChecked")[0]![0], { chatMid: FRIEND, lastMessageId: "5", seq: 1 });
});

test("9: a friend who turns Letter Sealing off can still be written to", async (t) => {
  const w = setup(t);
  const line = await w.started();
  const conn = w.world.last;
  const op = textOp(11, { chunks: [Buffer.from([1])] });
  sync(conn, [op]);
  conn.client.emit(op);
  w.world.hooks["talk.negotiateE2EEPublicKey"] = () => ({ specVersion: -1 });
  await line.sendText(FRIEND, "hi");
  assert.equal(conn.base.of("talk.sendMessage")[0]![0].e2ee, undefined);
});
