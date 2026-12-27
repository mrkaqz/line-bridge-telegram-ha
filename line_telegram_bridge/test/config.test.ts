import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { readConfig } from "../src/config.ts";

const TOKEN = "123456:SECRET-token_abc";

function dir(t: TestContext, options?: unknown): string {
  const path = mkdtempSync(join(tmpdir(), "config-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  if (options !== undefined) {
    writeFileSync(join(path, "options.json"), typeof options === "string" ? options : JSON.stringify(options));
  }
  return path;
}

test("numbers or numeric strings, trimmed", (t) => {
  const expected = { token: TOKEN, ids: { ownerId: 42, chatId: -100500 } };
  assert.deepEqual(readConfig(dir(t, { telegram_bot_token: TOKEN, owner_id: 42, chat_id: -100500 })), expected);
  assert.deepEqual(readConfig(dir(t, { telegram_bot_token: ` ${TOKEN}\n`, owner_id: " 42 ", chat_id: "-100500" })), expected);
});

test("setup mode when an id is missing, empty or zero", (t) => {
  for (const ids of [{}, { owner_id: "", chat_id: "" }, { owner_id: 0, chat_id: -1 }, { owner_id: 42, chat_id: "0" },
    { owner_id: null, chat_id: " " }, { owner_id: 42 }]) {
    assert.deepEqual(readConfig(dir(t, { telegram_bot_token: TOKEN, ...ids })), { token: TOKEN, ids: null }, JSON.stringify(ids));
  }
});

test("bad values name the option in English and never show the token", (t) => {
  const check = (options: unknown, name: string) => {
    assert.throws(() => readConfig(dir(t, options)), (error: Error) => {
      assert.match(error.message, new RegExp(name), error.message);
      assert.doesNotMatch(error.message, /\p{Script=Thai}/u);
      assert.ok(!String(error.stack).includes("SECRET"));
      assert.equal(error.cause, undefined);
      return true;
    });
  };
  check(undefined, "options\\.json");
  check(`{"telegram_bot_token":"${TOKEN}" oops`, "options\\.json");
  check("[]", "options\\.json");
  check({}, "telegram_bot_token");
  check({ telegram_bot_token: "  " }, "telegram_bot_token");
  check({ telegram_bot_token: "SECRET without colon" }, "telegram_bot_token");
  check({ telegram_bot_token: `${TOKEN}/x` }, "telegram_bot_token");
  check({ telegram_bot_token: TOKEN, owner_id: "abc", chat_id: 1 }, "owner_id");
  check({ telegram_bot_token: TOKEN, owner_id: -5, chat_id: 1 }, "owner_id");
  check({ telegram_bot_token: TOKEN, owner_id: 5, chat_id: 1.5 }, "chat_id");
  check({ telegram_bot_token: TOKEN, owner_id: "", chat_id: TOKEN }, "chat_id");
});
