# ZaleGram

Telegram bot bridge để đăng nhập/đăng xuất Zalo bằng **zca-js** (API không chính thức).

## Cảnh báo quan trọng

- `zca-js` là API **không chính thức** (mô phỏng web client).
- Có rủi ro vi phạm điều khoản sử dụng của Zalo.
- Có thể bị khóa tài khoản nếu dùng không đúng cách.
- Chỉ nên dùng cho mục đích học tập / thử nghiệm, tự chịu trách nhiệm khi vận hành.

## Tính năng hiện có

- `/start`: hiển thị hướng dẫn nhanh.
- `/login`: đăng nhập Zalo bằng QR theo luồng chuẩn `zca-js`.
- `/status`: kiểm tra trạng thái phiên hiện tại.
- `/logout`: xóa phiên đăng nhập + credentials đã lưu.
- `/recover_topics`: tạo lại toàn bộ forum topics đã map từ relay state hiện có.
- Relay Zalo -> Telegram qua forum topics, với luồng Inbox + `/bind` để tách topic riêng cho từng người gửi.
- Tự động recreate/rebind topic đã bind khi Telegram xoá topic cũ.
- Tự động ping URL Render mỗi 9 phút để giữ service free sống.

## Yêu cầu

- Node.js 18+
- Telegram Bot Token (từ BotFather)

## Cài đặt

```bash
npm install
cp .env.example .env
```

Điền thông tin trong `.env`:

```env
TELEGRAM_BOT_TOKEN=your_telegram_bot_token
RENDER_KEEPALIVE_URL=https://your-render-service.onrender.com
RENDER_KEEPALIVE_INTERVAL_MS=540000
```

## Chạy bot

```bash
npm start
```

## Ghi chú đăng nhập `/login`

- Bot tạo và gửi ảnh QR trực tiếp vào Telegram.
- Bạn mở app Zalo trên điện thoại để quét QR và xác nhận đăng nhập.
- Sau khi login thành công, bot lưu credentials (`cookie`, `imei`, `userAgent`) theo kiểu `zca-js` trong thư mục `credentials/` để tái sử dụng.
- Nếu credentials hết hạn/hỏng, bot sẽ tự yêu cầu login QR lại.

> Khuyến nghị: chỉ login trong private chat với bot để tránh lộ thông tin nhạy cảm.

## Ghi chú relay forum topic

- Cấu hình `TELEGRAM_FORUM_CHAT_ID` bằng numeric chat ID của forum supergroup đã bật Topics.
- Tin nhắn Zalo mới sẽ được chuyển vào topic Inbox trước.
- Trong topic Inbox, reply `/bind` vào chính tin nhắn Zalo muốn tách riêng để bot tạo topic mới và bind sender đó vào topic mới.
- Sau khi bind, các tin nhắn tiếp theo từ sender đó sẽ đi thẳng vào topic riêng.
