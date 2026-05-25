from __future__ import annotations

import asyncio
import json
import logging
import os
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from dotenv import load_dotenv
from telegram import Update
from telegram.ext import (
    Application,
    CommandHandler,
    ContextTypes,
    ConversationHandler,
    MessageHandler,
    filters,
)
from zlapi import ZaloAPI


logging.basicConfig(
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s", level=logging.INFO
)
logger = logging.getLogger(__name__)

PHONE, PASSWORD, IMEI, COOKIES = range(4)


@dataclass
class Session:
    client: ZaloAPI
    created_at: datetime


def get_sessions(context: ContextTypes.DEFAULT_TYPE) -> dict[int, Session]:
    sessions = context.application.bot_data.get("zalo_sessions")
    if sessions is None:
        sessions = {}
        context.application.bot_data["zalo_sessions"] = sessions
    return sessions


async def start(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    _ = context
    await update.message.reply_text(
        "Xin chào!\n"
        "Dùng các lệnh:\n"
        "/login - Đăng nhập Zalo\n"
        "/status - Kiểm tra trạng thái\n"
        "/logout - Đăng xuất phiên bot\n"
        "/cancel - Hủy login hiện tại"
    )


async def login(update: Update, context: ContextTypes.DEFAULT_TYPE) -> int:
    context.user_data["login_payload"] = {}
    await update.message.reply_text("Nhập số điện thoại Zalo:")
    return PHONE


async def login_phone(update: Update, context: ContextTypes.DEFAULT_TYPE) -> int:
    context.user_data["login_payload"]["phone"] = update.message.text.strip()
    await update.message.reply_text("Nhập mật khẩu Zalo:")
    return PASSWORD


async def login_password(update: Update, context: ContextTypes.DEFAULT_TYPE) -> int:
    context.user_data["login_payload"]["password"] = update.message.text.strip()
    await update.message.reply_text("Nhập IMEI:")
    return IMEI


async def login_imei(update: Update, context: ContextTypes.DEFAULT_TYPE) -> int:
    context.user_data["login_payload"]["imei"] = update.message.text.strip()
    await update.message.reply_text(
        "Nhập cookies dạng JSON (hoặc gõ 'skip' để bỏ qua):"
    )
    return COOKIES


async def _create_and_validate_session(
    phone: str, password: str, imei: str, cookies: dict[str, Any]
) -> Session:
    client = ZaloAPI(phone, password, imei=imei, session_cookies=cookies)
    await asyncio.to_thread(client.fetchAccountInfo)
    return Session(client=client, created_at=datetime.now(timezone.utc))


async def login_cookies(update: Update, context: ContextTypes.DEFAULT_TYPE) -> int:
    user_id = update.effective_user.id
    raw = update.message.text.strip()

    cookies: dict[str, Any] = {}
    if raw.lower() != "skip":
        try:
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("Cookies phải là JSON object.")
            cookies = parsed
        except Exception:
            await update.message.reply_text(
                "Cookies không hợp lệ. Vui lòng chạy lại /login và nhập JSON đúng định dạng."
            )
            return ConversationHandler.END

    payload = context.user_data.get("login_payload", {})
    phone = payload.get("phone", "")
    password = payload.get("password", "")
    imei = payload.get("imei", "")

    if not phone or not password or not imei:
        await update.message.reply_text("Thiếu thông tin login. Vui lòng chạy lại /login.")
        return ConversationHandler.END

    await update.message.reply_text("Đang đăng nhập, vui lòng đợi...")

    try:
        session = await _create_and_validate_session(phone, password, imei, cookies)
    except Exception as exc:
        logger.exception("Zalo login failed: %s", exc)
        await update.message.reply_text(
            "Đăng nhập thất bại. Kiểm tra lại phone/password/imei/cookies rồi thử lại."
        )
        return ConversationHandler.END

    sessions = get_sessions(context)
    sessions[user_id] = session
    context.user_data.pop("login_payload", None)
    await update.message.reply_text("Đăng nhập Zalo thành công.")
    return ConversationHandler.END


async def status(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user_id = update.effective_user.id
    sessions = get_sessions(context)
    session = sessions.get(user_id)
    if session is None:
        await update.message.reply_text("Bạn chưa đăng nhập. Dùng /login để đăng nhập.")
        return

    created = session.created_at.strftime("%Y-%m-%d %H:%M:%S UTC")
    await update.message.reply_text(f"Đang đăng nhập Zalo.\nThời điểm tạo phiên: {created}")


async def logout(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user_id = update.effective_user.id
    sessions = get_sessions(context)
    if sessions.pop(user_id, None) is None:
        await update.message.reply_text("Bạn chưa có phiên đăng nhập nào.")
        return

    await update.message.reply_text("Đã logout phiên Zalo trên bot.")


async def cancel(update: Update, context: ContextTypes.DEFAULT_TYPE) -> int:
    context.user_data.pop("login_payload", None)
    await update.message.reply_text("Đã hủy login.")
    return ConversationHandler.END


def build_application(token: str) -> Application:
    app = Application.builder().token(token).build()

    login_handler = ConversationHandler(
        entry_points=[CommandHandler("login", login)],
        states={
            PHONE: [MessageHandler(filters.TEXT & ~filters.COMMAND, login_phone)],
            PASSWORD: [MessageHandler(filters.TEXT & ~filters.COMMAND, login_password)],
            IMEI: [MessageHandler(filters.TEXT & ~filters.COMMAND, login_imei)],
            COOKIES: [MessageHandler(filters.TEXT & ~filters.COMMAND, login_cookies)],
        },
        fallbacks=[CommandHandler("cancel", cancel)],
    )

    app.add_handler(CommandHandler("start", start))
    app.add_handler(CommandHandler("status", status))
    app.add_handler(CommandHandler("logout", logout))
    app.add_handler(CommandHandler("cancel", cancel))
    app.add_handler(login_handler)
    return app


def main() -> None:
    load_dotenv()
    token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    if not token:
        raise RuntimeError("Missing TELEGRAM_BOT_TOKEN in environment.")

    app = build_application(token)
    app.run_polling(drop_pending_updates=True)


if __name__ == "__main__":
    main()
