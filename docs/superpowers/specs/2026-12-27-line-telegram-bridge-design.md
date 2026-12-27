# LINE (personal account) ↔ Telegram bridge as a Home Assistant add-on

> The original design, kept for reference. For current behaviour, see [the guide](../../../line_telegram_bridge/DOCS.md).

## Context

Messages people send to a personal LINE account, including groups, should appear in Telegram and be answerable from there. No ready-made project was found that does this, so we write the bridge ourselves on top of existing libraries. The project folder is still empty.

**Agreed**
- Start with a spare LINE account and move to the main one once it is stable
- One private Telegram group, with one topic per LINE chat
- Runs as a Home Assistant add-on (now called an "app" in HA)
- Forward every chat except muted chats and official accounts, with a per-chat on/off

**A risk no design can remove:** this is an unofficial client. LINE may suspend the account, or change the protocol so that the bridge stops working.

## Chosen approach: linejs + grammY in one process

The LINE side uses only **linejs** (`@evex-dev/linejs` 3.6.14, MIT). It can be embedded as a library, supports replies that quote a message and E2EE media, sees messages we send from the phone, and has a cursor for resuming after a restart. The Telegram side uses **grammY**. We do not use yomi, beeper/line or Matrix.

Node 24 runs the TypeScript directly (no build step), with `node:sqlite`, `node:test` and exact dependency versions.

```
LINE ──push──> LinePort ──> inbox ──> Telegram topic
LINE <──send── LinePort <── outbox <── owner's message in a topic
                       SQLite in /data
```

`LinePort` is a thin interface around linejs. It lets us test the bridge rules without connecting to real LINE, and limits what has to change when linejs changes.

## Behaviour

**LINE → Telegram**
- Create a topic on a chat's first message. Group chats show the sender's name first
- v1: text, images, video, audio, files, stickers (as images), locations and replies. Other types show `[message type]` and are never dropped silently
- Messages that cannot be decrypted show `[Could not decrypt, open in LINE]`
- Messages we send from the phone show as "You (from LINE)"
- When someone unsends in LINE, keep the message and add a note

**Telegram → LINE**
- Typing in a topic sends to that chat. Using Reply replies to the original message in LINE
- v1 sends text, images and files. Telegram stickers are sent as emoji
- A failed send is always reported under that message
- Never send read receipts automatically; use `/read` when wanted

**Commands:** `/status`, `/login`, `/chats` in General, and `/on`, `/off`, `/read` in a topic

**Out of scope for v1:** calls, OpenChat, reactions, editing/deleting from Telegram, fetching old history, multiple accounts

## What must be right

1. **No messages lost on restart:** listen to `client.on("event")`, not `"message"`, because the latter drops messages that fail to decrypt. Store the op in the inbox and save `revision` in the same transaction. Do not save straight from `update:syncdata`, because that cursor can be ahead of ops not yet stored. On start, restore `base.poll.sync.talk` before `listen()`. On the very first run, skip messages from before the install time
2. **No duplicates:** unique keys on the LINE message id and Telegram `update_id`. If a send to LINE times out, never retry automatically; report "not sure whether it was sent"
3. **No echo:** messages the bridge sends come back as `SEND_MESSAGE`. Compare ids, and hold our own ops in that chat until the outbox item being sent finishes
4. **Telegram rate limit:** a group accepts about 20 messages/minute from a bot. Send through a queue, respect `retry_after`, and combine waiting text messages in the same topic
5. **File sizes:** the Bot API can download 20 MB and upload 50 MB. Above that, send a notice instead
6. **Login:** QR + PIN sent to General and deleted after use. No LINE password is stored. Use device `ANDROIDSECONDARY`, save the token from `update:authtoken`, and **never loop logins automatically**. When the session is lost, say so and wait for `/login`
7. **Security:** accept only `owner_id` in the configured `chat_id`. Warn if other people are in the group. Open no ports. Never log content, tokens or QR codes. Session files are 0600 and left out of backups (a restore needs a new `/login`)
8. **Recovers by itself:** when the stream dies, reconnect with backoff. Tell Telegram once after more than 5 minutes offline, and once when it is back

## Files

```
repository.yaml
docs/superpowers/specs/2026-12-27-line-telegram-bridge-design.md
line_telegram_bridge/
  config.yaml        options: telegram_bot_token(password), owner_id, chat_id
  Dockerfile         FROM node:24-alpine (pinned version), reads /data/options.json itself
  DOCS.md  translations/{en,th}.yaml  package.json  package-lock.json
  src/main.ts        wires everything together, start/stop
  src/config.ts      validates options
  src/store.ts       SQLite: chats, message_map, inbox, outbox, cursor
  src/line/port.ts   LinePort interface + data types
  src/line/linejs.ts login, session, receive/send, media, mute
  src/telegram.ts    grammY, topics, commands, send queue
  src/bridge.ts      forwarding rules, duplicate and echo protection, reply map
  src/format.ts      message conversion
  test/*.test.ts     use a fake LinePort and fake Telegram
```

Mute state: `Chat.notificationDisabled` for groups and `Contact.settings` for people, reloaded periodically. `/on` and `/off` always win.

## Who does what

- **Sonnet 5.6 (subagent, `model: sonnet`)** writes code and tests one step at a time, with a single writer so that no two agents edit the same file. Each task gets a brief with the files, behaviour and completion criteria from this plan
- **Opus 5.6 (main session)** checks each diff against "What must be right" and runs the tests and typecheck itself instead of trusting the subagent's report. Findings go back to Sonnet until they are fixed, before the next step starts
- Steps that need a QR scan or a token wait for the owner. Step 2 needs no real LINE connection and can go ahead meanwhile, but step 3 waits for the go/no-go result

## Steps

1. **Prove it before building (go/no-go):** `git init`, save the design doc, and write a throwaway spike with the spare account on this machine. All of these must pass:
   - QR login, and restart with the same token
   - Receive/send in 1:1 and group chats, with Letter Sealing on and off
   - Send/receive images, and read the mute state
   - Stop for 10 minutes, then receive the missed messages
   - LINE on the phone and desktop stays logged in

   If it fails: stop, report what failed, and discuss before going on
2. **Core, test-first:** `store`, `format`, `bridge` with fake ports
3. **Connect the real services:** `linejs.ts` and `telegram.ts` with text only first, then replies, media and commands
4. **Package the add-on:** Dockerfile, config, guide. Install as a local app through the `local_apps` folder
5. **Use it for 1–2 weeks** on the spare account, then the owner decides whether to move the main one

Pushing to GitHub is not part of this plan; ask first

## What the owner must do

- Prepare a spare LINE account, a second account to chat with, and a test group
- Create a bot with @BotFather and a Telegram group with Topics, and make the bot an admin with the Manage Topics, Pin and Delete rights
- Enter the bot token on the add-on's configuration page, and scan the QR / confirm the PIN on the phone

## Verification

- **Automated:** `node --test` and `tsc --noEmit`, covering duplicate ops, stopping midway, an echo arriving before the send result, 429, timeouts, other people typing in the group, and messages that cannot be decrypted
- **Live on HA:** 1:1 and group both ways, replies to the right message, images/files, a message sent from the phone appearing once in Telegram, muted chats not arriving, and arriving after `/on`
- **Resilience:** restart the add-on while 20 messages come in, with none lost or duplicated; recover from a network cut; removing the device in LINE gives a notice and no login loop
- **Secrets:** searching the log finds no token, QR code or message content
