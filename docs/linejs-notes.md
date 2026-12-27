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

## `/enc` ตอบ 404 (พบจริง 2026-12-27)

- อาการ: สแกน QR ผ่าน แต่ `getProfile` ล้มด้วย `status=404 bodyLength=0`
- สาเหตุ: gateway `/enc` ของ LINE ปฏิเสธคำขอตั้งแต่ 2026-11-18 ([linejs #280](https://github.com/evex-dev/linejs/issues/280)) ไม่ใช่ token เสีย
- ทางเลี่ยงที่ผู้ดูแล linejs แนะนำ: `new BaseClient({ legy: { encrypted: false } })` ยังเป็น HTTPS และ Letter Sealing ไม่เปลี่ยน แต่ไม่มีชั้นเข้ารหัสเสริมของ LINE ตัว adapter จริงต้องตั้งค่านี้ด้วย
- **อย่าสแกน QR ซ้ำเมื่อเจออาการนี้** login ใหม่ทำให้ token เดิมใช้ไม่ได้ และต้องบันทึก token ก่อนเรียก `ready()`

## ผลทดสอบกับ LINE จริง (2026-12-27, linejs 3.6.14, `ANDROIDSECONDARY`, `legy.encrypted: false`)

| ข้อ | ผล |
|---|---|
| QR login และเริ่มใหม่ด้วย token เดิม | ผ่าน (ปิดแล้วเปิดใหม่ ไม่ถาม QR) |
| sync ครั้งแรกจาก revision 0 | ได้ `fullSync` พร้อม `nextRevision` และ 0 op ไม่มีประวัติเก่าตามมา |
| คืนค่า cursor ตอนเริ่มใหม่ | รับ op ใหม่ต่อได้ แต่ยังไม่ได้ทดสอบข้อความที่ค้างตอนปิด |
| 1:1 Letter Sealing เปิด รับและส่ง | ผ่าน ถอดรหัสได้ทั้งสองทาง |
| echo ของข้อความที่ส่งเอง | id ตรงกับผลของ `sendMessage` มาหลังส่งเสร็จ 15 ms (วัดครั้งเดียว ลำดับอาจสลับได้) |
| กลุ่ม Letter Sealing เปิด รับและส่ง | ผ่าน ถอดรหัสได้ echo id ตรงกัน (+68 ms) |
| เข้ากลุ่มใหม่ | ข้อความระบบมาเป็น `RECEIVE_MESSAGE` ชนิด `CHATEVENT` adapter ต้องจัดเป็น `other` ไม่ส่งไป Telegram |
| `getNotificationSettings` | รับเฉพาะ mid ของคน ถ้ามี mid กลุ่มปนจะได้ `ILLEGAL_ARGUMENT` ทั้งคำขอ กลุ่มใช้ `Chat.notificationDisabled` |
| รับรูปในกลุ่ม (E2EE) | ผ่าน ได้ไฟล์ JPEG ครบ แต่ `File.name` เป็นข้อความ `"undefined"` adapter ต้องตั้งชื่อเอง |
| Reply ในกลุ่ม | ผ่าน `relatedMessageId` ตรงกับข้อความต้นทาง |
| ส่งรูปและไฟล์ในกลุ่ม (E2EE) | ผ่าน ปลายทางเปิดได้ ผล `sendMessage` ไม่มี `OID` เสมอ ให้ดู OID จาก log `Obs.uploadObjectForServiceResponse` แทน |
| สถานะ mute | ผ่าน กลุ่ม: `Chat.notificationDisabled` คน: `Contact.settings & 1` ตรงกับ `getNotificationSettings` ใช้เวลาราว 1 นาทีกว่าค่าจะเปลี่ยน |
| ปิดราว 10 นาทีแล้วรับข้อความค้าง | ผ่าน 6 จาก 6 ข้อความ (1:1 และกลุ่ม) ครบ ไม่ซ้ำ เรียงถูก ถอดรหัสได้ |
| LINE บนมือถือและเดสก์ท็อป | ไม่หลุด |

**ผล: ผ่าน go/no-go ไปต่อได้**

ยังไม่ทดสอบ: Letter Sealing ปิด, เน็ตหลุดแล้วกลับเอง, ถูกถอดอุปกรณ์, วิดีโอ/เสียง/สติกเกอร์/unsend
