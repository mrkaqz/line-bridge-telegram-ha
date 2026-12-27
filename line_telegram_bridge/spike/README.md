# LINE spike (throwaway): go/no-go, step 1

Proves that `linejs` can do what the bridge needs before the real thing is written.
**Use a spare LINE account only.** This is an unofficial client and the account may be suspended.

## What you need

- Node 24.11 or later (below 25), with `npm ci` already run in `line_telegram_bridge/`
- A spare LINE account (logged in on a phone and, if possible, on LINE desktop too)
- One other account that is a friend of the spare account
- One test group with both accounts in it
- A small `.jpg`/`.png` image and a `.pdf`/`.txt` file to send

## Commands

Run these from `line_telegram_bridge/`.

```powershell
node spike/line-spike.ts help
node spike/line-spike.ts login                 # scan the QR once (never retries by itself)
node spike/line-spike.ts login --force         # log in again, replacing the saved session
node spike/line-spike.ts run --show-text       # connect with the saved token and listen
node spike/line-spike.ts run --debug           # also show the library's internal event names
```

Commands during `run` (type `chats` first to get the `<n>` numbers).
You can only send to chats that received a message since this `run` started, and the numbers can change every time you type `chats`.

```
chats                            list chats and their mute state
send <n> <text>
reply <n> <text>                 reply to the last message received in that chat (since this run started)
image <n> <path> [plain|e2ee]    if omitted, chosen from the last message in the chat
file <n> <path> [plain|e2ee]
save                             save the last received media in spike/.data/
status                           last ping/sync, reconnects, cursor
quit                             (or Ctrl+C) save the cursor and exit
```

`spike/.data/session.json` contains the token and E2EE keys. Never share or commit it.
(It is already in `.gitignore`. On Windows, mode 0600 has no real effect.)
`--show-text` prints message text on screen. Do not keep that output if it contains private messages.

## Go/no-go checklist

Every item must pass. If one fails, stop and discuss it before going on.

| # | Item | How to test | Expected result | Pass? |
|---|---|---|---|---|
| 1 | QR login | `login`, scan, enter the PIN on the phone | Shows `login ok`; `.data/login-qr.png` is deleted | |
| 2 | Restart with the same token | `run`, `quit`, `run` again | Shows `resumed with saved token` and asks for no QR | |
| 3 | 1:1 receive, Letter Sealing on | The other account sends a message | `RECEIVE_MESSAGE in 1:1 … e2ee=yes decrypt=ok` | |
| 4 | 1:1 send/reply, on | `send`, `reply` | Delivered, the reply quotes the right message, and `echo … same id` appears | |
| 5 | Group receive/send, on | Items 3–4 in the group | The same, but with `group` | |
| 6 | 1:1 receive/send, off | Turn Letter Sealing off (Settings > Privacy) on both accounts, `quit`, `run`, repeat items 3–4 | `e2ee=no` and delivered. If the app has no switch for it, note "cannot test" | |
| 7 | Group receive/send, off | Item 6 in the group | The same | |
| 8 | Sent from our own phone | Type in LINE on the spare account's phone | `SEND_MESSAGE out … decrypt=ok` appears | |
| 9 | Receive an image | The other account sends an image (1:1 and group), then `save` | `ct=IMAGE`; the file in `.data/` opens | |
| 10 | Send an image and a file | `image <n> …`, `file <n> …` (1:1 and group) | Opens at the other end. Note the printed route (`e2ee`/`plain`) | |
| 11 | Mute state | Mute 1 friend and 1 group on the phone, wait a little, `chats`, then unmute and `chats` again | `muted=` or `notifSetting=` changes to match. Note which field is right and the raw `Contact.settings` value | |
| 12 | Stopped for 10 minutes, then catching up | Receive at least 1 message first, `quit`, send about 5 messages across 1:1 and group, wait 10 minutes, `run --show-text` | All arrive, no duplicates, decrypted, and `catch-up so far` matches the count | |
| 13 | LINE on phone and desktop stays logged in | Check after item 1 and after all items | Both still logged in, sending and receiving normally | |
| 14 | (Extra) Stream recovers after a drop | Turn the network off for 3 minutes during `run`, turn it on, have a message sent, type `status` | The message arrives without a restart. If not, note it (we then need our own watchdog) | |
| 15 | (Extra) Device removed | Log this device out from the phone, wait 1–2 minutes | Shows `session lost` and exits, with no new QR by itself | |

Do items 6–7 and 14–15 last (item 15 needs a new `login --force`).

## What to report back

The `sync #1: …` line from the first run (what revision 0 returns), any lines starting with `!`,
the raw mute values, and the route used to send images and files.
