// Fakes for the linejs adapter tests (named *.test.ts only to stay inside the adapter's files).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { BaseClient } from "@evex-dev/linejs/base";
import { LinejsLine } from "../src/line/linejs.ts";
import type { LineConnection, LinejsOptions } from "../src/line/linejs.ts";
import type { LineStatus, RawLineOp } from "../src/line/port.ts";
import { SessionStore } from "../src/line/session.ts";
import { FakeClock, flush } from "./fakes.ts";

export const ME = "u" + "0".repeat(32);
export const FRIEND = "u" + "1".repeat(32);
export const OTHER = "u" + "2".repeat(32);
export const GROUP = "c" + "3".repeat(32);
export const ROOM = "r" + "4".repeat(32);

type Fn = (...args: any[]) => any;

/** The library's own wire format, so that replies are read the way real ones are. */
const { thrift } = new BaseClient({ device: "ANDROIDSECONDARY" });

export class FakeBase {
  thrift = thrift;
  request = {
    endpoint: "legy.line-apps.com",
    getHeader: (): Record<string, string> => ({ "x-line-access": this.authToken ?? "" }),
  };
  listeners = new Map<string, Fn[]>();
  authToken: string | undefined;
  profile: { mid: string } | undefined;
  poll = { sync: { talk: {} as Record<string, number | bigint> } };
  stopped = false;
  storage: any;
  world: World;
  calls: { name: string; args: any[] }[] = [];
  push = { opStream: { close() {} }, sqStream: { close() {} } };
  loginProcess = {
    ready: async () => this.run("ready", [], async () => void (this.profile = { mid: this.world.mid })),
    login: async (opts: unknown) => this.run("login", [opts], async () => {}),
  };
  talk: any;
  e2ee: any;
  obs: any;
  relation: any;
  auth: any;
  constructor(world: World, storage: unknown) {
    this.world = world;
    this.storage = storage;
    const api = (prefix: string, defaults: Record<string, Fn>) =>
      Object.fromEntries(Object.entries(defaults).map(([name, fn]) =>
        [name, (...args: any[]) => this.run(`${prefix}.${name}`, args, fn)]));
    this.talk = api("talk", {
      getProfile: async () => ({ mid: this.world.mid }),
      sendMessage: async () => {
        this.log("request", { methodName: "sendMessage" });
        return { id: "900" };
      },
      sendChatChecked: async () => {},
      negotiateE2EEPublicKey: async () => ({ specVersion: 2 }),
      getLastE2EEGroupSharedKey: async () => ({}),
      getContactsV2: async ({ mids }: { mids: string[] }) => ({
        contacts: Object.fromEntries(mids.map((mid) => [mid, { contact: { mid, displayName: `name-${mid.slice(-1)}`, settings: 0 } }])),
      }),
      getContacts: async () => [],
      getAllChatMids: async () => ({ memberChatMids: [], invitedChatMids: [] }),
      getChats: async () => ({ chats: [{ chatName: "Team", notificationDisabled: false }] }),
    });
    this.auth = api("auth", { tryRefreshToken: async () => {} });
    this.relation = api("relation", {
      getContactsV3: async () => ({ responses: [] }),
      getUserFriendIds: async () => ({ userFriendMids: [], nextUserPageToken: "" }),
    });
    this.e2ee = api("e2ee", {
      decryptE2EEMessage: async (m: any) => {
        m.text = "decrypted";
        return m;
      },
      decryptE2EEDataMessage: async () => ({ fileName: "secret.pdf" }),
    });
    this.obs = {
      prefix: "https://obs.line-apps.com/",
      ...api("obs", {
        uploadMediaByE2EE: async () => {
          this.log("request", { methodName: "sendMessage" });
          return { id: "901" };
        },
        uploadObjTalk: async (to: string) => {
          const res = await this.fetch(`https://obs.line-apps.com/r/talk/m/reqseq?to=${to.length}`, { method: "POST", body: "x" });
          return { objId: res.headers.get("x-obs-oid") ?? "" };
        },
        downloadMediaByE2EE: async () => new File([new Uint8Array([0xff, 0xd8, 0xff, 1])], "undefined"),
        downloadMessageData: async ({ messageId }: { messageId: string }) =>
          new File([await (await this.fetch(`https://obs.line-apps.com/r/talk/m/${messageId}`)).blob()], "undefined"),
      }),
    };
  }
  async run(name: string, args: any[], fallback: Fn): Promise<any> {
    this.calls.push({ name, args });
    const error = this.world.fail[name]?.shift();
    if (error) throw error;
    const hook = this.world.hooks[name];
    return hook ? hook.call(this, ...args) : fallback(...args);
  }
  of(name: string) {
    return this.calls.filter((c) => c.name === name).map((c) => c.args);
  }
  on(event: string, fn: Fn) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn]);
  }
  emit(event: string, arg: unknown) {
    for (const fn of this.listeners.get(event) ?? []) fn(arg);
  }
  log(type: string, data?: unknown) {
    this.emit("log", { type, data });
  }
  createPolling() {
    return { stopLegyPusher: () => void (this.stopped = true) };
  }
  async getReqseq() {
    return 1;
  }
  fetch = async (info: string | URL | Request, init?: RequestInit): Promise<Response> =>
    this.world.fetch(new Request(info, init));
}

export class FakeClient {
  handlers: Fn[] = [];
  listening = false;
  on(_event: "event", fn: Fn) {
    this.handlers.push(fn);
  }
  listen() {
    this.listening = true;
  }
  /** Like the library: listeners first, then it decrypts the very same object in place. */
  emit(op: any) {
    for (const fn of this.handlers) fn(op);
    if (op.message) {
      op.message.text = "MUTATED";
      op.message.chunks = undefined;
    }
  }
}

export interface Conn {
  base: FakeBase;
  client: FakeClient;
}

export class World {
  mid = ME;
  conns: Conn[] = [];
  fail: Record<string, unknown[]> = {};
  hooks: Record<string, Fn | undefined> = {};
  requests: Request[] = [];
  fetchHook: ((request: Request) => Response | Promise<Response>) | undefined;
  fetch(request: Request): Response | Promise<Response> {
    this.requests.push(request);
    return this.fetchHook?.(request) ?? new Response("ok", { headers: { "x-obs-oid": "12345" } });
  }
  create = (storage: unknown): LineConnection => {
    const base = new FakeBase(this, storage);
    const client = new FakeClient();
    this.conns.push({ base, client });
    return { base, client } as unknown as LineConnection;
  };
  get last(): Conn {
    return this.conns.at(-1)!;
  }
}

export function setup(t: TestContext, options: Partial<LinejsOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "linejs-"));
  const path = join(dir, "session.sqlite");
  const clock = new FakeClock();
  const world = new World();
  const ops: RawLineOp[] = [];
  const statuses: LineStatus[] = [];
  const logs: string[] = [];
  const adapters: LinejsLine[] = [];
  const make = () => {
    const line = new LinejsLine({
      sessionPath: path, createConnection: world.create, clock,
      log: (event, data) => logs.push(`${event} ${JSON.stringify(data ?? {})}`),
      ...options,
    });
    line.onOp((op) => ops.push(op));
    line.onStatus((s) => statuses.push(s));
    adapters.push(line);
    return line;
  };
  const store = () => new SessionStore(path);
  t.after(async () => {
    for (const line of adapters) {
      await line.stop();
      line.close();
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    path, clock, world, ops, statuses, logs, make, store,
    /** Puts a saved session in place, as a previous login would. */
    seed(mid = ME, token = "token-1") {
      const s = store();
      s.set("active", "authToken", token);
      s.set("active", "mid", mid);
      s.close();
    },
    async started(cursor: { revision: string; globalRev: string; individualRev: string } | null = { revision: "10", globalRev: "2", individualRev: "3" }) {
      this.seed();
      const line = make();
      await line.start(cursor);
      await flush();
      return line;
    },
  };
}

export function textOp(revision: number, extra: Record<string, unknown> = {}) {
  return {
    type: "RECEIVE_MESSAGE",
    revision,
    createdTime: 1_000_100,
    message: {
      id: `${revision}000`, from: FRIEND, to: ME, toType: "USER", contentType: "NONE",
      text: `t${revision}`, contentMetadata: {}, createdTime: 1_000_100, ...extra,
    },
  };
}

/** One push sync response: the library logs it, then enqueues the operations. */
export function sync(conn: Conn, ops: any[], extra: { full?: number; globalRev?: number; individualRev?: number } = {}) {
  conn.base.log("sync_result", {
    res: {
      success: {
        fullSyncResponse: extra.full === undefined ? undefined : { nextRevision: extra.full },
        operationResponse: {
          operations: ops,
          globalEvents: extra.globalRev === undefined ? undefined : { lastRevision: extra.globalRev },
          individualEvents: extra.individualRev === undefined ? undefined : { lastRevision: extra.individualRev },
        },
      },
    },
  });
}
