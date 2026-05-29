import fetch from "node-fetch";
import { TELEGRAM_BOT_TOKEN, FORUM_CHAT_ID } from "../config/env.js";

export class TelegramApiError extends Error {
  constructor(method, data) {
    super(`Telegram API error (${method}): ${data?.description || "unknown"}`);
    this.name = "TelegramApiError";
    this.method = method;
    this.errorCode = data?.error_code || null;
    this.description = data?.description || null;
  }
}

export function isTelegramPollingConflict(error) {
  return (
    error instanceof TelegramApiError &&
    error.method === "getUpdates" &&
    error.errorCode === 409
  );
}

export function isTelegramMessageThreadNotFound(error) {
  const description = String(error?.description || error?.message || error || "");
  return description.toLowerCase().includes("message thread not found");
}

export async function tg(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) {
    throw new TelegramApiError(method, data);
  }
  return data.result;
}

export async function sendMessage(chatId, text, extra = {}) {
  return tg("sendMessage", { chat_id: chatId, text, ...extra });
}

export async function sendForumMessage(threadId, text, extra = {}) {
  if (!FORUM_CHAT_ID) {
    throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  }

  return sendMessage(FORUM_CHAT_ID, text, {
    message_thread_id: threadId,
    ...extra,
  });
}

export async function sendForumContextMessage(topicInfo, text, extra = {}) {
  if (topicInfo?.topicId) {
    return sendForumMessage(topicInfo.topicId, text, extra);
  }

  if (!FORUM_CHAT_ID) {
    throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  }

  return sendMessage(FORUM_CHAT_ID, text, extra);
}

export async function editMessageText(chatId, messageId, text, extra = {}) {
  return tg("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    ...extra,
  });
}

export async function sendDocument(chatId, buffer, fileName, extra = {}) {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== null) form.append(key, String(value));
  }
  form.append("document", new Blob([buffer], { type: "application/json" }), fileName);

  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendDocument`, {
    method: "POST",
    body: form,
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram API error (sendDocument): ${data.description || "unknown"}`);
  }
  return data.result;
}

export async function sendAdminMessage(text, extra = {}) {
  const { ADMIN_CHAT_ID } = await import("../config/env.js");
  if (!ADMIN_CHAT_ID) return null;
  try {
    return await sendMessage(ADMIN_CHAT_ID, text, extra);
  } catch (err) {
    console.error('Failed to send admin alert:', err);
    return null;
  }
}

export async function sendPhoto(chatId, base64Png, caption) {
  const cleanedBase64 = String(base64Png || "").replace(/^data:image\/[^;]+;base64,/, "");
  const form = new FormData();
  form.append("chat_id", String(chatId));
  if (caption) form.append("caption", caption);
  form.append("photo", new Blob([Buffer.from(cleanedBase64, "base64")], { type: "image/jpeg" }), "photo.jpg");

  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`, {
    method: "POST",
    body: form,
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram API error (sendPhoto): ${data.description || "unknown"}`);
  }
  return data.result;
}

export async function sendPhotoToForum(topicId, photoSource, caption) {
  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  const form = new FormData();
  form.append("chat_id", String(FORUM_CHAT_ID));
  form.append("message_thread_id", String(topicId));
  if (caption) form.append("caption", caption);

  const source = String(photoSource || "").trim();
  if (!source) {
    throw new Error("Missing photo source for Telegram relay.");
  }

  if (/^https?:\/\//i.test(source)) {
    form.append("photo", source);
  } else {
    const cleanedBase64 = source.replace(/^data:image\/[^;]+;base64,/, "");
    form.append("photo", new Blob([Buffer.from(cleanedBase64, "base64")], { type: "image/jpeg" }), "photo.jpg");
  }

  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`, {
    method: "POST",
    body: form,
  });
  const data = await res.json();
  if (!data.ok) {
    throw new TelegramApiError("sendPhotoToForum", data);
  }
  return data.result;
}

export async function deleteTelegramForumMessage(topicId, messageId) {
  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  return tg("deleteMessage", {
    chat_id: FORUM_CHAT_ID,
    message_thread_id: topicId,
    message_id: messageId,
  });
}

export async function pinTelegramForumMessage(topicId, messageId) {
  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  return tg("pinChatMessage", {
    chat_id: FORUM_CHAT_ID,
    message_thread_id: topicId,
    message_id: messageId,
    disable_notification: true,
  });
}

export async function sendVideoToForum(topicId, base64Video, caption) {
  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  const form = new FormData();
  form.append("chat_id", String(FORUM_CHAT_ID));
  form.append("message_thread_id", String(topicId));
  if (caption) form.append("caption", caption);

  const source = String(base64Video || "").trim();
  if (!source) {
    throw new Error("Missing video source for Telegram relay.");
  }

  if (/^https?:\/\//i.test(source)) {
    form.append("video", source);
  } else {
    const cleanedBase64 = source.replace(/^data:video\/[^;]+;base64,/, "");
    form.append("video", new Blob([Buffer.from(cleanedBase64, "base64")], { type: "video/mp4" }), "video.mp4");
  }

  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendVideo`, {
    method: "POST",
    body: form,
  });
  const data = await res.json();
  if (!data.ok) {
    throw new TelegramApiError("sendVideoToForum", data);
  }
  return data.result;
}
