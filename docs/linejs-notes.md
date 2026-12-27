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

## `/enc` returns 404 (seen live 2026-12-27)

- Symptom: the QR scan succeeds, but `getProfile` fails with `status=404 bodyLength=0`.
- Cause: LINE's `/enc` gateway has rejected requests since 2026-11-18 ([linejs #280](https://github.com/evex-dev/linejs/issues/280)). The token is not bad.
- Workaround recommended by the linejs maintainers: `new BaseClient({ legy: { encrypted: false } })`. It is still HTTPS and Letter Sealing is unchanged, but LINE's extra encryption layer is gone. The real adapter must set this too.
- **Do not scan the QR again when this happens.** A new login invalidates the previous token. Save the token before calling `ready()`.

## Results against real LINE (2026-12-27, linejs 3.6.14, `ANDROIDSECONDARY`, `legy.encrypted: false`)

| Item | Result |
|---|---|
| QR login and restart with the same token | Pass (no QR asked after a restart) |
| First sync from revision 0 | Returns `fullSync` with `nextRevision` and 0 ops; no old history follows |
| Restoring the cursor on restart | New ops keep arriving; messages missed while stopped were not covered by this check |
| 1:1 with Letter Sealing on, receive and send | Pass, decrypts both ways |
| Echo of our own sent message | Its id matches the `sendMessage` result; arrived 15 ms after the send finished (measured once, the order may swap) |
| Group with Letter Sealing on, receive and send | Pass, decrypts, echo id matches (+68 ms) |
| Joining a new group | The system message arrives as `RECEIVE_MESSAGE` of type `CHATEVENT`; the adapter must class it as `other` and not forward it |
| `getNotificationSettings` | Accepts only user mids; one group mid makes the whole request fail with `ILLEGAL_ARGUMENT`. For groups use `Chat.notificationDisabled` |
| Receiving an image in a group (E2EE) | Pass, complete JPEG, but `File.name` is the string `"undefined"`; the adapter must name it |
| Reply in a group | Pass, `relatedMessageId` matches the original message |
| Sending an image and a file in a group (E2EE) | Pass, both open at the other end. The `sendMessage` result never has an `OID`; read it from the `Obs.uploadObjectForServiceResponse` log instead |
| Mute state | Pass. Groups: `Chat.notificationDisabled`. People: `Contact.settings & 1`, which matches `getNotificationSettings`. Changes take about 1 minute to show |
| Stopped for about 10 minutes, then catching up | Pass, 6 of 6 messages (1:1 and group), no duplicates, in order, decrypted |
| LINE on the phone and desktop | Stayed logged in |

**Outcome: go/no-go passed.**

Not tested: Letter Sealing off, recovery after a network loss, device removal, video/audio/stickers/unsend.
