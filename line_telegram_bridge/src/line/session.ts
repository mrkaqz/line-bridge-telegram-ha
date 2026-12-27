/** LINE session storage: tokens, E2EE keys, QR certificate and account mid, in a SQLite file of its own. */
import { chmodSync, closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { deserialize, serialize } from "node:v8";
import { BaseStorage } from "@evex-dev/linejs/storage";
import { LineRejectedError } from "./port.ts";

/** "pending" holds a new login until it is known to belong to the same account. */
export type Slot = "active" | "pending";

type Value = BaseStorage["get"] extends (key: string) => Promise<infer V> ? Exclude<V, undefined> : never;

export class SessionStore {
  #db: DatabaseSync;

  constructor(path: string) {
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
    this.#db = new DatabaseSync(path);
    this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS kv (slot TEXT, key TEXT, value BLOB, PRIMARY KEY (slot, key))`);
  }

  get(slot: Slot, key: string): any {
    const row = this.#db.prepare("SELECT value FROM kv WHERE slot = ? AND key = ?").get(slot, key);
    return row ? deserialize(row.value as Uint8Array) : undefined;
  }

  set(slot: Slot, key: string, value: unknown): void {
    this.#db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?, ?)").run(slot, key, serialize(value));
  }

  delete(slot: Slot, key: string): void {
    this.#db.prepare("DELETE FROM kv WHERE slot = ? AND key = ?").run(slot, key);
  }

  clear(slot: Slot): void {
    this.#db.prepare("DELETE FROM kv WHERE slot = ?").run(slot);
  }

  /** Starts an empty pending slot; the certificate (no PIN next time) and request counter carry over. */
  beginPending(): void {
    this.clear("pending");
    this.#db.exec("INSERT INTO kv SELECT 'pending', key, value FROM kv WHERE slot = 'active' AND key IN ('qrCert', 'reqseq')");
  }

  /** Makes the pending session the active one, atomically. Another account is discarded and refused. */
  promote(mid: string): void {
    const current = this.get("active", "mid");
    if (current !== undefined && current !== mid) {
      this.clear("pending");
      throw new LineRejectedError("LINE login belongs to a different account");
    }
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.exec(`DELETE FROM kv WHERE slot = 'active' AND key IN ('authToken', 'refreshToken', 'expire');
        INSERT OR REPLACE INTO kv SELECT 'active', key, value FROM kv WHERE slot = 'pending';
        DELETE FROM kv WHERE slot = 'pending'`);
      this.set("active", "mid", mid);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /** A logout: everything goes, in both slots, except which account this bridge belongs to. */
  forget(): void {
    this.#db.exec("DELETE FROM kv WHERE NOT (slot = 'active' AND key = 'mid'); PRAGMA wal_checkpoint(TRUNCATE)");
  }

  /** The library's view of one slot. Writes from a client that is no longer alive are dropped. */
  storage(slot: Slot, alive: () => boolean = () => true): BaseStorage {
    return new SlotStorage(this, slot, alive);
  }

  durability(): { journal: unknown; synchronous: unknown } {
    return {
      journal: this.#db.prepare("PRAGMA journal_mode").get()?.journal_mode,
      synchronous: this.#db.prepare("PRAGMA synchronous").get()?.synchronous,
    };
  }

  close(): void {
    this.#db.close();
  }
}

class SlotStorage extends BaseStorage {
  #store: SessionStore;
  #slot: Slot;
  #alive: () => boolean;

  constructor(store: SessionStore, slot: Slot, alive: () => boolean) {
    super();
    this.#store = store;
    this.#slot = slot;
    this.#alive = alive;
  }
  async set(key: string, value: Value): Promise<void> {
    if (this.#alive()) this.#store.set(this.#slot, key, value);
  }
  async get(key: string): Promise<Value | undefined> {
    return this.#store.get(this.#slot, key);
  }
  async delete(key: string): Promise<void> {
    if (this.#alive()) this.#store.delete(this.#slot, key);
  }
  async clear(): Promise<void> {
    if (this.#alive()) this.#store.clear(this.#slot);
  }
  async migrate(): Promise<void> {
    throw new Error("session storage cannot be migrated");
  }
}
