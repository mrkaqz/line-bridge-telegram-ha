# LINE Telegram Bridge

Home Assistant add-on (ในหน้าจอรุ่นใหม่เรียกว่า app) สำหรับอ่านและตอบแชต LINE บัญชีส่วนตัวจากกลุ่ม Telegram โดยแต่ละแชตแยกเป็นหนึ่งหัวข้อ (topic)

> **ความเสี่ยง:** ใช้ไคลเอนต์ LINE ที่ไม่เป็นทางการ LINE อาจจำกัดหรือระงับบัญชีได้ ให้เริ่มด้วยบัญชีสำรอง และข้อความที่ส่งต่อจะถูกเก็บอยู่ใน Telegram

## ติดตั้ง

1. ใน Home Assistant ไปที่ Settings > Apps (รุ่นเก่า: Add-ons) เปิดหน้าติดตั้ง แล้วเลือกเมนู Repositories
2. เพิ่ม `https://github.com/mrkaqz/line-bridge-telegram-ha`
3. ติดตั้ง **LINE Telegram Bridge** (ดึง image สำเร็จจาก GitHub ไม่ต้อง build บนเครื่อง)
4. ทำตาม[คู่มือ](line_telegram_bridge/DOCS.md)

## English

A Home Assistant app that bridges a personal LINE account to a private Telegram group, one topic per LINE chat.

**Risk:** it uses an unofficial LINE client. LINE may restrict or suspend the account, so start with a spare one. Forwarded messages are stored by Telegram.

**Install:** add `https://github.com/mrkaqz/line-bridge-telegram-ha` as an app (add-on) repository in Home Assistant, install **LINE Telegram Bridge**, then follow [the guide](line_telegram_bridge/DOCS.md) (in Thai).
