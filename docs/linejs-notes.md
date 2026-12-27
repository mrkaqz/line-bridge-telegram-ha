# linejs 3.6.14: facts that shape the bridge

Read from library source, **not yet observed against LINE**. The go/no-go run confirms or corrects them.

- `client.on("event")` fires for every op; `"message"` skips ops that fail to decrypt. The library decrypts the same object in place right after `"event"`, so serialise the op synchronously in the handler.
- `base.poll.sync.talk` advances before ops are consumed. Persist the cursor from the op being stored.
- `"end"` is never emitted in practice. Detect a dead session with a periodic `getProfile()`.
- The push loop reconnects every ~4 s and never surfaces errors except as `log` events. After `sync error:` it keeps pinging but stops requesting ops, and a stalled socket has no timeout. We need a watchdog on last sync, not on last ping.
- `log` event types and data may contain packet hex and secrets. Never print them.
- `sendMessage` with `e2ee: undefined` sends plaintext first, then retries encrypted. Pass `e2ee: true` for chats known to be encrypted.
- `uploadObjectForService` ignores the HTTP status; an E2EE upload failure can still send a message with an empty `OID`.
- `uploadMediaByE2EE` accepts only `u`/`c` mids. `uploadObjTalk` returns an object id; whether it equals the message id is unverified.
- `FileStorage` writes are not atomic and swallow errors. Use our own `BaseStorage` over SQLite.
- Mute: `Chat.notificationDisabled` (groups), `Contact.settings & 1` (people, inferred), or `talk.getNotificationSettings`. The go/no-go run decides.
