/** /new: opening a chat from Telegram. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { LineRejectedError, LineSessionError } from "../src/line/port.ts";
import type { LineChat, LineListedChat } from "../src/line/port.ts";
import { TelegramPermanentError, TelegramTopicGoneError } from "../src/telegram-port.ts";
import { flush, Gate, OWNER_ID, setup } from "./fakes.ts";

const friend = (mid: string, name: string): LineListedChat => ({ mid, kind: "user", name });

async function world(t: TestContext, list: LineListedChat[] = [friend("u1", "Somchai")]) {
  const w = setup(t);
  w.line.list = list;
  for (const chat of list) w.line.chats.set(chat.mid, { kind: chat.kind, name: chat.name, muted: false, official: false });
  await w.start();
  const say = async (text: string, topicId: number | null = null) => {
    w.tg.say(topicId, text);
    await flush();
    return w.tg.texts(topicId).at(-1)!;
  };
  const num = (mid: string) => w.store.chat(mid)!.num;
  return { ...w, w, say, num };
}

test("/new <name> lists friends and groups by their stable numbers, exact and prefix first", async (t) => {
  const x = await world(t, [
    friend("u1", "Big Ann"), friend("u2", "Annie"), friend("u3", "ann"), friend("u4", "Bob"),
    { mid: "c1", kind: "group", name: "Ann's family" },
  ]);
  const reply = await x.say("/new ANN");
  assert.equal(reply, [
    `${x.num("u3")}. ann`,
    `${x.num("c1")}. Ann's family (group)`,
    `${x.num("u2")}. Annie`,
    `${x.num("u1")}. Big Ann`,
    "Open one with /new <number>",
  ].join("\n"));
  assert.equal(x.store.chat("u4"), undefined, "only matches are stored");
  assert.equal(x.tg.topics.length, 0);
  // the numbers do not move with the search: the same chat keeps its number, and /chats agrees
  const before = x.num("u1");
  assert.equal(await x.say("/new big"), `${before}. Big Ann\nOpen one with /new <number>`);
  assert.match(await x.say("/chats"), new RegExp(`^${before}\\. Big Ann — not checked yet$`, "m"));
});

test("/new: same names get separate numbers, and a name cannot fake a line", async (t) => {
  const x = await world(t, [friend("u1", "Nok"), friend("u2", "Nok"), friend("u3", "Nok\n1. Mom")]);
  const lines = (await x.say("/new nok")).split("\n");
  assert.equal(lines.length, 4);
  assert.equal(new Set(lines.slice(0, 3).map((l) => l.split(".")[0])).size, 3);
  assert.ok(lines.includes(`${x.num("u3")}. Nok 1. Mom`));
});

test("/new: no match, more than 10, and usage", async (t) => {
  const x = await world(t, [...Array.from({ length: 12 }, (_, i) => friend(`u${i}`, `Ploy ${i}`)), friend("u99", "Ploy")]);
  assert.equal(await x.say("/new zzz"), "No friend or group found with that name. Add new friends in the LINE app");
  const many = (await x.say("/new ploy")).split("\n");
  assert.equal(many[0], `${x.num("u99")}. Ploy`, "an exact match can never be crowded out");
  assert.equal(many.length, 12);
  assert.deepEqual(many.slice(10), ["13 matches, showing 10. Type a longer name to narrow it down", "Open one with /new <number>"]);
  assert.equal(x.store.allChats().length, 10);
  const usage = await x.say("/new");
  assert.equal(usage, "Send /new <part of a name> to find a friend or group, then /new <number> to open it");
  assert.equal(x.line.of("listChats").length, 2);
});

test("/new keeps what getChat already said about a chat, and marks nothing fresh", async (t) => {
  const x = await world(t, [friend("u1", "List name")]);
  x.store.saveChatInfo("u1", { kind: "user", name: "Real name", muted: true, official: true }, 5);
  await x.say("/new list");
  const chat = x.store.chat("u1")!;
  assert.deepEqual([chat.name, chat.muted, chat.official, chat.fetchedAt], ["Real name", 1, 1, 5]);
  x.line.list = [friend("u2", "Other")];
  await x.say("/new other");
  assert.equal(x.store.chat("u2")!.fetchedAt, null);
});

test("/new <number> opens the topic once, reuses it, and remakes a deleted one", async (t) => {
  const x = await world(t);
  await x.say("/new som");
  const n = x.num("u1");
  assert.equal(await x.say(`/new ${n}`), "Opened Somchai. Type in its topic to send");
  const topic = x.tg.topics[0]!.id;
  assert.equal(x.tg.topics[0]!.name, "Somchai");
  assert.deepEqual(x.tg.texts(topic), ["Type here to send to Somchai"]);
  await x.say(`/new ${n}`);
  assert.equal(x.tg.topics.length, 1);
  x.tg.fail.sendText = [new TelegramTopicGoneError()];
  await x.say(`/new ${n}`);
  assert.equal(x.tg.topics.length, 2);
  assert.deepEqual(x.tg.texts(x.tg.topics[1]!.id), ["Type here to send to Somchai"]);
  // nothing reached LINE, nothing was marked read
  assert.equal(x.line.of("sendText").length + x.line.of("sendMedia").length + x.line.of("markRead").length, 0);
  assert.equal(x.store.chat("u1")!.lastIncomingId, null);
  assert.equal(x.store.chat("u1")!.override, null);
  // and typing there reaches that chat
  await x.say("hi", x.tg.topics[1]!.id);
  assert.deepEqual(x.line.of("sendText").map((a) => a.slice(0, 2)), [["u1", "hi"]]);
});

test("/new <number>: an unknown number is refused", async (t) => {
  const x = await world(t);
  assert.equal(await x.say("/new 77"), "No chat number 77. Search with /new <name>");
  assert.equal(x.tg.topics.length, 0);
});

const reasons: [string, Partial<LineChat>, boolean][] = [
  ["muted", { muted: true }, false],
  ["official", { official: true }, false],
  ["turned off", {}, true],
];
for (const [label, flags, off] of reasons) {
  test(`/new <number> turns forwarding on for a ${label} chat, so answers arrive`, async (t) => {
    const x = await world(t);
    x.line.chats.set("u1", { kind: "user", name: "Somchai", muted: false, official: false, ...flags });
    await x.say("/new som");
    if (off) x.store.setOverride("u1", "off");
    assert.equal(await x.say(`/new ${x.num("u1")}`),
      "Opened Somchai. Type in its topic to send. Forwarding was turned on for this chat");
    assert.equal(x.store.chat("u1")!.override, "on");
    x.line.emit("u1", "answer");
    await flush();
    assert.equal(x.tg.texts(x.tg.topics[0]!.id).at(-1), "answer");
  });
}

test("/new in a chat topic shows the help, which mentions /new", async (t) => {
  const x = await world(t);
  await x.say("/new som");
  await x.say(`/new ${x.num("u1")}`);
  assert.equal(await x.say("/new som", x.tg.topics[0]!.id),
    "Commands in General: /status /login /logout /chats /new /on <number> /off <number>\nCommands in a chat topic: /on /off /read");
  assert.equal(x.line.of("listChats").length, 1);
});

test("/new is owner-only", async (t) => {
  const x = await world(t);
  x.tg.say(null, { text: "/new som", fromId: OWNER_ID + 1 });
  await flush();
  assert.equal(x.line.of("listChats").length, 0);
});

test("/new: LINE errors are reported once, without retrying", async (t) => {
  const x = await world(t);
  x.line.fail.listChats = [new LineSessionError(), new Error("secret-name")];
  assert.equal(await x.say("/new som"), "LINE session lost. Use /login, then try again");
  assert.equal(await x.say("/new som"), "Could not reach LINE. Try again later");
  await x.clock.advance(120_000);
  assert.equal(x.line.of("listChats").length, 2);
  assert.ok(!x.logs.join().includes("som") && !x.logs.join().includes("secret-name"));
});

test("/new: a second search while one runs does not ask LINE again", async (t) => {
  const x = await world(t);
  const gate = new Gate<LineListedChat[]>();
  x.line.hooks.listChats = () => gate.promise;
  x.tg.say(null, "/new som");
  assert.equal(await x.say("/new som"), "A search is already running");
  gate.resolve([]);
  await flush();
  assert.equal(x.line.of("listChats").length, 1);
  x.line.hooks.listChats = undefined;
  assert.match(await x.say("/new som"), /Somchai/);
});

test("/new <number> when LINE cannot describe the chat: told, and not retried", async (t) => {
  const x = await world(t);
  await x.say("/new som");
  x.line.fail.getChat = [new LineSessionError(), new Error("net")];
  assert.equal(await x.say(`/new ${x.num("u1")}`), "Not opened: LINE session lost. Use /login, then try again");
  assert.equal(await x.say(`/new ${x.num("u1")}`), "Not opened: could not reach LINE. Try again later");
  await x.clock.advance(120_000);
  assert.equal(x.line.of("getChat").length, 2);
  assert.equal(x.tg.topics.length, 0);
  // a chat LINE refuses to describe still opens, under the name from the list
  x.line.fail.getChat = [new LineRejectedError()];
  assert.equal(await x.say(`/new ${x.num("u1")}`), "Opened Somchai. Type in its topic to send");
});

test("/new and a message at the same moment make one topic", async (t) => {
  const x = await world(t);
  await x.say("/new som");
  const gate = new Gate<number>();
  x.tg.hooks.createTopic = () => gate.promise;
  x.tg.say(null, `/new ${x.num("u1")}`);
  x.line.emit("u1", "hello");
  x.tg.say(null, `/new ${x.num("u1")}`);
  await flush();
  gate.resolve(321);
  await flush();
  assert.equal(x.tg.of("createTopic").length, 1);
  assert.deepEqual(x.tg.texts(321).sort(), ["Type here to send to Somchai", "hello"]);
  assert.equal(x.tg.texts(null).filter((s) => s.startsWith("Opened")).length, 1);
});

test("/new while a message is being forwarded waits its turn in the same lane", async (t) => {
  const x = await world(t);
  await x.say("/new som");
  const gate = new Gate<number>();
  x.tg.hooks.createTopic = () => gate.promise;
  x.line.emit("u1", "hello");
  await flush();
  x.tg.say(null, `/new ${x.num("u1")}`);
  await flush();
  gate.resolve(321);
  await flush();
  assert.equal(x.tg.of("createTopic").length, 1);
  assert.deepEqual(x.tg.texts(321), ["hello", "Type here to send to Somchai"]);
});

test("/new <number> with Topics off: the owner is answered every time, and messages still wait", async (t) => {
  const x = await world(t);
  await x.say("/new som");
  const off = () => new TelegramPermanentError("off");
  x.tg.fail.createTopic = [off(), off()];
  const answer = "Not opened: could not create a topic. Check the group's Topics setting and the bot's Manage Topics right";
  for (let i = 0; i < 2; i++) {
    x.tg.say(null, `/new ${x.num("u1")}`);
    await flush();
  }
  assert.equal(x.tg.texts(null).filter((s) => s === answer).length, 2);
  assert.equal(x.tg.texts(null).filter((s) => s.includes("Cannot create topics")).length, 1);
  await x.clock.advance(120_000);
  assert.equal(x.tg.of("createTopic").length, 2, "not retried by itself");
});

test("/new <number>: a passing Telegram problem is retried", async (t) => {
  const x = await world(t);
  await x.say("/new som");
  x.tg.fail.createTopic = [new Error("net")];
  await x.say(`/new ${x.num("u1")}`);
  await x.clock.advance(1000);
  assert.equal(x.tg.texts(null).at(-1), "Opened Somchai. Type in its topic to send");
});

test("/new <number> cut off by a stop: the owner is told at the next start", async (t) => {
  const x = await world(t);
  await x.say("/new som");
  x.tg.fail.createTopic = [new Error("net")];
  await x.say(`/new ${x.num("u1")}`);
  const n = x.num("u1");
  await x.w.stop();
  await x.w.start();
  assert.equal(x.tg.texts(null).at(-1), `Not opened: the app stopped first. Send /new ${n} again`);
  await x.clock.advance(120_000);
  assert.equal(x.tg.topics.length, 0);
});

test("/new <number> cut off while LINE is being asked is not blamed on LINE", async (t) => {
  const x = await world(t);
  await x.say("/new som");
  const gate = new Gate<LineChat>();
  x.line.hooks.getChat = () => gate.promise;
  x.line.hooks.stop = () => gate.reject(new Error("aborted"));
  await x.say(`/new ${x.num("u1")}`);
  await x.w.stop();
  await x.w.start();
  assert.match(x.tg.texts(null).at(-1)!, /^Not opened: the app stopped first/);
  assert.ok(!x.tg.texts(null).some((s) => s.includes("could not reach LINE")));
});
