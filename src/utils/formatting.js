import { ThreadType } from "zca-js";

export function describeZaloContent(content) {
  if (typeof content === "string") {
    const trimmed = content.trim();
    return trimmed || "[Tin nhắn trống]";
  }

  if (content && typeof content === "object") {
    const candidate =
      (typeof content.title === "string" && content.title.trim()) ||
      (typeof content.description === "string" && content.description.trim()) ||
      (typeof content.href === "string" && content.href.trim()) ||
      null;

    if (candidate) return candidate;
    return "[Tin nhắn đính kèm]";
  }

  return "[Tin nhắn trống]";
}

export function messageCaptionFromContent(content) {
  if (typeof content === "string") {
    const trimmed = content.trim();
    return trimmed || "";
  }

  if (content && typeof content === "object") {
    const candidate =
      (typeof content.title === "string" && content.title.trim()) ||
      (typeof content.description === "string" && content.description.trim()) ||
      null;

    return candidate || "";
  }

  return "";
}

export function extractZaloPhotoSourceFromContent(content) {
  if (!content || typeof content !== "object") return null;
  return (
    (typeof content.href === "string" && content.href.trim()) ||
    (typeof content.thumb === "string" && content.thumb.trim()) ||
    null
  );
}

export function extractZaloStickerFromMessage(message) {
  const attachments = Array.isArray(message?.data?.attachments) ? message.data.attachments : [];
  for (const att of attachments) {
    if (att.type === "sticker") {
      const data = att?.data || {};
      return {
        kind: "sticker",
        stickerId: String(data.stickerId || ""),
        categoryId: String(data.categoryId || ""),
        source: data.src || data.url || data.href || null,
      };
    }
  }

  const content = message?.data?.content;
  if (content && typeof content === "object") {
    const src = content.src || content.url || content.href || null;
    const stickerId = String(content.stickerId || content.sticker_id || "");
    if (src || stickerId) {
      return { kind: "sticker", stickerId, categoryId: "", source: src };
    }
  }

  return null;
}

export function extractZaloMediaFromMessage(message) {
  const attachments = Array.isArray(message?.data?.attachments) ? message.data.attachments : [];
  for (const att of attachments) {
    const data = att?.data || {};
    if (att.type === "image") {
      return {
        kind: "photo",
        source: data.base64 || data.url || data.href || data.thumb || null,
        isBase64: !!data.base64,
      };
    }
    if (att.type === "video") {
      return {
        kind: "video",
        source: data.base64 || data.url || data.href || null,
        isBase64: !!data.base64,
      };
    }
    if (att.type === "file" || att.type === "document") {
      return {
        kind: "document",
        source: data.base64 || data.url || data.href || null,
        isBase64: !!data.base64,
      };
    }
  }

  const content = message?.data?.content;
  const contentPhoto = extractZaloPhotoSourceFromContent(content);
  if (contentPhoto) {
    return {
      kind: "photo",
      source: contentPhoto,
      isBase64: false,
    };
  }

  return null;
}

const REPLAY_BIND_HINT = "Dùng /bind bằng cách reply vào tin nhắn này để tạo topic riêng.";

export function formatZaloRelayMessage(message, { pendingBind = false } = {}) {
  const isGroup = message.type === ThreadType.Group;
  const sender = message.isSelf ? "Tôi" : message.data.dName || message.data.uidFrom || "Zalo";
  const sticker = extractZaloStickerFromMessage(message);
  if (sticker) {
    let text = isGroup ? `*${sender}*: ` : `${sender}: `;
    text += `[Sticker${sticker.stickerId ? ` #${sticker.stickerId}` : ""}]`;
    if (pendingBind) text += `\n${REPLAY_BIND_HINT}`;
    return text;
  }
  const body = describeZaloContent(message.data.content);
  let text = "";
  if (isGroup) {
    text = `*${sender}*: ${body}`;
  } else {
    text = `${sender}: ${body}`;
  }
  if (pendingBind) text += `\n${REPLAY_BIND_HINT}`;
  return text;
}
