import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Bridge, errorName } from "./bridge.ts";
import type { Logger } from "./bridge.ts";
import { readConfig } from "./config.ts";
import { LinejsLine } from "./line/linejs.ts";
import { Store } from "./store.ts";
import { SetupBot, Telegram } from "./telegram.ts";

/** Home Assistant kills the add-on not long after this. */
const STOP_MS = 24_000;

/** One line, and nothing in it that could carry content, a name, a token or a URL. */
export function formatLog(time: Date, event: string, data: Parameters<Logger>[1] = {}): string {
  const clean = (value: unknown) => String(value).replace(/[^A-Za-z0-9_.…-]/g, "?").slice(0, 80);
  const fields = (["chat", "count", "error"] as const)
    .filter((key) => data[key] !== undefined)
    .map((key) => ` ${key}=${clean(data[key])}`);
  return `${time.toISOString()} ${clean(event)}${fields.join("")}`;
}

const log: Logger = (event, data) => void process.stdout.write(`${formatLog(new Date(), event, data)}\n`);

/** Returns how to stop. */
function run(dataDir: string): () => Promise<unknown> {
  const config = readConfig(dataDir);
  const apiRoot = process.env.TELEGRAM_API_ROOT || undefined; // for tests and a local Bot API server
  const base = { token: config.token, apiRoot, log };
  if (!config.ids) {
    const setup = new SetupBot(base);
    setup.start();
    log("setup_mode");
    return () => setup.stop();
  }

  mkdirSync(dataDir, { recursive: true });
  const { ownerId, chatId } = config.ids;
  const telegram = new Telegram({ ...base, chatId });
  const line = new LinejsLine({ sessionPath: join(dataDir, "line-session.db"), log });
  const store = new Store(join(dataDir, "bridge.db"), Date.now());
  const bridge = new Bridge({ store, line, telegram, ownerId, chatId, log });

  // start() registers its handlers before its first await; waiting for LINE would leave /login deaf.
  void bridge.start().catch((error) => fatal(error));
  telegram.start();
  log("started");

  return async () => {
    // Telegram first: polling ends and queued sends are refused while the store is still open.
    await Promise.allSettled([telegram.stop(), bridge.stop()]);
    line.close();
  };
}

let stopping = false;

function fatal(error: unknown): void {
  if (stopping) return; // whatever still runs now may find things closed
  log("fatal", { error: errorName(error) });
  process.exit(1);
}

function main(): void {
  process.on("uncaughtException", fatal);
  process.on("unhandledRejection", fatal);
  let stop: () => Promise<unknown>;
  try {
    stop = run(process.env.DATA_DIR || "/data");
  } catch (error) {
    // Configuration messages are written for the owner; anything else may hold anything.
    const message = error instanceof Error && error.constructor === Error && !("code" in error) ? error.message : "";
    if (message) process.stdout.write(`${message}\n`);
    log("start_failed", { error: errorName(error) });
    process.exit(1);
  }

  const shutdown = () => {
    if (stopping) process.exit(1);
    stopping = true;
    log("stopping");
    setTimeout(() => {
      log("stop_forced");
      process.exit(0);
    }, STOP_MS).unref();
    void stop()
      .catch((error) => log("stop_failed", { error: errorName(error) }))
      .then(() => {
        log("stopped");
        process.exit(0);
      });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (import.meta.main) main();
