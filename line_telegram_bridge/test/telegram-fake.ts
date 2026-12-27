/** A local stand-in for the Bot API: real HTTP, real long polling, real offset confirmation. */
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

export const TOKEN = "123456:SECRET-token_abc";
export const GROUP = -100500;
export const OWNER = 42;

export interface Call {
  method: string;
  /** JSON parameters, or the text fields of a multipart upload. */
  params: Record<string, any>;
  /** The request body as received. */
  body: Buffer;
}

export type Reply =
  | { ok: true; result: unknown }
  | { ok: false; error_code: number; description: string; parameters?: { retry_after: number } }
  | "hang"
  | "drop";

export const fail = (error_code: number, description: string, retry_after?: number): Reply => ({
  ok: false, error_code, description, ...(retry_after === undefined ? {} : { parameters: { retry_after } }),
});

function fields(type: string, body: Buffer): Record<string, any> {
  if (type.startsWith("application/json")) return JSON.parse(body.toString() || "{}");
  const boundary = /boundary=(.*)$/.exec(type)?.[1];
  const out: Record<string, any> = {};
  if (!boundary) return out;
  for (const part of body.toString("utf8").split(`--${boundary}`)) {
    const match = /content-disposition:form-data;name="([^"]+)"(?:;filename=([^\r]*))?\r\n(?:content-type:[^\r]*\r\n)?\r\n([\s\S]*)\r\n$/.exec(part);
    if (!match) continue;
    if (match[2] === undefined) out[match[1]!] = match[3];
    else out.filename = /^"([^"]*)"$/.exec(match[2])?.[1] ?? match[2].split(" ")[0];
  }
  return out;
}

export async function fakeBotApi(t: TestContext) {
  const calls: Call[] = [];
  const urls: string[] = [];
  let updates: any[] = [];
  let waiting: (() => void)[] = [];
  let id = 1000;
  const api = {
    root: "",
    calls,
    urls,
    /** Answers per method, used in order; then the default. */
    script: {} as Record<string, Reply[]>,
    files: {} as Record<string, Buffer>,
    /** Ids of updates the bot has not confirmed yet. */
    unconfirmed: () => updates.map((u) => u.update_id),
    of: (method: string) => calls.filter((c) => c.method === method).map((c) => c.params),
    push(message: Record<string, unknown>) {
      const update_id = id++;
      updates.push({
        update_id,
        message: {
          message_id: update_id, date: 0, chat: { id: GROUP, type: "supergroup" },
          from: { id: OWNER, is_bot: false, first_name: "o" }, ...message,
        },
      });
      for (const wake of waiting.splice(0)) wake();
      return update_id;
    },
  };

  const send = (res: ServerResponse, reply: Reply) => {
    if (reply === "hang") return;
    if (reply === "drop") return void res.destroy();
    res.writeHead(reply.ok ? 200 : reply.error_code, { "content-type": "application/json" });
    res.end(JSON.stringify(reply));
  };

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    urls.push(req.url!);
    const file = /^\/file\/bot[^/]+\/(.*)$/.exec(req.url!);
    if (file) {
      const bytes = api.files[file[1]!];
      res.writeHead(bytes ? 200 : 404);
      return void res.end(bytes);
    }
    const method = req.url!.split("/").pop()!;
    const body = Buffer.concat(chunks);
    const params = fields(req.headers["content-type"] ?? "", body);
    calls.push({ method, params, body });
    const scripted = api.script[method]?.shift();
    if (scripted) return send(res, scripted);
    if (method === "getUpdates") {
      if (params.offset) updates = updates.filter((u) => u.update_id >= params.offset);
      const answer = () => send(res, { ok: true, result: updates });
      if (updates.length) return answer();
      const timer = setTimeout(answer, (params.timeout ?? 0) * 1000);
      waiting.push(() => {
        clearTimeout(timer);
        answer();
      });
      res.on("close", () => clearTimeout(timer));
      return;
    }
    const results: Record<string, unknown> = {
      createForumTopic: { message_thread_id: id++ },
      getChatMemberCount: 2,
      getFile: { file_path: `docs/${params.file_id}`, file_size: api.files[`docs/${params.file_id}`]?.length },
      deleteMessage: true,
      reopenForumTopic: true,
      reopenGeneralForumTopic: true,
    };
    send(res, { ok: true, result: results[method] ?? { message_id: id++ } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  api.root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return api;
}

/** Waits (in real time) until `check` holds. */
export async function until(check: () => unknown, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
