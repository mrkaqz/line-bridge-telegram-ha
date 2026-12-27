import assert from "node:assert/strict";
import { test } from "node:test";
import { LineSessionError } from "../src/line/port.ts";
import { flush } from "./fakes.ts";
import { FRIEND, GROUP, OTHER, setup } from "./linejs-fakes.test.ts";

const mids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => prefix + String(i).padStart(32, "0"));
const coded = (code: string) => Object.assign(new Error(code), { name: "RequestError", data: { code } });
const netError = () => new TypeError("fetch failed");

test("listChats: unblocked friends and joined groups, paged and batched one at a time", async (t) => {
  const w = setup(t);
  const line = await w.started();
  const friends = mids("u", 250);
  const groups = mids("c", 150);
  w.world.hooks["relation.getUserFriendIds"] = ({ request }: any) => request.userPageToken
    ? { userFriendMids: friends.slice(200), nextUserPageToken: "" }
    : { userFriendMids: friends.slice(0, 200), nextUserPageToken: "p2" };
  w.world.hooks["talk.getAllChatMids"] = () => ({ memberChatMids: groups, invitedChatMids: [GROUP] });
  w.world.hooks["talk.getChats"] = ({ chatMids }: any) =>
    ({ chats: chatMids.map((chatMid: string) => ({ chatMid, chatName: `g${chatMid.slice(-3)}` })) });
  w.world.hooks["talk.getContactsV2"] = ({ mids }: any) => ({
    contacts: Object.fromEntries(mids.map((mid: string) =>
      [mid, { contact: { mid, displayName: "d", displayNameOverridden: mid === friends[0] ? "My name" : "" } }])),
  });
  const list = await line.listChats();
  assert.equal(list.length, 400);
  assert.deepEqual(list[0], { mid: friends[0], kind: "user", name: "My name" });
  assert.deepEqual(list[1], { mid: friends[1], kind: "user", name: "d" });
  assert.deepEqual(list[250], { mid: groups[0], kind: "group", name: "g000" });
  const base = w.world.last.base;
  assert.deepEqual(base.of("relation.getUserFriendIds").map(([a]) => a.request), [
    { blockStatus: "NOT_BLOCK" }, { blockStatus: "NOT_BLOCK", userPageToken: "p2" },
  ]);
  assert.deepEqual(base.of("talk.getContactsV2").map(([a]) => a.mids.length), [100, 100, 50]);
  assert.deepEqual(base.of("talk.getAllChatMids"), [[{ request: { withMemberChats: true }, syncReason: "INTERNAL" }]]);
  assert.deepEqual(base.of("talk.getChats").map(([a]) => a.chatMids.length), [100, 50]);
});

test("listChats: getContacts is the fallback when getContactsV2 is refused, not when the network fails", async (t) => {
  const w = setup(t);
  const line = await w.started();
  w.world.hooks["relation.getUserFriendIds"] = () => ({ userFriendMids: [FRIEND] });
  w.world.hooks["talk.getContacts"] = () => [{ mid: FRIEND, displayName: "Old way" }];
  w.world.fail["talk.getContactsV2"] = [netError()];
  await assert.rejects(line.listChats());
  assert.equal(w.world.last.base.of("talk.getContacts").length, 0);
  w.world.fail["talk.getContactsV2"] = [coded("NOT_AVAILABLE_METHOD")];
  assert.deepEqual(await line.listChats(), [{ mid: FRIEND, kind: "user", name: "Old way" }]);
});

test("listChats is cached for 10 minutes and dropped by a login", async (t) => {
  const w = setup(t);
  const line = await w.started();
  w.world.hooks["relation.getUserFriendIds"] = () => ({ userFriendMids: [OTHER] });
  const asked = () => w.world.conns.flatMap((c) => c.base.of("relation.getUserFriendIds")).length;
  await line.listChats();
  await line.listChats();
  assert.equal(asked(), 1);
  await w.clock.advance(10 * 60_000);
  await line.listChats();
  assert.equal(asked(), 2);
  w.world.hooks["login"] = function (this: any) {
    this.authToken = "token-2";
    this.profile = { mid: this.world.mid };
    this.emit("update:authtoken", "token-2");
  };
  await line.login({ onQr: () => {}, onPin: () => {} });
  await line.start(null);
  await flush();
  await line.listChats();
  assert.equal(asked(), 3);
});

test("listChats: a dead session is a LineSessionError, and names and mids are not logged", async (t) => {
  const w = setup(t);
  const line = await w.started();
  w.world.fail["relation.getUserFriendIds"] = [netError(), coded("NOT_AUTHORIZED_DEVICE")];
  await assert.rejects(line.listChats(), (e) => !(e instanceof LineSessionError));
  await assert.rejects(line.listChats(), LineSessionError);
  assert.ok(!w.logs.join().includes(FRIEND));
});

test("listChats without a session", async (t) => {
  const w = setup(t);
  const line = w.make();
  await assert.rejects(line.start(null), LineSessionError);
  await assert.rejects(line.listChats(), LineSessionError);
});
