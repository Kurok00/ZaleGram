import fetch from "node-fetch";
import { TELEGRAM_BOT_TOKEN, FORUM_CHAT_ID } from "../config/env.js";
import { logBackend, logBackendError } from "../utils/logger.js";

const TELEGRAM_API_BASE = process.env.TELEGRAM_API_BASE_URL || "https://api.telegram.org";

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
  logBackend("tg_call", { method, hasBody: !!body, bodyKeys: body ? Object.keys(body) : [] });
  const url = `${TELEGRAM_API_BASE}/bot${TELEGRAM_BOT_TOKEN}/${method}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) {
    logBackendError("tg_error", new Error(data.description || "unknown"), { method, errorCode: data.error_code });
    throw new TelegramApiError(method, data);
  }
  logBackend("tg_success", { method });
  return data.result;
}

export async function sendMessage(chatId, text, extra = {}) {
  logBackend("sendMessage", { chatId, textLen: text?.length ?? 0, extraKeys: Object.keys(extra) });
  return tg("sendMessage", { chat_id: chatId, text, ...extra });
}

export async function sendForumMessage(threadId, text, extra = {}) {
  if (!FORUM_CHAT_ID) {
    throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  }
  logBackend("sendForumMessage", { threadId, textLen: text?.length ?? 0 });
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
  logBackend("sendForumContextMessage", { hasTopicInfo: !!topicInfo, textLen: text?.length ?? 0 });
  return sendMessage(FORUM_CHAT_ID, text, extra);
}

export async function editMessageText(chatId, messageId, text, extra = {}) {
  logBackend("editMessageText", { chatId, messageId, textLen: text?.length ?? 0 });
  return tg("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    ...extra,
  });
}

export async function sendDocument(chatId, buffer, fileName, extra = {}) {
  logBackend("sendDocument", { chatId, fileName, bytes: buffer?.byteLength ?? 0 });
  const form = new FormData();
  form.append("chat_id", String(chatId));
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== null) form.append(key, String(value));
  }
  form.append("document", new Blob([buffer], { type: "application/json" }), fileName);

  const url = `${TELEGRAM_API_BASE}/bot${TELEGRAM_BOT_TOKEN}/sendDocument`;
  const res = await fetch(url, {
    method: "POST",
    body: form,
  });
  const data = await res.json();
  if (!data.ok) {
    logBackendError("sendDocument_error", new Error(data.description || "unknown"), { chatId, fileName });
    throw new Error(`Telegram API error (sendDocument): ${data.description || "unknown"}`);
  }
  logBackend("sendDocument_success", { chatId, fileName });
  return data.result;
}

export async function sendAdminMessage(text, extra = {}) {
  const { ADMIN_CHAT_ID } = await import("../config/env.js");
  if (!ADMIN_CHAT_ID) { logBackend("sendAdminMessage_skipped", { reason: "no_admin_chat" }); return null; }
  try {
    logBackend("sendAdminMessage", { textLen: text?.length ?? 0 });
    return await sendMessage(ADMIN_CHAT_ID, text, extra);
  } catch (err) {
    logBackendError("sendAdminMessage_failed", err);
    return null;
  }
}

export async function sendPhoto(chatId, base64Png, caption) {
  logBackend("sendPhoto", { chatId, hasCaption: !!caption, base64Len: (base64Png || "").length });
  const cleanedBase64 = String(base64Png || "").replace(/^data:image\/[^;]+;base64,/, "");
  const form = new FormData();
  form.append("chat_id", String(chatId));
  if (caption) form.append("caption", caption);
  form.append("photo", new Blob([Buffer.from(cleanedBase64, "base64")], { type: "image/jpeg" }), "photo.jpg");

  const url = `${TELEGRAM_API_BASE}/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`;
  const res = await fetch(url, {
    method: "POST",
    body: form,
  });
  const data = await res.json();
  if (!data.ok) {
    logBackendError("sendPhoto_error", new Error(data.description || "unknown"), { chatId });
    throw new Error(`Telegram API error (sendPhoto): ${data.description || "unknown"}`);
  }
  logBackend("sendPhoto_success", { chatId });
  return data.result;
}

export async function sendPhotoToForum(topicId, photoSource, caption) {
  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  logBackend("sendPhotoToForum", { topicId, hasCaption: !!caption, sourceType: /^https?:\/\//i.test(String(photoSource || "")) ? "url" : "base64" });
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

  const url = `${TELEGRAM_API_BASE}/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`;
  const res = await fetch(url, {
    method: "POST",
    body: form,
  });
  const data = await res.json();
  if (!data.ok) {
    logBackendError("sendPhotoToForum_error", new TelegramApiError("sendPhotoToForum", data));
    throw new TelegramApiError("sendPhotoToForum", data);
  }
  logBackend("sendPhotoToForum_success", { topicId });
  return data.result;
}

export async function deleteTelegramForumMessage(topicId, messageId) {
  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  logBackend("deleteTelegramForumMessage", { topicId, messageId });
  return tg("deleteMessage", {
    chat_id: FORUM_CHAT_ID,
    message_thread_id: topicId,
    message_id: messageId,
  });
}

export async function pinTelegramForumMessage(topicId, messageId) {
  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  logBackend("pinTelegramForumMessage", { topicId, messageId });
  return tg("pinChatMessage", {
    chat_id: FORUM_CHAT_ID,
    message_thread_id: topicId,
    message_id: messageId,
    disable_notification: true,
  });
}

export async function sendStickerToForum(topicId, stickerSource, caption) {
  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  logBackend("sendStickerToForum", { topicId, hasCaption: !!caption, sourceType: /^https?:\/\//i.test(String(stickerSource || "")) ? "url" : "base64" });
  const form = new FormData();
  form.append("chat_id", String(FORUM_CHAT_ID));
  form.append("message_thread_id", String(topicId));
  if (caption) form.append("caption", caption);

  const source = String(stickerSource || "").trim();
  if (!source) throw new Error("Missing sticker source for Telegram relay.");

  if (/^https?:\/\//i.test(source)) {
    // Download sticker ourselves to bypass Zalo CDN auth restrictions
    try {
      const dlRes = await fetch(source);
      if (dlRes.ok) {
        const buf = Buffer.from(await dlRes.arrayBuffer());
        const ext = (dlRes.headers.get("content-type") || "").includes("png") ? "png" : "webp";
        form.append("photo", new Blob([buf], { type: `image/${ext}` }), `sticker.${ext}`);
      } else {
        throw new Error(`HTTP ${dlRes.status}`);
      }
    } catch (dlErr) {
      logBackend("sendStickerToForum_download_fallback", { error: dlErr?.message || String(dlErr) });
      form.append("photo", source); // fallback: let Telegram try to fetch it
    }
  } else {
    const cleaned = source.replace(/^data:image\/[^;]+;base64,/, "");
    form.append("photo", new Blob([Buffer.from(cleaned, "base64")], { type: "image/png" }), "sticker.png");
  }

  const url = `${TELEGRAM_API_BASE}/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`;
  const res = await fetch(url, {
    method: "POST",
    body: form,
  });
  const data = await res.json();
  if (!data.ok) {
    logBackendError("sendStickerToForum_error", new TelegramApiError("sendStickerToForum", data));
    throw new TelegramApiError("sendStickerToForum", data);
  }
  logBackend("sendStickerToForum_success", { topicId });
  return data.result;
}

export async function sendVideoToForum(topicId, base64Video, caption) {
  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  logBackend("sendVideoToForum", { topicId, hasCaption: !!caption, sourceType: /^https?:\/\//i.test(String(base64Video || "")) ? "url" : "base64" });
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

  const url = `${TELEGRAM_API_BASE}/bot${TELEGRAM_BOT_TOKEN}/sendVideo`;
  const res = await fetch(url, {
    method: "POST",
    body: form,
  });
  const data = await res.json();
  if (!data.ok) {
    logBackendError("sendVideoToForum_error", new TelegramApiError("sendVideoToForum", data));
    throw new TelegramApiError("sendVideoToForum", data);
  }
  logBackend("sendVideoToForum_success", { topicId });
  return data.result;
}
