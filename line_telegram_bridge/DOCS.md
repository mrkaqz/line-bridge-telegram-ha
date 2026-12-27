# LINE Telegram Bridge guide

## 1. Risks: read this first

- This add-on connects to LINE with an **unofficial client**. LINE may restrict or suspend the account. **Start with a spare account.**
- Forwarded LINE messages are stored on Telegram's servers and in your group. LINE's end-to-end encryption does not cover that copy.
- The LINE session (token and encryption keys) is stored on your Home Assistant device. Anyone who can access the device or the add-on's data can access the account.

## 2. Create a Telegram bot

1. In Telegram, open a chat with **@BotFather** (the one with the verified badge).
2. Send `/newbot`, then choose a name and a username that ends in `bot`.
3. Copy the **token** and keep it safe. **Never send it to anyone or post it anywhere.** If it leaks, send `/revoke` to @BotFather and use the new token.

## 3. Create the group

1. Create a new private group with only you and the bot. **Do not invite anyone else**, because everyone in the group can read your LINE chats.
2. Turn on **Topics** in the group settings. Do this before the `/id` step, because turning it on can change the group's ID.
3. Make the bot an **admin** with only the **Manage Topics** right. You can turn the other rights off.
   - It does not need Pin messages (it never pins anything).
   - It does not need Delete messages (it only deletes its own QR and PIN messages, which Telegram allows for 48 hours).
4. Your own account **must not have "Remain anonymous" turned on**. Messages posted as an anonymous admin are all ignored.

## 4. Install the add-on

1. In Home Assistant, go to **Settings > Apps** (older versions: **Add-ons**), choose to install a new app, then open the **Repositories** menu.
2. Add `https://github.com/mrkaqz/line-bridge-telegram-ha`.
3. Choose **LINE Telegram Bridge** and press Install. Your device downloads a prebuilt image from GitHub.

## 5. First-time setup

1. On the **Configuration** tab, enter only the **bot token**. Leave Owner ID and Chat ID empty, then press Save.
2. Press **Start**. The add-on is now in setup mode (the log shows `setup_mode`) and does not connect to LINE yet.
3. In the group, send `/id`. The bot replies with your `owner_id` and `chat_id`.
4. Enter both values on the Configuration tab (`chat_id` starts with a minus sign, which you must include) and press Save.
5. Press **Restart**.

## 6. Log in to LINE

1. Open the group on a **computer or another screen**. The QR code appears in Telegram, and you need the camera of the phone that has LINE to scan it.
2. Send `/login` in the **General** topic.
3. The bot sends a QR image. Open LINE on your phone (the spare account) and scan it with LINE's QR scanner.
4. If the bot sends a **PIN**, enter it in LINE on your phone.
5. Wait for `LINE login succeeded`. The QR and PIN messages are deleted automatically, whether or not the login succeeds.

You have 5 minutes to finish. If it fails, send `/login` again. **Never forward the QR image or PIN to anyone.** The add-on never logs in by itself. A new login always needs `/login`.

The add-on is tied to the first LINE account that logs in, and later scans with another account are rejected. To change accounts, uninstall the add-on (including its data) and install it again. `/logout` alone does not let you change accounts.

## 7. Daily use

- When a LINE message arrives, the bot creates a topic named after that chat (person or group) and posts the message there.
- **To answer,** type in that topic and your message is sent to LINE. If you use Reply on a message in Telegram, your text is also a reply in LINE (images and files are sent without the reply link).
- Anything you type in General is not sent to LINE.
- Messages you send from the LINE app itself appear as `You (from LINE): ...`.
- In LINE groups, the sender's name comes before each message.
- Text messages that arrive close together may be combined into one.
- When someone unsends a message in LINE, the bot replies to that message with a note. The original stays in Telegram.
- The add-on **does not mark messages as read** in LINE until you send `/read`.
- If you delete a topic, the bot creates a new one when the next message arrives.

By default every chat is forwarded **except chats muted in LINE and official accounts**. Use `/on` or `/off` to change this for each chat. Muting or unmuting a chat in LINE can take about 10 minutes to take effect. `/off` only stops incoming messages; you can still type in the topic to send to LINE.

### Start a chat with someone who has not written yet

1. In General, send `/new part of the name`. The bot lists the matches with their numbers. It shows up to 10, so type more of the name if there are more.
2. Send `/new <number>`. The bot opens a topic for that chat, and you can type there to send. Opening the topic sends nothing to LINE. If the chat was not being forwarded (muted, official account or `/off`), forwarding is turned on.

The search only covers **your existing friends and groups**. Add new friends in the LINE app.

### Log out

- **To pause:** press Stop on the add-on. When you start it again it uses the same session, so you do not need to log in.
- **To log out of LINE:** send `/logout` in General. The bot asks you to confirm; send `/logout confirm`. The add-on asks LINE to end its own session, then deletes the token and encryption keys from your device. Topics, `/on` and `/off` settings and the queue are kept. Anything you type in a topic after this is reported as not sent. Send `/login` when you want to use it again.
- If the bot replies `⚠️ Not logged out: ...`, nothing has been deleted. Try again, or remove this device in the LINE app.
- **To change accounts:** `/logout` still remembers which account the add-on is tied to, so other accounts are still rejected. Uninstall the add-on (including its data) and install it again.

## 8. Commands

In the **General** topic:

| Command | What it does |
| --- | --- |
| `/status` | Shows the LINE connection and how many messages are waiting, failed or uncertain |
| `/login` | Logs in to LINE with a QR code |
| `/logout` | Asks you to confirm before logging out of LINE |
| `/logout confirm` | Logs out of LINE and deletes the session on this device |
| `/chats` | Lists chats with their numbers and status |
| `/new <name>` | Finds friends or groups by name |
| `/new <number>` | Opens the topic for that chat |
| `/on <number>` | Turns forwarding on for that chat |
| `/off <number>` | Turns forwarding off for that chat |

In a **chat topic**:

| Command | What it does |
| --- | --- |
| `/on` | Turns forwarding on for this chat |
| `/off` | Turns forwarding off for this chat |
| `/read` | Marks the latest message as read in LINE |

`/id` only works in setup mode (before Owner ID and Chat ID are set).

## 9. What is and is not forwarded

**LINE to Telegram**

- Forwarded: text, images, videos, audio, files, stickers (as images) and locations (as a map link).
- Other types, such as contacts, show a note that they are not supported. Open them in LINE.
- Messages that cannot be decrypted show a note. Open them in LINE.
- Not forwarded: people joining or leaving groups, other chat events, and messages from before the first install.

**Telegram to LINE**

- Sent: text, images, files and stickers (as emoji).
- Videos, audio, voice messages and GIFs are sent as **files**.
- An image with a caption is sent as an image followed by a text message.
- Not sent: locations, contacts and polls (the bot tells you they are not supported); edits, deletions and reactions; and messages from other people, bots or anonymous admins.

Not supported: calls, OpenChat, old chat history and multiple accounts.

## 10. Limits

- Files from Telegram to LINE can be up to **20 MB**.
- Files from LINE to Telegram can be up to **50 MB**. For larger files, the bot tells you to open them in LINE.
- The bot can post about **20 messages per minute** in the group, so messages arrive more slowly when there are many.
- While the add-on is stopped, messages you type in Telegram wait for up to about 24 hours. LINE messages from that time may not all arrive afterwards, so check LINE.

## 11. Troubleshooting

See the add-on's **Log** tab. The log never contains message content.

| Symptom | Cause and fix |
| --- | --- |
| It does not start and says `telegram_bot_token` is missing | Enter the token and press Save |
| Log: `telegram_bot_token is not valid` | Copy the token from @BotFather again |
| Log: `owner_id must be a numeric ID` or `chat_id ...` | Enter only the numbers you got from `/id` |
| Log: `tg_poll_failed error=401` | The token is wrong or has been revoked |
| Log: `tg_poll_conflict` | Another program is using this bot. Use a separate bot for this add-on |
| No reply to `/id` | Check that the bot is an admin, that you are not posting anonymously, and that the add-on is in setup mode |
| No reply to any command | Owner ID or Chat ID is wrong (messages from other people or groups are silently ignored). Clear both values, restart, then send `/id` again |
| The bot says it cannot create a topic | Turn on Topics and give the bot the Manage Topics right. Messages wait and are sent once this is fixed |
| `⚠️ LINE session lost. Use /login to log in again` | Send `/login` |
| `⚠️ LINE has been disconnected for over 5 minutes. Still trying to reconnect` | Check your internet connection. The add-on reconnects by itself |
| `⚠️ Not sure whether this reached LINE. ...` | **Check LINE before sending it again.** The add-on never resends it for you |
| `❌ Not sent: ...` | Read the reason in the message, fix it, then send again |

## 12. Backup and restore

Home Assistant backups include the **configuration**, which contains the bot token, so keep backup files safe. They **do not include**:

- The LINE session (`line-session.db`)
- The bridge's data (`bridge.db`): the message queue, the position reached in LINE, the topic for each chat, and `/on` and `/off` settings

After a **restore** it is therefore like starting again:

1. Send `/login` again.
2. LINE messages go to **new topics**. The old topics can no longer be used to send, and you can delete them.
3. Send `/off` or `/on` again for the chats where you had set it.
4. Messages that were queued when the backup was made are not sent. Check LINE.

This is deliberate. Old data could make messages arrive twice, or report the wrong sending status and lead you to send something twice.

## 13. Stop using it

1. In General, send `/logout confirm` and wait for `Logged out of LINE. ...`.
2. If that fails, or the add-on no longer works: on your phone, open LINE > account settings > the list of logged-in devices, and **log out this add-on's device** (menu names vary between LINE versions). Uninstalling alone does not log out.
3. Uninstall the add-on and choose to delete its data if you are asked.
4. Send `/revoke` to @BotFather or delete the bot, and delete the group if you do not want to keep the messages.
