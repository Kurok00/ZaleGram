# ZaleGram

Telegram bot bridge để quản lý đăng nhập/đăng xuất Zalo bằng **zlapi** (API không chính thức).

## Cảnh báo quan trọng

- `zlapi` là API **không chính thức** (dựa trên mô phỏng web client).
- Có rủi ro vi phạm điều khoản sử dụng của Zalo.
- Có thể bị khóa tài khoản nếu dùng không đúng cách.
- Chỉ nên dùng cho mục đích học tập / thử nghiệm, tự chịu trách nhiệm khi vận hành.

## Tính năng hiện có

- `/start`: hiển thị hướng dẫn nhanh.
- `/login`: đăng nhập Zalo qua hội thoại Telegram (phone, password, imei, cookies tùy chọn).
- `/status`: kiểm tra trạng thái phiên hiện tại.
- `/logout`: xóa phiên đăng nhập đang lưu trên bot.
- `/cancel`: hủy luồng login đang thực hiện.

## Yêu cầu

- Python 3.10+
- Telegram Bot Token (từ BotFather)

## Cài đặt

```bash
pip install -r requirements.txt
cp .env.example .env
```

Điền thông tin trong `.env`:

```env
TELEGRAM_BOT_TOKEN=your_telegram_bot_token
```

## Chạy bot

```bash
python bot.py
```

## Ghi chú sử dụng `/login`

Bot sẽ hỏi lần lượt:
1. Số điện thoại Zalo
2. Mật khẩu
3. IMEI
4. Cookies JSON (có thể nhập `skip` nếu không dùng)

Ví dụ cookies hợp lệ:

```json
{"zpw_sek":"...","_ga":"..."}
```

> Khuyến nghị: chỉ login trong private chat với bot để tránh lộ thông tin nhạy cảm.