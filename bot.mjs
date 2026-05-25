import fs from "node:fs";
import fetch from "node-fetch";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Zalo, LoginQRCallbackEventType, ThreadType } from "zca-js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = __dirname;
const CREDENTIALS_DIR = path.join(REPO_ROOT, "credentials");

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadEnvFile(path.join(REPO_ROOT, ".env"));

const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
if (!TELEGRAM_BOT_TOKEN) {
  throw new Error("Missing TELEGRAM_BOT_TOKEN in environment.");
}

if (!fs.existsSync(CREDENTIALS_DIR)) {
  fs.mkdirSync(CREDENTIALS_DIR, { recursive: true });
}

const sessions = new Map();
const loginInProgress = new Set();
const RELAY_STATE_PATH = path.join(REPO_ROOT, "relay-state.json");
const REPLAY_BIND_HINT = "Dùng /bind bằng cách reply vào tin nhắn này để tạo topic riêng.";

function parseChatId(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return null;

  const asNumber = Number(trimmed);
  return Number.isNaN(asNumber) ? trimmed : asNumber;
}

const FORUM_CHAT_ID = parseChatId(process.env.TELEGRAM_FORUM_CHAT_ID);
const relayInboxTopics = new Map();
const relayThreadTopics = new Map();
const relayTopicThreads = new Map();
const relayMessageIndex = new Map();

function loadRelayState() {
  if (!fs.existsSync(RELAY_STATE_PATH)) return;

  try {
    const parsed = JSON.parse(fs.readFileSync(RELAY_STATE_PATH, "utf8"));
    const inboxes = parsed?.inboxes || {};
    const threads = parsed?.threads || {};
    const messages = parsed?.messages || {};

    for (const [userId, info] of Object.entries(inboxes)) {
      if (!info?.topicId) continue;
      relayInboxTopics.set(String(userId), {
        topicId: info.topicId,
        topicName: info.topicName || null,
      });
      relayTopicThreads.set(String(info.topicId), {
        kind: "inbox",
        userId: String(userId),
      });
    }

    for (const [threadKey, info] of Object.entries(threads)) {
      if (!info?.topicId) continue;
      relayThreadTopics.set(threadKey, {
        topicId: info.topicId,
        topicName: info.topicName || null,
        userId: info.userId || null,
        threadType: info.threadType || null,
        threadId: info.threadId || null,
      });
      relayTopicThreads.set(String(info.topicId), {
        kind: "thread",
        userId: String(info.userId || ""),
        threadKey,
      });
    }

    for (const [messageId, info] of Object.entries(messages)) {
      if (!info?.threadKey) continue;
      relayMessageIndex.set(String(messageId), {
        userId: info.userId || null,
        threadKey: info.threadKey,
        threadType: info.threadType || null,
        threadId: info.threadId || null,
        senderId: info.senderId || null,
        senderName: info.senderName || null,
      });
    }
  } catch (error) {
    console.error("Failed to load relay state:", error);
  }
}

function saveRelayState() {
  const inboxes = {};
  const threads = {};
  const messages = {};

  for (const [userId, info] of relayInboxTopics.entries()) {
    inboxes[userId] = info;
  }

  for (const [threadKey, info] of relayThreadTopics.entries()) {
    threads[threadKey] = info;
  }

  for (const [messageId, info] of relayMessageIndex.entries()) {
    messages[messageId] = info;
  }

  fs.writeFileSync(RELAY_STATE_PATH, JSON.stringify({ inboxes, threads, messages }, null, 2), "utf8");
}

loadRelayState();

function credentialsPathOf(userId) {
  return path.join(CREDENTIALS_DIR, `${userId}.json`);
}

function saveCredentials(userId, credentials) {
  fs.writeFileSync(credentialsPathOf(userId), JSON.stringify(credentials, null, 2), "utf8");
}

function loadCredentials(userId) {
  const p = credentialsPathOf(userId);
  if (!fs.existsSync(p)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!parsed?.imei || !parsed?.userAgent || !parsed?.cookie) return null;
    return parsed;
  } catch {
    return null;
  }
}

function deleteCredentials(userId) {
  const p = credentialsPathOf(userId);
  if (fs.existsSync(p)) fs.unlinkSync(p);
}

function threadKeyForZaloMessage(userId, message) {
  return `${userId}:${message.type}:${message.threadId}`;
}

function topicNameForZaloMessage(message) {
  const rawName = message.data?.dName || message.data?.uidFrom || "Zalo";
  const kind = message.type === ThreadType.Group ? "Nhóm" : "Zalo";
  const topicName = `${kind}: ${rawName}`;
  return topicName.slice(0, 128);
}

function getRelayTopicInfo(threadKey) {
  return relayThreadTopics.get(threadKey) || null;
}

function getInboxTopicInfo(userId) {
  return relayInboxTopics.get(String(userId)) || null;
}

function setRelayTopicInfo(threadKey, topicInfo) {
  relayThreadTopics.set(threadKey, topicInfo);
  relayTopicThreads.set(String(topicInfo.topicId), {
    kind: "thread",
    userId: String(topicInfo.userId || ""),
    threadKey,
  });
  saveRelayState();
}

function setInboxTopicInfo(userId, topicInfo) {
  relayInboxTopics.set(String(userId), topicInfo);
  relayTopicThreads.set(String(topicInfo.topicId), {
    kind: "inbox",
    userId: String(userId),
  });
  saveRelayState();
}

function setRelayMessageIndex(messageId, info) {
  relayMessageIndex.set(String(messageId), info);
  saveRelayState();
}

function deleteRelayMessageIndex(messageId) {
  relayMessageIndex.delete(String(messageId));
  saveRelayState();
}

async function ensureInboxTopic(session, userId) {
  let topicInfo = getInboxTopicInfo(userId);
  if (topicInfo) return topicInfo;

  if (!FORUM_CHAT_ID) {
    throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  }

  const createdTopic = await tg("createForumTopic", {
    chat_id: FORUM_CHAT_ID,
    name: `Inbox ${userId}`,
  });

  topicInfo = {
    topicId: createdTopic.message_thread_id,
    topicName: createdTopic.name || `Inbox ${userId}`,
  };
  setInboxTopicInfo(userId, topicInfo);

  return topicInfo;
}

function getSessionByUserId(userId) {
  return sessions.get(Number(userId)) || sessions.get(String(userId)) || null;
}

function describeZaloContent(content) {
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

function formatZaloRelayMessage(message, { pendingBind = false } = {}) {
  const isGroup = message.type === ThreadType.Group;
  const sender = message.data.dName || message.data.uidFrom || "Zalo";
  const body = describeZaloContent(message.data.content);
  let text = "";
  if (isGroup) {
    // In đậm tên người gửi, sau đó là nội dung
    text = `*${sender}*: ${body}`;
  } else {
    // Cá nhân chỉ gửi nội dung
    text = body;
  }
  if (pendingBind) text += `\n${REPLAY_BIND_HINT}`;
  return text;
}

async function tg(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram API error (${method}): ${data.description || "unknown"}`);
  }
  return data.result;
}

async function sendMessage(chatId, text, extra = {}) {
  return tg("sendMessage", { chat_id: chatId, text, ...extra });
}

async function sendForumMessage(threadId, text, extra = {}) {
  if (!FORUM_CHAT_ID) {
    throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  }

  return sendMessage(FORUM_CHAT_ID, text, {
    message_thread_id: threadId,
    ...extra,
  });
}

// Admin chat for alerts (falls back to forum chat if not set)
const ADMIN_CHAT_ID = parseChatId(process.env.TELEGRAM_ADMIN_CHAT_ID) || FORUM_CHAT_ID || null;

async function sendAdminMessage(text, extra = {}) {
  if (!ADMIN_CHAT_ID) return null;
  try {
    return await sendMessage(ADMIN_CHAT_ID, text, extra);
  } catch (err) {
    console.error('Failed to send admin alert:', err);
    return null;
  }
}

// Periodic health heartbeat to admin chat
const HEALTH_PING_INTERVAL_MS = Number(process.env.HEALTH_PING_INTERVAL_MS || 2 * 60 * 60 * 1000); // default 2 hours
if (ADMIN_CHAT_ID) {
  setInterval(() => {
    try {
      sendAdminMessage(`✅ ZaleGram bot is alive. Uptime: ${Math.floor(process.uptime())}s`);
    } catch (e) {
      console.error('Health ping failed:', e);
    }
  }, HEALTH_PING_INTERVAL_MS);
}

// Global process error handlers to notify admin when possible
process.on('uncaughtException', async (err) => {
  console.error('Uncaught exception:', err);
  try {
    await sendAdminMessage(`⚠️ ZaleGram bot crashed with uncaught exception:\n${String(err && err.stack ? err.stack : err)}`);
  } catch (_) {}
  // Let the process exit after notifying
  process.exit(1);
});

process.on('unhandledRejection', async (reason) => {
  console.error('Unhandled rejection:', reason);
  try {
    await sendAdminMessage(`⚠️ ZaleGram bot unhandled promise rejection:\n${String(reason)}`);
  } catch (_) {}
});

async function sendPhoto(chatId, base64Png, caption) {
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

// Gửi ảnh vào đúng topic của forum (Zalo -> Telegram relay)
async function sendPhotoToForum(topicId, base64Image, caption) {
  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  const cleanedBase64 = String(base64Image || "").replace(/^data:image\/[^;]+;base64,/, "");
  const form = new FormData();
  form.append("chat_id", String(FORUM_CHAT_ID));
  form.append("message_thread_id", String(topicId));
  if (caption) form.append("caption", caption);
  form.append("photo", new Blob([Buffer.from(cleanedBase64, "base64")], { type: "image/jpeg" }), "photo.jpg");

  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`, {
    method: "POST",
    body: form,
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram API error (sendPhotoToForum): ${data.description || "unknown"}`);
  }
  return data.result;
}

// Gửi video vào đúng topic của forum (Zalo -> Telegram relay)
async function sendVideoToForum(topicId, base64Video, caption) {
  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  const cleanedBase64 = String(base64Video || "").replace(/^data:video\/[^;]+;base64,/, "");
  const form = new FormData();
  form.append("chat_id", String(FORUM_CHAT_ID));
  form.append("message_thread_id", String(topicId));
  if (caption) form.append("caption", caption);
  form.append("video", new Blob([Buffer.from(cleanedBase64, "base64")], { type: "video/mp4" }), "video.mp4");

  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendVideo`, {
    method: "POST",
    body: form,
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram API error (sendVideoToForum): ${data.description || "unknown"}`);
  }
  return data.result;
}

async function ensureRelayBridge(session, userId, chatId) {
  if (!session || session.relayListenerStarted || !session.api?.listener) return;

  session.relayListenerStarted = true;

  session.api.listener.on("message", async (message) => {
    try {
      if (message.isSelf) return;
      if (!FORUM_CHAT_ID) {
        console.warn("TELEGRAM_FORUM_CHAT_ID is not configured; skipping Zalo relay.");
        return;
      }

      const threadKey = threadKeyForZaloMessage(userId, message);
      const boundTopicInfo = getRelayTopicInfo(threadKey);
      const destinationTopicInfo = boundTopicInfo || (await ensureInboxTopic(session, userId));
      // Ưu tiên gửi media nếu có
      let sentMessage = null;
      const caption = formatZaloRelayMessage(message, { pendingBind: !boundTopicInfo });
      if (message.data?.attachments && Array.isArray(message.data.attachments) && message.data.attachments.length > 0) {
        for (const att of message.data.attachments) {
          if (att.type === "image" && att.data?.base64) {
            // Gửi ảnh vào đúng topic
            sentMessage = await sendPhotoToForum(destinationTopicInfo.topicId, att.data.base64, caption);
          } else if (att.type === "video" && att.data?.base64) {
            // Gửi video vào đúng topic
            sentMessage = await sendVideoToForum(destinationTopicInfo.topicId, att.data.base64, caption);
          } else {
            // Các loại file khác
            sentMessage = await sendForumMessage(destinationTopicInfo.topicId, `[File] ${caption}`);
          }
        }
      } else {
        sentMessage = await sendForumMessage(
          destinationTopicInfo.topicId,
          caption
        );
      }

      if (!boundTopicInfo && sentMessage?.message_id) {
        setRelayMessageIndex(sentMessage.message_id, {
          userId,
          threadKey,
          threadType: message.type,
          threadId: message.threadId,
          senderId: message.data?.uidFrom || null,
          senderName: message.data?.dName || null,
        });
      }
    } catch (error) {
      console.error("Relay failed:", error);
    }
  });

  session.api.listener.on("error", (error) => {
    console.error("Zalo listener error:", error);
  });

  session.api.listener.start({ retryOnClose: true });

  if (chatId) {
    if (FORUM_CHAT_ID) {
      await sendMessage(chatId, "Đã bật bridge Zalo -> Telegram. Tin nhắn chưa bind sẽ vào topic Inbox, sau đó bạn có thể /bind bằng reply để tách topic riêng.");
    } else {
      await sendMessage(chatId, "Đã đăng nhập Zalo, nhưng chưa cấu hình TELEGRAM_FORUM_CHAT_ID để relay sang Telegram.");
    }
  }
}

async function ensureSession(userId, chatId) {
  const existing = sessions.get(userId);
  if (existing) {
    if (chatId) existing.telegramChatId = chatId;
    await ensureRelayBridge(existing, userId, chatId);
    return existing;
  }

  const credentials = loadCredentials(userId);
  if (!credentials) {
    if (chatId) {
      await sendMessage(chatId, "⚠️ Bạn chưa đăng nhập Zalo. Dùng /login để đăng nhập bằng QR.");
    }
    return null;
  }

  try {
    const zalo = new Zalo();
    const api = await zalo.login(credentials);
    const session = {
      api,
      createdAt: new Date().toISOString(),
      credentials,
      telegramChatId: chatId,
      relayListenerStarted: false,
    };

    sessions.set(userId, session);
    await ensureRelayBridge(session, userId, chatId);
    await sendMessage(chatId, "Đã khôi phục phiên Zalo từ credentials đã lưu.");
    return session;
  } catch {
    deleteCredentials(userId);
    if (chatId) {
      await sendMessage(chatId, "⚠️ Phiên Zalo đã hết hạn hoặc mất kết nối. Dùng /login để đăng nhập lại.");
    }
    return null;
  }
}

async function handleStart(chatId) {
  await sendMessage(
    chatId,
    "Xin chào!\n" +
      "Dùng các lệnh:\n" +
      "/login - Đăng nhập Zalo bằng QR theo cách zca-js\n" +
      "/status - Kiểm tra trạng thái phiên\n" +
      "/logout - Xóa phiên đăng nhập\n" +
      "Nếu đã cấu hình TELEGRAM_FORUM_CHAT_ID, tin nhắn chưa bind sẽ vào topic Inbox. Reply /bind vào tin nhắn đó để tách topic riêng."
  );
}

async function handleLogin(userId, chatId) {
  if (loginInProgress.has(userId)) {
    await sendMessage(chatId, "Bạn đang có phiên /login chạy dở. Vui lòng đợi hoàn tất.");
    return;
  }

  loginInProgress.add(userId);

  try {
    const existingSession = await ensureSession(userId, chatId);
    if (existingSession) {
      await sendMessage(chatId, "Bạn đã đăng nhập sẵn. Dùng /status để kiểm tra.");
      return;
    }

    await sendMessage(chatId, "Bắt đầu tạo QR đăng nhập Zalo...");

    const zalo = new Zalo();
    let latestCredentials = null;

    const api = await zalo.loginQR({}, async (event) => {
      switch (event.type) {
        case LoginQRCallbackEventType.QRCodeGenerated:
          await sendPhoto(chatId, event.data.image, "Quét QR trong app Zalo để đăng nhập.");
          break;
        case LoginQRCallbackEventType.QRCodeScanned:
          await sendMessage(chatId, `Đã quét QR: ${event.data.display_name}. Xác nhận trên điện thoại...`);
          break;
        case LoginQRCallbackEventType.QRCodeExpired:
          await sendMessage(chatId, "QR đã hết hạn. Vui lòng chạy lại /login.");
          break;
        case LoginQRCallbackEventType.QRCodeDeclined:
          await sendMessage(chatId, "Bạn đã từ chối QR login. Hãy chạy lại /login nếu muốn thử lại.");
          break;
        case LoginQRCallbackEventType.GotLoginInfo:
          latestCredentials = {
            cookie: event.data.cookie,
            imei: event.data.imei,
            userAgent: event.data.userAgent,
          };
          break;
        default:
          break;
      }
    });

    await api.fetchAccountInfo();

    const createdAt = new Date().toISOString();
    const session = {
      api,
      createdAt,
      credentials: latestCredentials,
      telegramChatId: chatId,
      relayListenerStarted: false,
    };

    sessions.set(userId, session);
    await ensureRelayBridge(session, userId, chatId);

    if (latestCredentials) {
      saveCredentials(userId, latestCredentials);
    }

    await sendMessage(chatId, "Đăng nhập Zalo thành công (zca-js).\nCredentials đã được lưu để tái sử dụng.");
  } catch (error) {
    console.error("Login failed:", error);
    await sendMessage(chatId, "Đăng nhập thất bại. Vui lòng chạy /login để thử lại.");
  } finally {
    loginInProgress.delete(userId);
  }
}

async function handleStatus(userId, chatId) {
  const session = (await ensureSession(userId, chatId)) || sessions.get(userId);
  if (!session) {
    await sendMessage(chatId, "Bạn chưa đăng nhập. Dùng /login để đăng nhập bằng QR.");
    return;
  }

  const topicCount = relayThreadTopics.size;
  const inboxTopic = getInboxTopicInfo(userId);
  await sendMessage(
    chatId,
    `Đang đăng nhập Zalo.\nThời điểm tạo phiên: ${session.createdAt}\nInbox topic: ${inboxTopic?.topicId || "chưa tạo"}\nForum topics đã map: ${topicCount}`
  );
}

async function handleLogout(userId, chatId) {
  const session = sessions.get(userId);
  if (session?.api?.listener?.stop) {
    try {
      session.api.listener.stop();
    } catch {
      // Ignore stop errors during cleanup.
    }
  }

  // Chỉ xóa session đang chạy và các pending message chưa bind.
  // KHÔNG xóa relayThreadTopics / relayTopicThreads / relayInboxTopics —
  // các topic binding này cần được giữ lại để sau khi login lại,
  // tin nhắn Zalo vẫn tự động đi vào đúng topic Telegram đã bind trước đó.
  sessions.delete(userId);

  // Xóa các pending message index của user này (chưa bind, không còn cần thiết)
  for (const [messageId, info] of relayMessageIndex.entries()) {
    if (String(info.userId) === String(userId)) {
      relayMessageIndex.delete(messageId);
    }
  }

  saveRelayState();
  deleteCredentials(userId);
  await sendMessage(
    chatId,
    "Đã logout và xóa credentials đã lưu.\n" +
    "ℹ️ Các topic bind đã thiết lập vẫn được giữ nguyên — sau khi /login lại, tin nhắn sẽ tự động đi vào đúng topic cũ."
  );
}

function parseBindCommand(text) {
  const trimmed = (text || "").trim();
  if (!trimmed.toLowerCase().startsWith("/bind")) return null;

  const rest = trimmed.slice(5).trim();
  return rest || null;
}

function topicInfoForReply(message) {
  const replyMessageId = message?.reply_to_message?.message_id;
  if (!replyMessageId) return null;
  return relayMessageIndex.get(String(replyMessageId)) || null;
}

async function handleForumBindCommand(message, topicMapping, topicInfo) {
  const customTopicName = parseBindCommand(message?.text || "");
  const replyInfo = topicInfoForReply(message);

  if (!replyInfo) {
    await sendForumMessage(topicInfo.topicId, "Hãy reply /bind vào đúng tin nhắn Zalo đã được chuyển vào Inbox topic.");
    return;
  }

  const existing = getRelayTopicInfo(replyInfo.threadKey);
  if (existing) {
    await sendForumMessage(existing.topicId, "Người gửi này đã được bind vào topic riêng rồi.");
    return;
  }

  const session = getSessionByUserId(replyInfo.userId);
  if (!session) {
    await sendForumMessage(topicInfo.topicId, "Không tìm thấy session Zalo tương ứng để bind.");
    return;
  }

  const sourceName = customTopicName || `Zalo: ${replyInfo.senderName || replyInfo.senderId || replyInfo.threadId}`;

  const createdTopic = await tg("createForumTopic", {
    chat_id: FORUM_CHAT_ID,
    name: sourceName,
  });

  const newTopicInfo = {
    topicId: createdTopic.message_thread_id,
    topicName: createdTopic.name || sourceName,
    userId: replyInfo.userId,
    threadType: replyInfo.threadType,
    threadId: replyInfo.threadId,
  };

  setRelayTopicInfo(replyInfo.threadKey, newTopicInfo);
  deleteRelayMessageIndex(message.reply_to_message.message_id);

  await sendForumMessage(newTopicInfo.topicId, `Đã bind topic riêng cho người gửi này. Từ giờ tin nhắn tiếp theo sẽ đi thẳng vào topic này.`);
  await sendForumMessage(topicInfo.topicId, `Đã bind thành công sang topic ${newTopicInfo.topicId}. Topic Inbox này sẽ được xoá để tránh rối.`);

  // Xoá topic Inbox cũ trên Telegram (nếu là topic Inbox)
  if (topicMapping.kind === "inbox" && topicInfo.topicId) {
    try {
      await tg("deleteForumTopic", {
        chat_id: FORUM_CHAT_ID,
        message_thread_id: topicInfo.topicId,
      });
    } catch (err) {
      console.error("Không thể xoá topic Inbox:", err);
    }
  }
}

async function handleTelegramForumMessage(message) {
  const text = (message?.text || "").trim();
  const chatId = message?.chat?.id;
  const topicId = message?.message_thread_id;
  if (!chatId || !topicId) return;
  if (!FORUM_CHAT_ID || chatId !== FORUM_CHAT_ID) return;
  if (message?.from?.is_bot) return;

  const topicMapping = relayTopicThreads.get(String(topicId));
  if (!topicMapping) {
    await sendForumMessage(topicId, "Topic này chưa được liên kết với luồng relay nào.");
    return;
  }

  if (text.startsWith("/bind")) {
    if (topicMapping.kind !== "inbox") {
      await sendForumMessage(topicId, "Chỉ bind từ Inbox topic. Reply /bind vào tin nhắn Zalo ở Inbox topic để tách topic riêng.");
      return;
    }

    await handleForumBindCommand(message, topicMapping, { topicId });
    return;
  }

  // Khi không có text lẫn media thì bỏ qua
  const hasMedia = !!(message.photo || message.video || message.document);
  if (!text && !hasMedia) return;
  if (text && text.startsWith("/")) return;

  if (topicMapping.kind === "inbox" && !text.startsWith("/bind")) {
    await sendForumMessage(topicId, "Reply /bind vào tin nhắn Zalo tương ứng để tạo topic riêng cho người gửi này.");
    return;
  }

  const topicInfo = getRelayTopicInfo(topicMapping.threadKey);
  if (!topicInfo) {
    await sendForumMessage(topicId, "Topic này thiếu metadata liên kết Zalo. Hãy bind lại từ Inbox topic.");
    return;
  }

  const session = getSessionByUserId(topicInfo?.userId);
  if (!session) {
    await sendForumMessage(topicId, "Chưa có phiên Zalo nào đang hoạt động.");
    return;
  }

  // Hàm tải file từ Telegram và trả về { mime, base64 }
  async function downloadTelegramFile(fileObj) {
    let fileId = null;
    if (Array.isArray(fileObj)) {
      // photo: chọn kích thước lớn nhất
      fileId = fileObj[fileObj.length - 1].file_id;
    } else if (fileObj && fileObj.file_id) {
      fileId = fileObj.file_id;
    } else {
      return null;
    }
    const fileInfo = await tg('getFile', { file_id: fileId });
    if (!fileInfo || !fileInfo.file_path) return null;
    const url = `https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${fileInfo.file_path}`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get('content-type') || 'application/octet-stream';
    const base64 = `data:${contentType};base64,${buf.toString('base64')}`;
    return { mime: contentType, base64 };
  }

  // Nếu message có media (photo/video/document), tải file từ Telegram và gửi sang Zalo
  if (message.photo || message.video || message.document) {
    try {
      if (message.photo) {
        const file = await downloadTelegramFile(message.photo);
        if (file) {
          await session.api.sendMessage(
            { attachments: [{ type: 'image', data: { base64: file.base64 } }] },
            topicInfo.threadId,
            topicInfo.threadType
          );
        }
      } else if (message.video) {
        const file = await downloadTelegramFile(message.video);
        if (file) {
          await session.api.sendMessage(
            { attachments: [{ type: 'video', data: { base64: file.base64 } }] },
            topicInfo.threadId,
            topicInfo.threadType
          );
        }
      } else if (message.document) {
        const file = await downloadTelegramFile(message.document);
        if (file) {
          await session.api.sendMessage(
            { attachments: [{ type: 'file', data: { base64: file.base64, filename: message.document.file_name } }] },
            topicInfo.threadId,
            topicInfo.threadType
          );
        }
      }
      // Gửi kèm caption nếu có
      if (message.caption) {
        await session.api.sendMessage({ msg: message.caption }, topicInfo.threadId, topicInfo.threadType);
      }
    } catch (err) {
      console.error('Forward media to Zalo failed:', err);
      await sendForumMessage(topicId, 'Không thể gửi file đến Zalo: ' + String(err?.message || err));
    }
    return;
  }

  // Nếu không có media, gửi text bình thường
  if (text) {
    await session.api.sendMessage({ msg: text }, topicInfo.threadId, topicInfo.threadType);
  }
}

async function handleTelegramMessage(message) {
  const text = (message?.text || "").trim();
  const chatId = message?.chat?.id;
  const userId = message?.from?.id;
  if (!chatId || !userId) return;

  if (FORUM_CHAT_ID && chatId === FORUM_CHAT_ID && message?.message_thread_id) {
    return handleTelegramForumMessage(message);
  }

  if (text.startsWith("/start")) return handleStart(chatId);
  if (text.startsWith("/login")) return handleLogin(userId, chatId);
  if (text.startsWith("/status")) return handleStatus(userId, chatId);
  if (text.startsWith("/logout")) return handleLogout(userId, chatId);

  // Lệnh quản lý backend server
  if (text.startsWith("/health")) {
    await sendMessage(chatId, "✅ Bot is running!");
    return;
  }
  if (text.startsWith("/info")) {
    const uptime = process.uptime();
    await sendMessage(chatId, `Bot version: 1.0.0\nUptime: ${Math.floor(uptime)}s`);
    return;
  }

  if (text) {
    const session = sessions.get(userId);
    if (session && FORUM_CHAT_ID) {
      await sendMessage(chatId, "Hãy gửi tin nhắn trong topic forum tương ứng để trả lời Zalo.");
      return;
    }
  }
}

async function run() {
  let offset = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      const updates = await tg("getUpdates", {
        offset,
        timeout: 30,
        allowed_updates: ["message"],
      });

      for (const upd of updates) {
        offset = upd.update_id + 1;
        if (upd.message) {
          // no-await-in-loop intentionally to keep command order per update
          await handleTelegramMessage(upd.message);
        }
      }
    } catch (error) {
      console.error("Polling error:", error);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
