# LINE (บัญชีส่วนตัว) ↔ Telegram bridge เป็น Home Assistant add-on

## Context

อยากให้ข้อความที่คนส่งมาทาง LINE ส่วนตัว รวมถึงกลุ่ม ไปโผล่ใน Telegram และตอบกลับจาก Telegram ได้เลย ยังไม่พบโปรเจกต์สำเร็จรูปที่ทำแบบนี้ จึงต้องเขียนตัวเชื่อมเองบนไลบรารีที่มีอยู่ โฟลเดอร์โปรเจกต์ยังว่าง

**ที่ตกลงกันแล้ว**
- เริ่มจากบัญชี LINE สำรอง นิ่งแล้วค่อยย้ายไปบัญชีหลัก
- กลุ่ม Telegram ส่วนตัวหนึ่งกลุ่ม แยก topic ต่อหนึ่งแชต LINE
- รันเป็น Home Assistant add-on (ชื่อใหม่ใน HA คือ "app")
- ส่งทุกแชต ยกเว้นแชตที่ปิดเสียงและบัญชีทางการ เปิด/ปิดรายแชตได้

**ความเสี่ยงที่ออกแบบให้หายไม่ได้:** เป็น client ไม่เป็นทางการ LINE อาจระงับบัญชี หรือเปลี่ยนโปรโตคอลจน bridge หยุดทำงาน

## แนวทางที่เลือก: linejs + grammY ใน process เดียว

ฝั่ง LINE ใช้ **linejs** (`@evex-dev/linejs` 3.6.14, MIT) ตัวเดียว เพราะฝังเป็นไลบรารีได้ รองรับ reply อ้างอิงข้อความ, สื่อ E2EE, เห็นข้อความที่เราส่งจากมือถือ และมี cursor ให้รับต่อหลัง restart ฝั่ง Telegram ใช้ **grammY** ไม่ใช้ yomi, beeper/line หรือ Matrix

ใช้ Node 24 รัน TypeScript ตรงๆ (ไม่มี build step), `node:sqlite`, `node:test` และตรึงเวอร์ชัน dependency แบบ exact

```
LINE ──push──> LinePort ──> inbox ──> Telegram topic
LINE <──send── LinePort <── outbox <── ข้อความของเจ้าของใน topic
                       SQLite ใน /data
```

`LinePort` เป็น interface บางๆ ครอบ linejs เพื่อให้ทดสอบกติกาของ bridge ได้โดยไม่ต้องต่อ LINE จริง และจำกัดจุดที่ต้องแก้เมื่อ linejs เปลี่ยน

## พฤติกรรม

**LINE → Telegram**
- สร้าง topic เมื่อแชตนั้นมีข้อความแรก แชตกลุ่มแสดงชื่อผู้ส่งนำหน้า
- v1: ข้อความ, รูป, วิดีโอ, เสียง, ไฟล์, สติกเกอร์ (เป็นรูป), ตำแหน่ง, reply ชนิดอื่นแสดง `[ชนิดข้อความ]` ไม่ทิ้งเงียบ
- ถอดรหัสไม่ได้ให้แสดง `[ถอดรหัสไม่ได้ เปิดดูใน LINE]`
- ข้อความที่เราส่งจากมือถือแสดงเป็น "คุณ (จาก LINE)"
- ถ้ามีคน unsend ใน LINE ให้คงข้อความไว้และติดหมายเหตุ

**Telegram → LINE**
- พิมพ์ใน topic = ส่งเข้าแชตนั้น กด Reply = reply ข้อความเดิมใน LINE
- v1 ส่งข้อความ รูป และไฟล์ได้ ส่วนสติกเกอร์ Telegram ส่งเป็น emoji
- ส่งไม่สำเร็จต้องแจ้งใต้ข้อความนั้นเสมอ
- ไม่ส่ง read receipt เอง ใช้ `/read` เมื่อต้องการ

**คำสั่ง:** `/status`, `/login`, `/chats` ใน General และ `/on`, `/off`, `/read` ใน topic

**นอกขอบเขต v1:** โทร, OpenChat, reaction, แก้ไข/ลบข้อความจาก Telegram, ดึงประวัติเก่า, หลายบัญชี

## จุดที่ต้องทำให้ถูก

1. **ข้อความไม่หายตอน restart:** ฟัง `client.on("event")` ไม่ใช่ `"message"` เพราะตัวหลังทิ้งข้อความที่ถอดรหัสพลาด บันทึก op ลง inbox ก่อน แล้วจึงบันทึก `revision` ใน transaction เดียวกัน อย่าบันทึกจาก `update:syncdata` ตรงๆ เพราะ cursor อาจล้ำหน้า op ที่ยังไม่ได้เก็บ ตอนเริ่มให้คืนค่า `base.poll.sync.talk` ก่อน `listen()` และครั้งแรกสุดข้ามข้อความก่อนเวลาติดตั้ง
2. **ไม่ส่งซ้ำ:** unique key ที่ LINE message id และ Telegram `update_id` ถ้าส่งเข้า LINE แล้ว timeout ห้าม retry เอง ให้แจ้งว่า "ไม่แน่ใจว่าส่งแล้ว"
3. **ไม่สะท้อนกลับ:** ข้อความที่ bridge ส่งจะย้อนมาเป็น `SEND_MESSAGE` ให้เทียบ id และพัก op ของเราเองในแชตนั้นไว้จน outbox ที่กำลังส่งเสร็จ
4. **Rate limit ของ Telegram:** กลุ่มหนึ่งรับจากบอตได้ราว 20 ข้อความ/นาที ให้ส่งตามคิว เคารพ `retry_after` และรวมข้อความตัวอักษรที่ค้างใน topic เดียวกัน
5. **ขนาดไฟล์:** Bot API ดาวน์โหลดได้ 20 MB อัปโหลดได้ 50 MB ถ้าเกินให้แจ้งแทน
6. **Login:** ใช้ QR + PIN ส่งเข้า General แล้วลบหลังใช้ ไม่เก็บรหัสผ่าน LINE ใช้ device `ANDROIDSECONDARY` เก็บ token จาก `update:authtoken` และ**ห้ามวน login อัตโนมัติ** session หลุดให้แจ้งแล้วรอ `/login`
7. **ความปลอดภัย:** รับเฉพาะ `owner_id` ใน `chat_id` ที่ตั้งไว้ เตือนถ้ากลุ่มมีคนอื่น ไม่เปิด port ไม่ log เนื้อหา/token/QR ไฟล์ session เป็น 0600 และไม่รวมใน backup (กู้คืนแล้วต้อง `/login` ใหม่)
8. **หลุดแล้วกลับเอง:** stream ตายให้ต่อใหม่แบบ backoff แจ้ง Telegram ครั้งเดียวเมื่อหลุดเกิน 5 นาที และอีกครั้งเมื่อกลับมา

## ไฟล์

```
repository.yaml
docs/superpowers/specs/2026-12-27-line-telegram-bridge-design.md
line_telegram_bridge/
  config.yaml        options: telegram_bot_token(password), owner_id, chat_id
  Dockerfile         FROM node:24-alpine (ตรึงเวอร์ชัน), อ่าน /data/options.json เอง
  DOCS.md  translations/{en,th}.yaml  package.json  package-lock.json
  src/main.ts        ประกอบระบบ, start/stop
  src/config.ts      ตรวจ options
  src/store.ts       SQLite: chats, message_map, inbox, outbox, cursor
  src/line/port.ts   interface LinePort + ชนิดข้อมูล
  src/line/linejs.ts login, session, รับ/ส่ง, สื่อ, mute
  src/telegram.ts    grammY, topic, คำสั่ง, คิวส่ง
  src/bridge.ts      กติกาส่งต่อ, กันซ้ำ, กันสะท้อน, reply map
  src/format.ts      แปลงข้อความ
  test/*.test.ts     ใช้ LinePort และ Telegram ปลอม
```

สถานะ mute: กลุ่มดูที่ `Chat.notificationDisabled` คนดูที่ `Contact.settings` โหลดซ้ำเป็นระยะ และให้ `/on` `/off` ชนะเสมอ

## ใครทำอะไร

- **Sonnet 5.6 (subagent, `model: sonnet`)** เขียนโค้ดและ test ทีละขั้น ทีละตัว ไม่ให้สองตัวแก้ไฟล์เดียวกัน แต่ละงานได้ brief ที่ระบุไฟล์ พฤติกรรม และเกณฑ์เสร็จจากแผนนี้
- **Opus 5.6 (session หลัก)** ตรวจ diff เทียบกับ "จุดที่ต้องทำให้ถูก", รัน test และ typecheck เอง ไม่เชื่อแค่รายงานของ subagent แล้วส่งข้อที่พบกลับให้ Sonnet แก้จนผ่านก่อนขึ้นขั้นถัดไป
- ขั้นที่ต้องสแกน QR หรือใส่ token จะหยุดรอเจ้าของ ระหว่างรอทำขั้น 2 ซึ่งไม่ต้องต่อ LINE จริงไปก่อนได้ แต่ขั้น 3 ต้องรอผล go/no-go

## ขั้นตอน

1. **พิสูจน์ก่อนสร้าง (go/no-go):** `git init`, เก็บ design doc, เขียน spike ทิ้งด้วยบัญชีสำรองบนเครื่องนี้ ต้องผ่านครบ:
   - QR login และเริ่มใหม่ด้วย token เดิม
   - รับ/ส่งใน 1:1 และกลุ่ม ทั้งเปิดและปิด Letter Sealing
   - ส่ง/รับรูป และอ่านสถานะ mute
   - ปิด 10 นาทีแล้วรับข้อความที่ค้างได้
   - LINE บนมือถือและเดสก์ท็อปไม่หลุด

   ไม่ผ่าน: หยุด รายงานข้อที่ติด แล้วคุยกันก่อนทำต่อ
2. **แกนหลักแบบ test-first:** `store`, `format`, `bridge` กับ port ปลอม
3. **ต่อของจริง:** `linejs.ts`, `telegram.ts` เฉพาะข้อความก่อน แล้วเพิ่ม reply, สื่อ, คำสั่ง
4. **ทำ add-on:** Dockerfile, config, คู่มือ ติดตั้งแบบ local app ผ่านโฟลเดอร์ `local_apps`
5. **ใช้จริง 1–2 สัปดาห์** บนบัญชีสำรอง แล้วเจ้าของตัดสินใจเรื่องย้ายบัญชีหลัก

การ push ขึ้น GitHub ไม่อยู่ในแผนนี้ จะถามก่อน

## สิ่งที่คุณต้องทำเอง

- เตรียมบัญชี LINE สำรอง บัญชีคู่สนทนา และกลุ่มทดสอบ
- สร้างบอตที่ @BotFather และกลุ่ม Telegram ที่เปิด Topics ตั้งบอตเป็น admin พร้อมสิทธิ์ Manage Topics, Pin และ Delete
- ใส่ bot token ในหน้าตั้งค่า add-on เอง และสแกน QR/ยืนยัน PIN บนมือถือ

## การตรวจสอบ

- **อัตโนมัติ:** `node --test` และ `tsc --noEmit` ครอบคลุม op ซ้ำ, ปิดกลางคัน, echo มาก่อนผลการส่ง, 429, timeout, คนอื่นพิมพ์ในกลุ่ม, ข้อความถอดรหัสไม่ได้
- **ของจริงบน HA:** 1:1 และกลุ่ม ไป-กลับ, reply ตรงข้อความ, รูป/ไฟล์, ส่งจากมือถือแล้วเห็นใน Telegram ครั้งเดียว, แชต mute ไม่มา, `/on` แล้วมา
- **ความทนทาน:** restart add-on ระหว่างมีข้อความเข้า 20 ข้อความ ต้องครบและไม่ซ้ำ, ตัดเน็ตแล้วกลับเอง, ถอดอุปกรณ์ใน LINE แล้วได้แจ้งเตือนโดยไม่วน login
- **ความลับ:** ค้น log ต้องไม่พบ token, QR หรือเนื้อหาข้อความ
