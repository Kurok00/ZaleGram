# Zalo API Notes

ZaleGram dùng `zca-js` để đăng nhập và relay tin nhắn Zalo. Đây là API không chính thức, mô phỏng web client của Zalo, nên có rủi ro mất phiên, đổi hành vi sau khi Zalo cập nhật, hoặc vi phạm điều khoản sử dụng.

## Đăng nhập

Luồng `/login` tạo QR bằng:

```js
const zalo = new Zalo();
const api = await zalo.loginQR({}, callback);
```

Callback xử lý các sự kiện chính:

- `QRCodeGenerated`: gửi ảnh QR sang Telegram.
- `QRCodeScanned`: báo đã quét QR.
- `QRCodeExpired`: yêu cầu chạy lại `/login`.
- `QRCodeDeclined`: báo người dùng từ chối.
- `GotLoginInfo`: nhận `cookie`, `imei`, `userAgent` để lưu lại.

Sau khi login thành công, bot gọi `api.fetchAccountInfo()` để xác nhận phiên và lưu credentials vào `credentials/<telegram_user_id>.json`.

## Khôi phục phiên

Khi người dùng gọi `/status`, `/login`, hoặc khi bot cần phiên đang chạy, bot đọc credentials đã lưu và đăng nhập lại bằng:

```js
const zalo = new Zalo();
const api = await zalo.login(credentials);
```

Nếu credentials hết hạn hoặc lỗi, bot xoá credentials local và yêu cầu login QR lại.

## Nhận tin nhắn Zalo

Sau khi có session, bot bật listener:

```js
session.api.listener.on("message", async (message) => {
  // relay Zalo -> Telegram
});

session.api.listener.start({ retryOnClose: true });
```

Bot relay cả tin nhắn từ người gửi và tin nhắn tự gửi (`message.isSelf`) vào cùng topic để giữ ngữ cảnh hội thoại. Bot chỉ chặn những echo rất gần với tin vừa relay từ Telegram sang Zalo để tránh vòng lặp. Mỗi thread được map theo key:

```text
<telegram_user_id>:<zalo_thread_type>:<zalo_thread_id>
```

Key này giúp bot biết Zalo thread nào đang liên kết với Telegram topic nào.

## Relay Zalo sang Telegram

Bot cần `TELEGRAM_FORUM_CHAT_ID` trỏ tới forum supergroup đã bật Topics.

Luồng relay:

1. Nếu Zalo thread đã được bind, bot gửi tin vào topic riêng đã lưu trong `relay-state.json`.
2. Nếu chưa bind:
   - Thread cá nhân: bot tự tạo topic `Zalo: <tên người gửi>` và bind ngay.
   - Thread group: bot tự tạo topic `Nhóm: <tên nhóm>` và bind ngay.
3. `/bind [newtopicname]` dùng được cho Inbox topic (reply để tách topic riêng) và cho topic nhóm/direct đã relay để gộp group hiện tại vào topic chung cùng tên, tạo topic đó nếu chưa có, rồi xoá topic cũ sau khi bind xong.
4. `/friends` mở topic `Friend List`, lấy toàn bộ bạn bè từ `getAllFriends()`, rồi hiển thị nút chọn để mở hoặc tái sử dụng topic chat direct cho từng friend.
5. `/menu` là lối vào menu chính, hiển thị status/info và các nút thao tác nhanh.

State relay gồm:

- `inboxes`: topic Inbox theo Telegram user.
- `friendLists`: topic `Friend List` theo Telegram user.
- `threads`: topic riêng theo Zalo thread.
- `messages`: index tạm để biết tin Inbox nào tương ứng với Zalo sender nào khi xử lý `/bind`.

## Relay Telegram sang Zalo

Khi người dùng nhắn trong forum topic:

1. Bot đọc `message_thread_id`.
2. Tìm mapping trong `relayTopicThreads`.
3. Nếu là Inbox topic, bot chỉ cho phép `/bind`.
4. Nếu là topic riêng, bot lấy `threadId` và `threadType` rồi gửi sang Zalo:

```js
await session.api.sendMessage({ msg: text }, topicInfo.threadId, topicInfo.threadType);
```

Với ảnh, video, hoặc document từ Telegram, bot tải file bằng Telegram `getFile`, lưu tạm vào `temp_downloads`, rồi gửi qua `sendMessage` với `attachments`.

## Backup state lên Telegram

Các host như Render/Heroku thường dùng ephemeral filesystem. Vì vậy `relay-state.json` có thể mất sau deploy hoặc restart. ZaleGram xử lý bằng cách backup state lên Telegram:

1. Mỗi lần `saveRelayState()` chạy, bot vẫn ghi `relay-state.json` local.
2. Bot debounce 1 giây rồi gửi file `zalegram-relay-state.json` vào forum chat bằng `sendDocument`.
3. Bot pin message backup mới nhất bằng `pinChatMessage`.
4. Khi khởi động, nếu không có file local, bot gọi `getChat`, đọc `pinned_message`, tải document backup bằng `getFile`, rồi phục hồi state.

Yêu cầu để backup hoạt động:

- Bot phải là admin trong forum supergroup.
- Bot cần quyền gửi file và pin message.
- Không nên pin message khác đè lên backup nếu muốn bot tự restore sau restart.
- Có thể đặt `TELEGRAM_STATE_BACKUP_TOPIC_ID` để gửi file backup vào một topic riêng, nhưng pinned message vẫn là điểm neo để bot tìm lại backup.

## Biến môi trường

```env
TELEGRAM_BOT_TOKEN=your_telegram_bot_token
TELEGRAM_FORUM_CHAT_ID=your_forum_supergroup_chat_id
TELEGRAM_STATE_BACKUP_TOPIC_ID=optional_backup_topic_id
TELEGRAM_ADMIN_CHAT_ID=optional_admin_chat_id
HEALTH_PING_INTERVAL_MS=7200000
```

## Lưu ý vận hành

- `credentials/` cũng là local disk. Nếu host xoá toàn bộ filesystem, người dùng vẫn có thể phải `/login` lại để tạo credentials mới. Backup Telegram hiện xử lý state topic relay, không thay thế credentials Zalo.
- Nếu pinned backup bị thay bằng message khác, bot không thể tự tìm lịch sử chat vì Telegram Bot API không hỗ trợ search history tự do cho bot.
- Nếu `pinChatMessage` lỗi do thiếu quyền, state vẫn được gửi lên Telegram nhưng bot không có điểm cố định để tự tải lại sau restart.
