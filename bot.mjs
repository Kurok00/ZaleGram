import fs from "node:fs";
import fetch from "node-fetch";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Zalo, LoginQRCallbackEventType, ThreadType } from "zca-js";
import sharp from "sharp";

// imageMetadataGetter bắt buộc từ zca-js v2.0.0 để gửi ảnh/gif bằng file path
async function imageMetadataGetter(filePath) {
  const data = await fs.promises.readFile(filePath);
  const metadata = await sharp(data).metadata();
  return {
    width: metadata.width,
    height: metadata.height,
    size: metadata.size || data.byteLength,
  };
}

// Tạo Zalo instance với imageMetadataGetter đã cấu hình sẵn
function makeZalo() {
  return new Zalo({ imageMetadataGetter });
}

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
const RELAY_STATE_BACKUP_FILE_NAME = "zalegram-relay-state.json";
const RELAY_STATE_BACKUP_CAPTION = "ZaleGram relay state backup";
const REPLAY_BIND_HINT = "Dùng /bind bằng cách reply vào tin nhắn này để tạo topic riêng.";

function parseChatId(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return null;

  const asNumber = Number(trimmed);
  return Number.isNaN(asNumber) ? trimmed : asNumber;
}

const FORUM_CHAT_ID = parseChatId(process.env.TELEGRAM_FORUM_CHAT_ID);
const TELEGRAM_STATE_BACKUP_TOPIC_ID = parseChatId(process.env.TELEGRAM_STATE_BACKUP_TOPIC_ID);
const relayInboxTopics = new Map();
const relayThreadTopics = new Map();
const relayTopicThreads = new Map();
const relayMessageIndex = new Map();
let relayStateBackupTimer = null;
let relayStateBackupInProgress = false;
let relayStateBackupQueued = false;
const POLLING_CONFLICT_BACKOFF_MS = Number(process.env.POLLING_CONFLICT_BACKOFF_MS || 30_000);
const POLLING_CONFLICT_LOG_INTERVAL_MS = Number(process.env.POLLING_CONFLICT_LOG_INTERVAL_MS || 60_000);
const RENDER_KEEPALIVE_INTERVAL_MS = Number(process.env.RENDER_KEEPALIVE_INTERVAL_MS || 9 * 60 * 1000);
const RENDER_KEEPALIVE_URL = String(
  process.env.RENDER_KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL || ""
).trim();

function logBackend(event, details = {}) {
  const payload = {
    event,
    ts: new Date().toISOString(),
    ...details,
  };
  console.log(`[ZaleGram] ${JSON.stringify(payload)}`);
}

function logBackendError(event, error, details = {}) {
  logBackend(event, {
    ...details,
    error: String(error?.message || error),
    stack: error?.stack || null,
  });
}

function relayStateCounts() {
  return {
    inboxes: relayInboxTopics.size,
    threads: relayThreadTopics.size,
    topicMappings: relayTopicThreads.size,
    messageIndexes: relayMessageIndex.size,
  };
}

class TelegramApiError extends Error {
  constructor(method, data) {
    super(`Telegram API error (${method}): ${data?.description || "unknown"}`);
    this.name = "TelegramApiError";
    this.method = method;
    this.errorCode = data?.error_code || null;
    this.description = data?.description || null;
  }
}

function isTelegramPollingConflict(error) {
  return (
    error instanceof TelegramApiError &&
    error.method === "getUpdates" &&
    error.errorCode === 409
  );
}

function isTelegramMessageThreadNotFound(error) {
  const description = String(error?.description || error?.message || error || "");
  return description.toLowerCase().includes("message thread not found");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function applyRelayState(parsed) {
  try {
    const inboxes = parsed?.inboxes || {};
    const threads = parsed?.threads || {};
    const messages = parsed?.messages || {};

    logBackend("relay_state_apply_start", {
      inboxKeys: Object.keys(inboxes),
      threadKeys: Object.keys(threads),
      messageCount: Object.keys(messages).length,
    });

    relayInboxTopics.clear();
    relayThreadTopics.clear();
    relayTopicThreads.clear();
    relayMessageIndex.clear();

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
        userId: info.userId ?? null,
        threadType: info.threadType ?? null,
        threadId: info.threadId ?? null,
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
        userId: info.userId ?? null,
        threadKey: info.threadKey,
        threadType: info.threadType ?? null,
        threadId: info.threadId ?? null,
        senderId: info.senderId ?? null,
        senderName: info.senderName || null,
      });
    }

    logBackend("relay_state_applied", relayStateCounts());
    return true;
  } catch (error) {
    logBackendError("relay_state_apply_failed", error);
    return false;
  }
}

function serializeRelayState() {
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

  return { inboxes, threads, messages };
}

function loadRelayStateFromDisk() {
  if (!fs.existsSync(RELAY_STATE_PATH)) return false;

  try {
    const parsed = JSON.parse(fs.readFileSync(RELAY_STATE_PATH, "utf8"));
    const applied = applyRelayState(parsed);
    logBackend("relay_state_load_disk", { applied, path: RELAY_STATE_PATH });
    return applied;
  } catch (error) {
    logBackendError("relay_state_load_disk_failed", error, { path: RELAY_STATE_PATH });
    return false;
  }
}

function saveRelayState() {
  fs.writeFileSync(RELAY_STATE_PATH, JSON.stringify(serializeRelayState(), null, 2), "utf8");
  logBackend("relay_state_saved_disk", relayStateCounts());
  scheduleRelayStateBackup();
}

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

function inboxKeyForZaloMessage(userId, message) {
  // Key dùng để lưu inbox topic — phải khớp với format trong applyRelayState (plain threadKey)
  // KHÔNG dùng prefix "inbox:" vì applyRelayState restore từ JSON dùng key gốc
  return threadKeyForZaloMessage(userId, message);
}

function inboxTopicNameForZaloMessage(userId, message) {
  const rawName = message.data?.dName || message.data?.uidFrom || message.threadId || userId;
  const topicName = `Inbox: ${rawName}`;
  return topicName.slice(0, 128);
}

function setRelayTopicInfo(threadKey, topicInfo) {
  relayThreadTopics.set(threadKey, topicInfo);
  relayTopicThreads.set(String(topicInfo.topicId), {
    kind: "thread",
    userId: String(topicInfo.userId || ""),
    threadKey,
  });
  logBackend("relay_topic_set", {
    threadKey,
    topicId: topicInfo.topicId,
    userId: topicInfo.userId ?? null,
    threadType: topicInfo.threadType ?? null,
    threadId: topicInfo.threadId ?? null,
  });
  saveRelayState();
}

function deleteRelayTopicInfo(threadKey, reason) {
  const topicInfo = relayThreadTopics.get(threadKey);
  if (!topicInfo) return;

  relayThreadTopics.delete(threadKey);
  if (topicInfo.topicId) relayTopicThreads.delete(String(topicInfo.topicId));
  logBackend("relay_topic_deleted", {
    reason,
    threadKey,
    topicId: topicInfo.topicId ?? null,
    userId: topicInfo.userId ?? null,
    threadType: topicInfo.threadType ?? null,
    threadId: topicInfo.threadId ?? null,
  });
  saveRelayState();
}

function getTopicMapping(topicId) {
  const key = String(topicId);
  const existing = relayTopicThreads.get(key);
  if (existing) {
    logBackend("topic_mapping_hit", { topicId: key, source: "direct", mapping: existing });
    return existing;
  }

  for (const [userId, info] of relayInboxTopics.entries()) {
    if (String(info?.topicId) !== key) continue;
    const mapping = {
      kind: "inbox",
      userId: String(userId),
    };
    relayTopicThreads.set(key, mapping);
    logBackend("topic_mapping_rebuilt", { topicId: key, source: "inbox", mapping });
    return mapping;
  }

  for (const [threadKey, info] of relayThreadTopics.entries()) {
    if (String(info?.topicId) !== key) continue;
    const mapping = {
      kind: "thread",
      userId: String(info.userId || ""),
      threadKey,
    };
    relayTopicThreads.set(key, mapping);
    logBackend("topic_mapping_rebuilt", { topicId: key, source: "thread", mapping });
    return mapping;
  }

  logBackend("topic_mapping_miss", { topicId: key, ...relayStateCounts() });
  return null;
}

function recoverRelayBindingsForUser(userId) {
  const normalizedUserId = String(userId);
  let recoveredInbox = 0;
  let recoveredThreads = 0;

  for (const [inboxKey, info] of relayInboxTopics.entries()) {
    const belongsToUser =
      inboxKey === normalizedUserId ||
      inboxKey === `inbox:${normalizedUserId}` ||
      inboxKey.startsWith(`${normalizedUserId}:`);
    if (!belongsToUser || !info?.topicId) continue;
    relayTopicThreads.set(String(info.topicId), {
      kind: "inbox",
      userId: normalizedUserId,
    });
    recoveredInbox += 1;
  }

  for (const [threadKey, info] of relayThreadTopics.entries()) {
    if (String(info?.userId || "") !== normalizedUserId || !info?.topicId) continue;
    relayTopicThreads.set(String(info.topicId), {
      kind: "thread",
      userId: normalizedUserId,
      threadKey,
    });
    recoveredThreads += 1;
  }

  logBackend("relay_bindings_recovered_for_user", {
    userId: normalizedUserId,
    recoveredInbox,
    recoveredThreads,
  });
  return { recoveredInbox, recoveredThreads };
}

function setInboxTopicInfo(userId, topicInfo) {
  relayInboxTopics.set(String(userId), topicInfo);
  relayTopicThreads.set(String(topicInfo.topicId), {
    kind: "inbox",
    userId: String(userId),
  });
  logBackend("inbox_topic_set", {
    userId: String(userId),
    topicId: topicInfo.topicId,
    topicName: topicInfo.topicName || null,
  });
  saveRelayState();
}

function deleteInboxTopicInfo(userId, reason) {
  const topicInfo = relayInboxTopics.get(String(userId));
  if (!topicInfo) return;

  relayInboxTopics.delete(String(userId));
  if (topicInfo.topicId) relayTopicThreads.delete(String(topicInfo.topicId));
  logBackend("inbox_topic_deleted", {
    reason,
    userId: String(userId),
    topicId: topicInfo.topicId ?? null,
  });
  saveRelayState();
}

function setRelayMessageIndex(messageId, info) {
  relayMessageIndex.set(String(messageId), info);
  logBackend("relay_message_index_set", {
    messageId: String(messageId),
    userId: info.userId ?? null,
    threadKey: info.threadKey,
    threadType: info.threadType ?? null,
    threadId: info.threadId ?? null,
    senderId: info.senderId ?? null,
    senderName: info.senderName || null,
  });
  saveRelayState();
}

function refreshRelayTopicMetadata(threadKey, message, userId) {
  const topicInfo = getRelayTopicInfo(threadKey);
  if (!topicInfo) return;

  const nextInfo = {
    ...topicInfo,
    userId: topicInfo.userId ?? userId,
    threadType: topicInfo.threadType ?? message.type,
    threadId: topicInfo.threadId ?? message.threadId,
  };

  if (
    nextInfo.userId !== topicInfo.userId ||
    nextInfo.threadType !== topicInfo.threadType ||
    nextInfo.threadId !== topicInfo.threadId
  ) {
    logBackend("relay_topic_metadata_refresh", {
      threadKey,
      before: {
        userId: topicInfo.userId ?? null,
        threadType: topicInfo.threadType ?? null,
        threadId: topicInfo.threadId ?? null,
      },
      after: {
        userId: nextInfo.userId ?? null,
        threadType: nextInfo.threadType ?? null,
        threadId: nextInfo.threadId ?? null,
      },
    });
    setRelayTopicInfo(threadKey, nextInfo);
  }
}

function deleteRelayMessageIndex(messageId) {
  relayMessageIndex.delete(String(messageId));
  logBackend("relay_message_index_deleted", { messageId: String(messageId) });
  saveRelayState();
}

async function ensureInboxTopic(session, userId, message = null) {
  const inboxKey = message ? inboxKeyForZaloMessage(userId, message) : `inbox:${String(userId)}`;
  const fallbackTopicName = message ? inboxTopicNameForZaloMessage(userId, message) : `Inbox ${userId}`;
  let topicInfo = getInboxTopicInfo(inboxKey);
  if (topicInfo) return topicInfo;

  if (!FORUM_CHAT_ID) {
    throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  }

  const createdTopic = await tg("createForumTopic", {
    chat_id: FORUM_CHAT_ID,
    name: fallbackTopicName,
  });

  topicInfo = {
    topicId: createdTopic.message_thread_id,
    topicName: createdTopic.name || fallbackTopicName,
  };
  setInboxTopicInfo(inboxKey, topicInfo);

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
  const sender = message.isSelf ? "Tôi" : message.data.dName || message.data.uidFrom || "Zalo";
  const body = describeZaloContent(message.data.content);
  let text = "";
  if (isGroup) {
    // In đậm tên người gửi, sau đó là nội dung
    text = `*${sender}*: ${body}`;
  } else {
    text = `${sender}: ${body}`;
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
    throw new TelegramApiError(method, data);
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

async function sendForumContextMessage(topicInfo, text, extra = {}) {
  if (topicInfo?.topicId) {
    return sendForumMessage(topicInfo.topicId, text, extra);
  }

  if (!FORUM_CHAT_ID) {
    throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  }

  return sendMessage(FORUM_CHAT_ID, text, extra);
}

async function sendDocument(chatId, buffer, fileName, extra = {}) {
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

function scheduleRelayStateBackup() {
  if (!FORUM_CHAT_ID) return;
  if (relayStateBackupTimer) clearTimeout(relayStateBackupTimer);
  logBackend("relay_state_backup_scheduled");
  relayStateBackupTimer = setTimeout(() => {
    relayStateBackupTimer = null;
    backupRelayStateToTelegram().catch((error) => {
      logBackendError("relay_state_backup_failed", error);
    });
  }, 1000);
}

async function backupRelayStateToTelegram() {
  if (!FORUM_CHAT_ID) return null;

  if (relayStateBackupInProgress) {
    relayStateBackupQueued = true;
    return null;
  }

  relayStateBackupInProgress = true;
  try {
    const payload = Buffer.from(JSON.stringify(serializeRelayState(), null, 2), "utf8");
    const extra = {
      caption: RELAY_STATE_BACKUP_CAPTION,
      disable_notification: true,
    };
    if (TELEGRAM_STATE_BACKUP_TOPIC_ID) {
      extra.message_thread_id = TELEGRAM_STATE_BACKUP_TOPIC_ID;
    }

    const sent = await sendDocument(FORUM_CHAT_ID, payload, RELAY_STATE_BACKUP_FILE_NAME, extra);
    logBackend("relay_state_backup_sent", {
      messageId: sent?.message_id || null,
      backupTopicId: TELEGRAM_STATE_BACKUP_TOPIC_ID || null,
      bytes: payload.byteLength,
      ...relayStateCounts(),
    });
    if (sent?.message_id) {
      try {
        await tg("pinChatMessage", {
          chat_id: FORUM_CHAT_ID,
          message_id: sent.message_id,
          disable_notification: true,
        });
        logBackend("relay_state_backup_pinned", { messageId: sent.message_id });
      } catch (error) {
        logBackendError("relay_state_backup_pin_failed", error, { messageId: sent.message_id });
      }
    }
    return sent;
  } finally {
    relayStateBackupInProgress = false;
    if (relayStateBackupQueued) {
      relayStateBackupQueued = false;
      scheduleRelayStateBackup();
    }
  }
}

async function downloadTelegramFileById(fileId) {
  const fileInfo = await tg("getFile", { file_id: fileId });
  if (!fileInfo?.file_path) return null;

  const url = `https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${fileInfo.file_path}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to download Telegram file: HTTP ${res.status}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function restoreRelayStateFromTelegramBackup() {
  if (!FORUM_CHAT_ID) return false;

  const chat = await tg("getChat", { chat_id: FORUM_CHAT_ID });
  const pinned = chat?.pinned_message;
  const document = pinned?.document;
  const isRelayBackup =
    document?.file_id &&
    (document.file_name === RELAY_STATE_BACKUP_FILE_NAME ||
      pinned?.caption === RELAY_STATE_BACKUP_CAPTION);

  if (!isRelayBackup) return false;

  const buffer = await downloadTelegramFileById(document.file_id);
  if (!buffer) return false;

  const parsed = JSON.parse(buffer.toString("utf8"));
  if (!applyRelayState(parsed)) return false;

  fs.writeFileSync(RELAY_STATE_PATH, JSON.stringify(serializeRelayState(), null, 2), "utf8");
  logBackend("relay_state_restored_from_telegram", {
    messageId: pinned.message_id,
    fileName: document.file_name || null,
    bytes: buffer.byteLength,
    ...relayStateCounts(),
  });
  return true;
}

async function initializeRelayState() {
  if (loadRelayStateFromDisk()) {
    scheduleRelayStateBackup();
  } else {
    try {
      const restored = await restoreRelayStateFromTelegramBackup();
      if (!restored) {
        logBackend("relay_state_restore_not_found", { forumChatId: FORUM_CHAT_ID });
      } else {
        scheduleRelayStateBackup();
      }
    } catch (error) {
      logBackendError("relay_state_restore_failed", error);
    }
  }

  // Sau khi load state xong, tự động khôi phục session Zalo từ credentials đã lưu
  // để relay bridge hoạt động ngay mà không cần user gõ /login lại
  await autoRestoreSessions();
}

async function autoRestoreSessions() {
  if (!fs.existsSync(CREDENTIALS_DIR)) {
    logBackend("auto_restore_sessions_skipped", { reason: "no_credentials_dir" });
    return;
  }

  const files = fs.readdirSync(CREDENTIALS_DIR).filter((f) => f.endsWith(".json"));
  logBackend("auto_restore_sessions_start", { count: files.length, files });
  let relayBindingsRecovered = false;

  for (const file of files) {
    const userId = Number(file.replace(".json", ""));
    if (!userId || Number.isNaN(userId)) continue;

    const credentials = loadCredentials(userId);
    if (!credentials) {
      logBackend("auto_restore_session_skip", { userId, reason: "invalid_credentials" });
      continue;
    }

    try {
      logBackend("auto_restore_session_attempt", { userId });
      const zalo = makeZalo();
      const api = await zalo.login(credentials);
      const session = {
        api,
        createdAt: new Date().toISOString(),
        credentials,
        telegramChatId: FORUM_CHAT_ID, // gửi thông báo vào forum chat chung
        relayListenerStarted: false,
      };
      sessions.set(userId, session);
      recoverRelayBindingsForUser(userId);
      relayBindingsRecovered = true;
      // Không truyền chatId để không gửi thông báo "Đã bật bridge" khi auto-restore
      await ensureRelayBridge(session, userId, null);
      logBackend("auto_restore_session_success", { userId });

      // Thông báo vào forum chat nếu có
      if (FORUM_CHAT_ID) {
        try {
          await sendMessage(FORUM_CHAT_ID, `✅ Đã tự động khôi phục phiên Zalo cho user ${userId}. Relay bridge đang chạy.`);
        } catch (_) {}
      }
    } catch (err) {
      logBackendError("auto_restore_session_failed", err, { userId });
      // Credentials hết hạn → xóa đi
      deleteCredentials(userId);
      if (FORUM_CHAT_ID) {
        try {
          await sendMessage(FORUM_CHAT_ID, `⚠️ Không thể khôi phục phiên Zalo cho user ${userId}. Credentials hết hạn. Dùng /login để đăng nhập lại.`);
        } catch (_) {}
      }
    }
  }

  if (relayBindingsRecovered) {
    saveRelayState();
  }

  logBackend("auto_restore_sessions_done", { restored: sessions.size });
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

async function pingRenderKeepAlive() {
  if (!RENDER_KEEPALIVE_URL) return;
  try {
    const response = await fetch(RENDER_KEEPALIVE_URL, { method: "GET" });
    logBackend("render_keepalive_ping", {
      url: RENDER_KEEPALIVE_URL,
      status: response.status,
      ok: response.ok,
    });
  } catch (error) {
    logBackendError("render_keepalive_ping_failed", error, { url: RENDER_KEEPALIVE_URL });
  }
}

if (RENDER_KEEPALIVE_URL) {
  setTimeout(() => {
    pingRenderKeepAlive().catch((error) => {
      logBackendError("render_keepalive_ping_failed", error, { url: RENDER_KEEPALIVE_URL });
    });
  }, 10_000);

  setInterval(() => {
    pingRenderKeepAlive().catch((error) => {
      logBackendError("render_keepalive_ping_failed", error, { url: RENDER_KEEPALIVE_URL });
    });
  }, RENDER_KEEPALIVE_INTERVAL_MS);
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
    throw new TelegramApiError("sendPhotoToForum", data);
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
    throw new TelegramApiError("sendVideoToForum", data);
  }
  return data.result;
}

async function sendZaloRelayToTelegramTopic(message, destinationTopicInfo, caption) {
  let sentMessage = null;
  const attachments = message.data?.attachments;

  if (attachments && Array.isArray(attachments) && attachments.length > 0) {
    for (const att of attachments) {
      if (att.type === "image" && att.data?.base64) {
        sentMessage = await sendPhotoToForum(destinationTopicInfo.topicId, att.data.base64, caption);
      } else if (att.type === "video" && att.data?.base64) {
        sentMessage = await sendVideoToForum(destinationTopicInfo.topicId, att.data.base64, caption);
      } else {
        sentMessage = await sendForumMessage(destinationTopicInfo.topicId, `[File] ${caption}`);
      }
    }
    return sentMessage;
  }

  return sendForumMessage(destinationTopicInfo.topicId, caption);
}

// Tạo hoặc lấy topic Telegram cho nhóm Zalo (auto-bind theo tên nhóm)
async function ensureGroupTopic(userId, message) {
  const threadKey = threadKeyForZaloMessage(userId, message);

  // Đã có topic cho nhóm này → dùng lại
  const existing = getRelayTopicInfo(threadKey);
  if (existing) return { topicInfo: existing, isNew: false };

  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");

  // Tên nhóm Zalo: ưu tiên groupName, fallback về dName
  const groupName = message.data?.groupName || message.data?.dName || message.threadId || "Nhóm Zalo";
  const topicName = `Nhóm: ${groupName}`.slice(0, 128);

  const createdTopic = await tg("createForumTopic", {
    chat_id: FORUM_CHAT_ID,
    name: topicName,
    icon_color: 0x6FB9F0, // xanh dương để phân biệt với inbox cá nhân
  });

  const topicInfo = {
    topicId: createdTopic.message_thread_id,
    topicName,
    userId,
    threadType: message.type,
    threadId: message.threadId,
  };

  setRelayTopicInfo(threadKey, topicInfo);
  logBackend("group_topic_auto_created", {
    threadKey,
    topicId: topicInfo.topicId,
    topicName,
    groupId: message.threadId,
    userId: String(userId),
  });

  return { topicInfo, isNew: true };
}

async function ensureDirectTopic(userId, message) {
  const threadKey = threadKeyForZaloMessage(userId, message);
  const existing = getRelayTopicInfo(threadKey);
  if (existing) return { topicInfo: existing, isNew: false };

  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");

  const senderName = message.data?.dName || message.data?.uidFrom || message.threadId || "Zalo";
  const topicName = `Zalo: ${senderName}`.slice(0, 128);

  const createdTopic = await tg("createForumTopic", {
    chat_id: FORUM_CHAT_ID,
    name: topicName,
  });

  const topicInfo = {
    topicId: createdTopic.message_thread_id,
    topicName,
    userId,
    threadType: message.type,
    threadId: message.threadId,
  };

  setRelayTopicInfo(threadKey, topicInfo);
  logBackend("direct_topic_auto_created", {
    threadKey,
    topicId: topicInfo.topicId,
    topicName,
    senderId: message.data?.uidFrom || null,
    senderName: message.data?.dName || null,
    userId: String(userId),
  });

  return { topicInfo, isNew: true };
}

async function recreateBoundTopic(userId, threadKey, previousTopicInfo, message) {
  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");

  const fallbackTopicName =
    previousTopicInfo?.topicName ||
    (message.type === ThreadType.Group
      ? `Nhóm: ${message.data?.groupName || message.data?.dName || message.threadId || "Nhóm Zalo"}`
      : `Zalo: ${message.data?.dName || message.data?.uidFrom || message.threadId}`);
  const topicName = fallbackTopicName.slice(0, 128);

  const createPayload = {
    chat_id: FORUM_CHAT_ID,
    name: topicName,
  };
  if (message.type === ThreadType.Group) {
    createPayload.icon_color = 0x6FB9F0;
  }

  const createdTopic = await tg("createForumTopic", createPayload);
  const nextTopicInfo = {
    ...previousTopicInfo,
    topicId: createdTopic.message_thread_id,
    topicName: createdTopic.name || topicName,
    userId: previousTopicInfo?.userId ?? userId,
    threadType: previousTopicInfo?.threadType ?? message.type,
    threadId: previousTopicInfo?.threadId ?? message.threadId,
  };
  setRelayTopicInfo(threadKey, nextTopicInfo);

  logBackend("relay_topic_recreated_after_delete", {
    userId: String(userId),
    threadKey,
    oldTopicId: previousTopicInfo?.topicId ?? null,
    newTopicId: nextTopicInfo.topicId,
    topicName: nextTopicInfo.topicName || null,
    threadType: nextTopicInfo.threadType ?? null,
    threadId: nextTopicInfo.threadId ?? null,
  });
  return nextTopicInfo;
}

async function recoverMappedForumTopics() {
  if (!FORUM_CHAT_ID) {
    throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  }

  let recoveredInbox = 0;
  let recoveredThreads = 0;
  const failed = [];

  for (const [inboxKey, info] of relayInboxTopics.entries()) {
    try {
      const topicName = (info?.topicName || `Inbox: ${inboxKey}`).slice(0, 128);
      const createdTopic = await tg("createForumTopic", {
        chat_id: FORUM_CHAT_ID,
        name: topicName,
      });
      const nextTopicInfo = {
        ...info,
        topicId: createdTopic.message_thread_id,
        topicName: createdTopic.name || topicName,
      };
      relayInboxTopics.set(inboxKey, nextTopicInfo);
      if (info?.topicId) relayTopicThreads.delete(String(info.topicId));
      relayTopicThreads.set(String(nextTopicInfo.topicId), {
        kind: "inbox",
        userId: String(inboxKey),
      });
      recoveredInbox += 1;
    } catch (error) {
      failed.push({ kind: "inbox", key: inboxKey, error: String(error?.message || error) });
    }
  }

  for (const [threadKey, info] of relayThreadTopics.entries()) {
    try {
      const fallbackName = info?.threadType === ThreadType.Group ? "Nhóm Zalo" : "Zalo";
      const topicName = (info?.topicName || fallbackName).slice(0, 128);
      const payload = {
        chat_id: FORUM_CHAT_ID,
        name: topicName,
      };
      if (Number(info?.threadType) === Number(ThreadType.Group)) {
        payload.icon_color = 0x6FB9F0;
      }
      const createdTopic = await tg("createForumTopic", payload);
      const nextTopicInfo = {
        ...info,
        topicId: createdTopic.message_thread_id,
        topicName: createdTopic.name || topicName,
      };
      relayThreadTopics.set(threadKey, nextTopicInfo);
      if (info?.topicId) relayTopicThreads.delete(String(info.topicId));
      relayTopicThreads.set(String(nextTopicInfo.topicId), {
        kind: "thread",
        userId: String(info?.userId || ""),
        threadKey,
      });
      recoveredThreads += 1;
    } catch (error) {
      failed.push({ kind: "thread", key: threadKey, error: String(error?.message || error) });
    }
  }

  saveRelayState();
  try {
    await backupRelayStateToTelegram();
  } catch (error) {
    logBackendError("recover_mapped_topics_backup_failed", error);
  }

  logBackend("recover_mapped_topics_done", {
    recoveredInbox,
    recoveredThreads,
    failedCount: failed.length,
    failed,
    ...relayStateCounts(),
  });

  return { recoveredInbox, recoveredThreads, failed };
}

async function ensureRelayBridge(session, userId, chatId) {
  if (!session || session.relayListenerStarted || !session.api?.listener) return;

  // Set flag immediately to prevent race condition
  session.relayListenerStarted = true;

  session.api.listener.on("message", async (message) => {
    try {
      if (!FORUM_CHAT_ID) {
        console.warn("TELEGRAM_FORUM_CHAT_ID is not configured; skipping Zalo relay.");
        return;
      }

      const threadKey = threadKeyForZaloMessage(userId, message);
      const isGroup = message.type === ThreadType.Group;

      let destinationTopicInfo;
      let pendingBind = false;

      if (isGroup) {
        const boundTopicInfo = getRelayTopicInfo(threadKey);
        if (boundTopicInfo) refreshRelayTopicMetadata(threadKey, message, userId);
        const { topicInfo, isNew } = boundTopicInfo
          ? { topicInfo: boundTopicInfo, isNew: false }
          : await ensureGroupTopic(userId, message);
        destinationTopicInfo = topicInfo;
        if (isNew) {
          await sendForumMessage(topicInfo.topicId,
            `🟢 Topic tự động tạo cho nhóm Zalo: *${topicInfo.topicName}*\nTin nhắn từ nhóm sẽ vào đây. Bạn có thể nhắn vào topic này để gửi sang nhóm Zalo.`,
            { parse_mode: "Markdown" }
          );
        }
      } else {
        const boundTopicInfo = getRelayTopicInfo(threadKey);
        if (boundTopicInfo) refreshRelayTopicMetadata(threadKey, message, userId);
        const { topicInfo, isNew } = boundTopicInfo
          ? { topicInfo: boundTopicInfo, isNew: false }
          : await ensureDirectTopic(userId, message);
        destinationTopicInfo = topicInfo;
        if (isNew) {
          await sendForumMessage(topicInfo.topicId,
            `🟢 Topic tự động tạo cho inbox cá nhân: *${topicInfo.topicName}*\nTin nhắn từ cuộc trò chuyện này sẽ vào đây.`,
            { parse_mode: "Markdown" }
          );
        }
      }
      logBackend("zalo_message_relay_start", {
        userId: String(userId),
        threadKey,
        threadType: message.type ?? null,
        threadId: message.threadId ?? null,
        senderId: message.data?.uidFrom || null,
        senderName: message.data?.dName || null,
        isSelf: !!message.isSelf,
        destinationTopicId: destinationTopicInfo.topicId,
        hasAttachments: Array.isArray(message.data?.attachments) && message.data.attachments.length > 0,
      });
      let sentMessage = null;
      try {
        sentMessage = await sendZaloRelayToTelegramTopic(
          message,
          destinationTopicInfo,
          formatZaloRelayMessage(message, { pendingBind })
        );
      } catch (sendError) {
        if (!isTelegramMessageThreadNotFound(sendError)) throw sendError;

        logBackendError("zalo_relay_stale_topic_detected", sendError, {
          userId: String(userId),
          threadKey,
          staleTopicId: destinationTopicInfo.topicId,
        });

        const boundTopicInfo = getRelayTopicInfo(threadKey);
        if (boundTopicInfo) {
          destinationTopicInfo = await recreateBoundTopic(userId, threadKey, boundTopicInfo, message);
          sentMessage = await sendZaloRelayToTelegramTopic(
            message,
            destinationTopicInfo,
            formatZaloRelayMessage(message, { pendingBind: false })
          );
          logBackend("zalo_relay_recreated_topic_success", {
            userId: String(userId),
            threadKey,
            destinationTopicId: destinationTopicInfo.topicId,
            sentTelegramMessageId: sentMessage?.message_id || null,
          });
        } else if (isGroup) {
          deleteRelayTopicInfo(threadKey, "telegram_message_thread_not_found");
          const { topicInfo: newGroupTopicInfo } = await ensureGroupTopic(userId, message);
          destinationTopicInfo = newGroupTopicInfo;
          sentMessage = await sendZaloRelayToTelegramTopic(
            message,
            destinationTopicInfo,
            formatZaloRelayMessage(message, { pendingBind: false })
          );
          logBackend("zalo_relay_group_topic_recreated", {
            userId: String(userId),
            threadKey,
            destinationTopicId: destinationTopicInfo.topicId,
            sentTelegramMessageId: sentMessage?.message_id || null,
          });
        } else {
          deleteRelayTopicInfo(threadKey, "telegram_message_thread_not_found");
          const { topicInfo: directTopicInfo } = await ensureDirectTopic(userId, message);
          destinationTopicInfo = directTopicInfo;
          sentMessage = await sendZaloRelayToTelegramTopic(
            message,
            destinationTopicInfo,
            formatZaloRelayMessage(message, { pendingBind: false })
          );
          logBackend("zalo_relay_direct_topic_recreated", {
            userId: String(userId),
            threadKey,
            destinationTopicId: destinationTopicInfo.topicId,
            sentTelegramMessageId: sentMessage?.message_id || null,
          });
        }
      }

      if (pendingBind && sentMessage?.message_id) {
        setRelayMessageIndex(sentMessage.message_id, {
          userId,
          threadKey,
          threadType: message.type,
          threadId: message.threadId,
          senderId: message.data?.uidFrom || null,
          senderName: message.data?.dName || null,
        });
      }
      logBackend("zalo_message_relay_done", {
        userId: String(userId),
        threadKey,
        sentTelegramMessageId: sentMessage?.message_id || null,
        destinationTopicId: destinationTopicInfo.topicId,
        indexedForBind: pendingBind && !!sentMessage?.message_id,
      });
    } catch (error) {
      logBackendError("zalo_message_relay_failed", error, { userId: String(userId) });
    }
  });

  session.api.listener.on("error", (error) => {
    logBackendError("zalo_listener_error", error, { userId: String(userId) });
  });

  session.api.listener.start({ retryOnClose: true });

  if (chatId) {
    if (FORUM_CHAT_ID) {
  await sendMessage(chatId, "Đã bật bridge Zalo -> Telegram. Bot sẽ tự động bind topic cho từng cuộc trò chuyện cá nhân và từng nhóm.");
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
    const zalo = makeZalo();
    const api = await zalo.login(credentials);
    const session = {
      api,
      createdAt: new Date().toISOString(),
      credentials,
      telegramChatId: chatId,
      relayListenerStarted: false,
    };

    sessions.set(userId, session);
    const recovered = recoverRelayBindingsForUser(userId);
    saveRelayState();
    await ensureRelayBridge(session, userId, chatId);
    await sendMessage(
      chatId,
      `Đã khôi phục phiên Zalo từ credentials đã lưu.\nBindings đã khôi phục: inbox ${recovered.recoveredInbox}, thread ${recovered.recoveredThreads}.`
    );
    return session;
  } catch {
    deleteCredentials(userId);
    if (chatId) {
      await sendMessage(chatId, "⚠️ Phiên Zalo đã hết hạn hoặc mất kết nối. Dùng /login để đăng nhập lại.");
    }
    return null;
  }
}

// Lock chống duplicate login cross-process: lưu timestamp bắt đầu login
// Nếu 2 process cùng chạy, process sau sẽ thấy QR đã được gửi gần đây và bỏ qua
const loginStartedAt = new Map();
const LOGIN_DEDUP_WINDOW_MS = 60_000; // 60 giây

async function handleLogin(userId, chatId) {
  if (loginInProgress.has(userId)) {
    await sendMessage(chatId, "Bạn đang có phiên /login chạy dở. Vui lòng đợi hoàn tất.");
    return;
  }

  // Chống duplicate cross-process: nếu login vừa được bắt đầu < 60s trước thì bỏ qua
  const lastStart = loginStartedAt.get(userId);
  if (lastStart && Date.now() - lastStart < LOGIN_DEDUP_WINDOW_MS) {
    await sendMessage(chatId, "Bạn đang có phiên /login chạy dở. Vui lòng đợi hoàn tất.");
    return;
  }
  loginStartedAt.set(userId, Date.now());

  loginInProgress.add(userId);

  try {
    const existingSession = await ensureSession(userId, chatId);
    if (existingSession) {
      await sendMessage(chatId, "Bạn đã đăng nhập sẵn. Dùng /status để kiểm tra.");
      return;
    }

    await sendMessage(chatId, "Bắt đầu tạo QR đăng nhập Zalo...");

    const zalo = makeZalo();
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
    const recovered = recoverRelayBindingsForUser(userId);
    saveRelayState();
    await ensureRelayBridge(session, userId, chatId);

    if (latestCredentials) {
      saveCredentials(userId, latestCredentials);
    }

    await sendMessage(
      chatId,
      `Đăng nhập Zalo thành công (zca-js).\nCredentials đã được lưu để tái sử dụng.\nBindings đã khôi phục: inbox ${recovered.recoveredInbox}, thread ${recovered.recoveredThreads}.`
    );
  } catch (error) {
    console.error("Login failed:", error);
    await sendMessage(chatId, "Đăng nhập thất bại. Vui lòng chạy /login để thử lại.");
  } finally {
    loginInProgress.delete(userId);
    loginStartedAt.delete(userId);
  }
}

async function handleStatus(userId, chatId) {
  const session = (await ensureSession(userId, chatId)) || sessions.get(userId);
  if (!session) {
    await sendMessage(chatId, "Bạn chưa đăng nhập. Dùng /login để đăng nhập bằng QR.");
    return;
  }

  const normalizedUserId = String(userId);
  const userTopicCount = Array.from(relayThreadTopics.values()).filter(
    (info) => String(info?.userId || "") === normalizedUserId
  ).length;
  const userInboxCount = Array.from(relayInboxTopics.keys()).filter(
    (inboxKey) =>
      inboxKey === normalizedUserId ||
      inboxKey === `inbox:${normalizedUserId}` ||
      inboxKey.startsWith(`${normalizedUserId}:`)
  ).length;
  await sendMessage(
    chatId,
    `Đang đăng nhập Zalo.\nThời điểm tạo phiên: ${session.createdAt}\nInbox topic đã map: ${userInboxCount}\nForum topics đã map: ${userTopicCount}`
  );
}

async function handleLogout(userId, chatId) {
  const normalizedUserId = String(userId);
  const session = sessions.get(userId);
  if (session?.api?.listener?.stop) {
    try {
      session.api.listener.stop();
    } catch {
      // Ignore stop errors during cleanup.
    }
  }

  const topicIdsToDelete = new Set();
  let removedInbox = 0;
  let removedThreads = 0;
  let removedMessageIndexes = 0;

  for (const [inboxKey, info] of relayInboxTopics.entries()) {
    const belongsToUser =
      inboxKey === normalizedUserId ||
      inboxKey === `inbox:${normalizedUserId}` ||
      inboxKey.startsWith(`${normalizedUserId}:`);
    if (!belongsToUser) continue;
    if (info?.topicId) topicIdsToDelete.add(String(info.topicId));
    relayInboxTopics.delete(inboxKey);
    removedInbox += 1;
  }

  for (const [threadKey, info] of relayThreadTopics.entries()) {
    if (String(info?.userId || "") !== normalizedUserId) continue;
    if (info?.topicId) topicIdsToDelete.add(String(info.topicId));
    relayThreadTopics.delete(threadKey);
    removedThreads += 1;
  }

  for (const [messageId, info] of relayMessageIndex.entries()) {
    if (String(info?.userId || "") !== normalizedUserId) continue;
    relayMessageIndex.delete(messageId);
    removedMessageIndexes += 1;
  }

  for (const topicId of topicIdsToDelete) {
    relayTopicThreads.delete(String(topicId));
    if (FORUM_CHAT_ID) {
      try {
        await tg("deleteForumTopic", {
          chat_id: FORUM_CHAT_ID,
          message_thread_id: Number(topicId),
        });
      } catch (error) {
        logBackendError("logout_delete_forum_topic_failed", error, {
          userId: normalizedUserId,
          topicId,
        });
      }
    }
  }

  sessions.delete(userId);

  logBackend("logout_cleanup_done", {
    userId: normalizedUserId,
    removedInbox,
    removedThreads,
    removedMessageIndexes,
    deletedTopics: topicIdsToDelete.size,
  });
  saveRelayState();
  deleteCredentials(userId);
  await sendMessage(
    chatId,
    "Đã logout và xóa credentials đã lưu.\n" +
    `Đã xóa ${topicIdsToDelete.size} topic Telegram đã bind của tài khoản này.`
  );
}

function parseBindCommand(text) {
  const trimmed = (text || "").trim();
  if (!trimmed.toLowerCase().startsWith("/bind")) return null;

  const rest = trimmed.slice(5).trim();
  return rest || null;
}

function handleDebugState(chatId) {
  const threadsCount = relayThreadTopics.size;
  const topicsCount = relayTopicThreads.size;
  const topicKeys = Array.from(relayTopicThreads.keys()).join(", ");
  
  tg("sendMessage", {
    chat_id: chatId,
    text: `Debug State:\n- Threads: ${threadsCount}\n- Topics: ${topicsCount}\n- Topic IDs: ${topicKeys}`
  }).catch(console.error);
}

function topicInfoForReply(message) {
  const replyMessageId = message?.reply_to_message?.message_id;
  if (!replyMessageId) {
    logBackend("bind_reply_lookup_skipped", {
      messageId: message?.message_id || null,
      reason: "no_reply_to_message",
    });
    return null;
  }

  const replyInfo = relayMessageIndex.get(String(replyMessageId)) || null;
  logBackend("bind_reply_lookup", {
    messageId: message?.message_id || null,
    replyMessageId: String(replyMessageId),
    found: !!replyInfo,
    replyInfo: replyInfo
      ? {
          userId: replyInfo.userId ?? null,
          threadKey: replyInfo.threadKey,
          threadType: replyInfo.threadType ?? null,
          threadId: replyInfo.threadId ?? null,
          senderId: replyInfo.senderId ?? null,
          senderName: replyInfo.senderName || null,
        }
      : null,
    indexedMessageIds: Array.from(relayMessageIndex.keys()).slice(-20),
  });
  return replyInfo;
}

async function safeSendForumContextMessage(topicInfo, text, extra = {}) {
  try {
    await sendForumContextMessage(topicInfo, text, extra);
  } catch (err) {
    if (isTelegramMessageThreadNotFound(err)) {
      logBackend("forum_context_message_thread_not_found", {
        topicId: topicInfo?.topicId ?? null,
        text: text.slice(0, 80),
      });
    } else {
      throw err;
    }
  }
}

async function handleForumBindCommand(message, topicMapping, topicInfo) {
  const customTopicName = parseBindCommand(message?.text || "");
  logBackend("bind_command_received", {
    chatId: message?.chat?.id || null,
    topicId: message?.message_thread_id || null,
    messageId: message?.message_id || null,
    replyMessageId: message?.reply_to_message?.message_id || null,
    topicMapping,
    topicInfo,
    customTopicName,
    ...relayStateCounts(),
  });
  const replyInfo = topicInfoForReply(message);

  if (!replyInfo) {
    logBackend("bind_command_failed", {
      reason: "missing_reply_index",
      messageId: message?.message_id || null,
      replyMessageId: message?.reply_to_message?.message_id || null,
    });
    await safeSendForumContextMessage(topicInfo, "Hãy reply /bind vào đúng tin nhắn Zalo đã được chuyển vào Inbox topic.");
    return;
  }

  const existing = getRelayTopicInfo(replyInfo.threadKey);
  if (existing) {
    logBackend("bind_command_existing_topic", {
      threadKey: replyInfo.threadKey,
      existingTopicId: existing.topicId,
      existingThreadType: existing.threadType ?? null,
      existingThreadId: existing.threadId ?? null,
    });
    await sendForumMessage(existing.topicId, "Người gửi này đã được bind vào topic riêng rồi.");
    return;
  }

  // Không cần session để tạo binding — chỉ cần metadata từ replyInfo.
  // Session sẽ được dùng khi thực sự gửi tin nhắn sang Zalo.
  const sourceName = customTopicName || `Zalo: ${replyInfo.senderName || replyInfo.senderId || replyInfo.threadId}`;

  const createdTopic = await tg("createForumTopic", {
    chat_id: FORUM_CHAT_ID,
    name: sourceName,
  });
  logBackend("bind_topic_created", {
    sourceName,
    topicId: createdTopic.message_thread_id,
    threadKey: replyInfo.threadKey,
    userId: replyInfo.userId ?? null,
    threadType: replyInfo.threadType ?? null,
    threadId: replyInfo.threadId ?? null,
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
  try {
    await backupRelayStateToTelegram();
  } catch (error) {
    logBackendError("bind_immediate_backup_failed", error, { threadKey: replyInfo.threadKey });
  }

  await sendForumMessage(newTopicInfo.topicId, `Đã bind topic riêng cho người gửi này. Từ giờ tin nhắn tiếp theo sẽ đi thẳng vào topic này.`);
  await safeSendForumContextMessage(topicInfo, `Đã bind thành công sang topic ${newTopicInfo.topicId}. Topic Inbox này sẽ được xoá để tránh rối.`);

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

  logBackend("telegram_forum_message_received", {
    chatId,
    topicId,
    messageId: message?.message_id || null,
    replyMessageId: message?.reply_to_message?.message_id || null,
    textPrefix: text.slice(0, 32),
    hasText: !!text,
    hasMedia: !!(message.photo || message.video || message.document),
  });

  let topicMapping = getTopicMapping(topicId);
  if (!topicMapping) {
    try {
      const restored = await restoreRelayStateFromTelegramBackup();
      if (restored) topicMapping = getTopicMapping(topicId);
    } catch (error) {
      console.error("Failed to refresh relay state for unknown topic:", error);
    }
  }

  if (!topicMapping) {
    logBackend("telegram_forum_message_unmapped_topic", {
      topicId,
      messageId: message?.message_id || null,
      ...relayStateCounts(),
    });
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
    logBackend("telegram_to_zalo_missing_topic_info", {
      topicId,
      topicMapping,
      ...relayStateCounts(),
    });
    await sendForumMessage(topicId, "Topic này thiếu metadata liên kết Zalo. Hãy bind lại từ Inbox topic.");
    return;
  }

  const session = getSessionByUserId(topicInfo?.userId);
  if (!session) {
    logBackend("telegram_to_zalo_missing_session", {
      topicId,
      threadKey: topicMapping.threadKey,
      userId: topicInfo?.userId ?? null,
      threadType: topicInfo?.threadType ?? null,
      threadId: topicInfo?.threadId ?? null,
      hint: "User cần /login lại để khôi phục session Zalo",
    });
    await sendForumMessage(topicId, "⚠️ Chưa có phiên Zalo nào đang hoạt động. Dùng /login để đăng nhập lại.");
    return;
  }

  // Đảm bảo threadType là number (có thể bị serialize thành string khi restore từ JSON)
  const zaloThreadId = String(topicInfo.threadId);
  const zaloThreadType = Number(topicInfo.threadType ?? 0);

  logBackend("telegram_to_zalo_ready", {
    topicId,
    messageId: message?.message_id || null,
    threadKey: topicMapping.threadKey,
    userId: topicInfo?.userId ?? null,
    threadType: topicInfo?.threadType ?? null,
    threadId: topicInfo?.threadId ?? null,
    hasMedia: !!(message.photo || message.video || message.document),
    textLength: text.length,
  });

  // Hàm lấy URL public của file trên Telegram CDN (dùng cho video)
  async function getTelegramFileUrl(fileObj) {
    let fileId = null;
    let fileSize = 0;
    if (Array.isArray(fileObj)) {
      const largest = fileObj[fileObj.length - 1];
      fileId = largest.file_id;
      fileSize = largest.file_size || 0;
    } else if (fileObj?.file_id) {
      fileId = fileObj.file_id;
      fileSize = fileObj.file_size || 0;
    }
    if (!fileId) return null;

    // Telegram getFile chỉ hoạt động với file ≤ 20MB
    if (fileSize > 20 * 1024 * 1024) {
      logBackend("telegram_file_too_large_for_getfile", { fileId, fileSize });
      return { tooLarge: true, fileSize };
    }

    const fileInfo = await tg("getFile", { file_id: fileId });
    if (!fileInfo?.file_path) return null;
    return `https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${fileInfo.file_path}`;
  }

  // Hàm tải file từ Telegram về disk tạm (dùng cho ảnh, document)
  async function downloadTelegramFile(fileObj, originalNameFallback) {
    const result = await getTelegramFileUrl(fileObj);
    if (!result) return null;
    if (result?.tooLarge) return { tooLarge: true, fileSize: result.fileSize };

    const url = result;
    const res = await fetch(url);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());

    const tempDir = path.join(REPO_ROOT, "temp_downloads");
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

    const originalName = url.split("/").pop() || originalNameFallback || "file.bin";
    const tmpPath = path.join(tempDir, `tg_${Date.now()}_${originalName}`);
    fs.writeFileSync(tmpPath, buf);
    return tmpPath;
  }

  // Nếu message có media (photo/video/document), xử lý từng loại riêng
  if (message.photo || message.video || message.document) {
    let tmpPath = null;
    try {
      // --- VIDEO: dùng api.sendVideo với URL trực tiếp từ Telegram CDN ---
      if (message.video) {
        const videoResult = await getTelegramFileUrl(message.video);
        if (!videoResult) {
          await sendForumMessage(topicId, "Không thể lấy URL video từ Telegram.");
          return;
        }
        if (videoResult?.tooLarge) {
          const sizeMB = (videoResult.fileSize / 1024 / 1024).toFixed(1);
          await sendForumMessage(topicId,
            `⚠️ Video quá lớn (${sizeMB}MB). Telegram chỉ cho phép chuyển file ≤ 20MB. Hãy nén video hoặc dùng link chia sẻ.`
          );
          return;
        }
        const videoUrl = videoResult;

        // Thumbnail: dùng thumb nếu có, fallback về videoUrl
        const thumbUrl = message.video.thumb?.file_id
          ? (await getTelegramFileUrl(message.video.thumb)) || videoUrl
          : videoUrl;

        const videoOptions = {
          msg: message.caption || "",
          videoUrl,
          thumbnailUrl: thumbUrl,
          duration: message.video.duration ? message.video.duration * 1000 : undefined,
          width: message.video.width || undefined,
          height: message.video.height || undefined,
        };

        logBackend("telegram_video_send_to_zalo_attempt", {
          topicId,
          messageId: message?.message_id || null,
          videoUrl,
          thumbUrl,
          zaloThreadId,
          zaloThreadType,
        });

        await session.api.sendVideo(videoOptions, zaloThreadId, zaloThreadType);
        logBackend("telegram_video_sent_to_zalo", {
          topicId,
          messageId: message?.message_id || null,
          zaloThreadId,
          zaloThreadType,
        });
        return;
      }

      // --- PHOTO / DOCUMENT: tải về disk rồi dùng sendMessage + attachments ---
      if (message.photo) {
        tmpPath = await downloadTelegramFile(message.photo, "photo.jpg");
      } else if (message.document) {
        tmpPath = await downloadTelegramFile(message.document, message.document.file_name || "file.bin");
      }

      // File quá lớn (>20MB) → Telegram không cho tải, báo lỗi thân thiện
      if (tmpPath?.tooLarge) {
        const sizeMB = (tmpPath.fileSize / 1024 / 1024).toFixed(1);
        await sendForumMessage(topicId,
          `⚠️ File quá lớn (${sizeMB}MB) để chuyển qua Zalo. Giới hạn là 20MB. Hãy nén hoặc gửi link thay thế.`
        );
        return;
      }

      logBackend("telegram_media_download_done", {
        topicId,
        messageId: message?.message_id || null,
        tmpPath,
        zaloThreadId,
        zaloThreadType,
      });

      if (tmpPath) {
        const msgPayload = { msg: message.caption || "", attachments: [tmpPath] };
        logBackend("telegram_media_send_to_zalo_attempt", {
          topicId,
          msgPayload: { msg: msgPayload.msg, attachments: msgPayload.attachments },
          zaloThreadId,
          zaloThreadType,
        });
        await session.api.sendMessage(msgPayload, zaloThreadId, zaloThreadType);
        logBackend("telegram_media_sent_to_zalo", {
          topicId,
          messageId: message?.message_id || null,
          zaloThreadId,
          zaloThreadType,
        });
      } else {
        logBackend("telegram_media_download_failed", { topicId, messageId: message?.message_id || null });
        await sendForumMessage(topicId, "Không thể tải file từ Telegram.");
      }
    } catch (err) {
      logBackendError("telegram_media_send_to_zalo_failed", err, {
        topicId,
        messageId: message?.message_id || null,
        threadKey: topicMapping.threadKey,
        zaloThreadType,
        zaloThreadId,
        tmpPath,
      });
      await sendForumMessage(topicId, "❌ Không thể gửi media đến Zalo: " + String(err?.message || err));
    } finally {
      if (tmpPath && fs.existsSync(tmpPath)) {
        try { fs.unlinkSync(tmpPath); } catch (e) { console.error("Không thể xoá file tạm:", e); }
      }
    }
    return;
  }

  // Nếu không có media, gửi text bình thường
  if (text) {
    try {
      logBackend("telegram_text_send_to_zalo_attempt", {
        topicId,
        messageId: message?.message_id || null,
        threadKey: topicMapping.threadKey,
        zaloThreadType,
        zaloThreadId,
        textLength: text.length,
      });
      await session.api.sendMessage({ msg: text }, zaloThreadId, zaloThreadType);
      logBackend("telegram_text_sent_to_zalo", {
        topicId,
        messageId: message?.message_id || null,
        threadKey: topicMapping.threadKey,
        zaloThreadType,
        zaloThreadId,
        textLength: text.length,
      });
    } catch (err) {
      logBackendError("telegram_text_send_to_zalo_failed", err, {
        topicId,
        messageId: message?.message_id || null,
        threadKey: topicMapping.threadKey,
        zaloThreadType,
        zaloThreadId,
      });
      await sendForumMessage(topicId, "❌ Không thể gửi tin nhắn đến Zalo: " + String(err?.message || err));
    }
  }
}

async function handleHelp(chatId) {
  const text =
    "🤖 *ZaleGram — Danh sách lệnh*\n\n" +
    "Chọn lệnh bên dưới hoặc gõ trực tiếp:\n" +
    "/recover_topics: tạo lại các forum topic đã map.";

  const keyboard = {
    inline_keyboard: [
      [
        { text: "🔐 Đăng nhập Zalo", callback_data: "cmd_login" },
        { text: "📊 Trạng thái", callback_data: "cmd_status" },
      ],
      [
        { text: "🚪 Đăng xuất", callback_data: "cmd_logout" },
        { text: "❤️ Health check", callback_data: "cmd_health" },
      ],
      [
        { text: "ℹ️ Thông tin bot", callback_data: "cmd_info" },
        { text: "🐛 Debug state", callback_data: "cmd_debug" },
      ],
      [
        { text: "♻️ Recover topics", callback_data: "cmd_recover_topics" },
      ],
    ],
  };

  await tg("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "Markdown",
    reply_markup: keyboard,
  });
}

async function handleCallbackQuery(query) {
  const chatId = query?.message?.chat?.id;
  const userId = query?.from?.id;
  const data = query?.data || "";

  await tg("answerCallbackQuery", { callback_query_id: query.id }).catch(() => {});

  if (!chatId || !userId) return;

  if (data === "cmd_login") return handleLogin(userId, chatId);
  if (data === "cmd_status") return handleStatus(userId, chatId);
  if (data === "cmd_logout") return handleLogout(userId, chatId);
  if (data === "cmd_health") return sendMessage(chatId, "✅ Bot is running!");
  if (data === "cmd_debug") return handleDebugState(chatId);
  if (data === "cmd_recover_topics") {
    try {
      const { recoveredInbox, recoveredThreads, failed } = await recoverMappedForumTopics();
      const failedSummary = failed.length > 0 ? `\nLỗi: ${failed.length}` : "";
      return sendMessage(chatId, `Đã recover topic map.\nInbox: ${recoveredInbox}\nThread: ${recoveredThreads}${failedSummary}`);
    } catch (error) {
      return sendMessage(chatId, `Recover topic map thất bại: ${error?.message || error}`);
    }
  }
  if (data === "cmd_info") {
    const uptime = process.uptime();
    return sendMessage(chatId, `Bot version: 1.0.0\nUptime: ${Math.floor(uptime)}s`);
  }
}

async function handleTelegramMessage(message) {
  const text = (message?.text || "").trim();
  const chatId = message?.chat?.id;
  const userId = message?.from?.id;
  if (!chatId || !userId) return;

  logBackend("telegram_message_received", {
    chatId,
    userId,
    messageId: message?.message_id || null,
    topicId: message?.message_thread_id || null,
    replyMessageId: message?.reply_to_message?.message_id || null,
    isForumChat: !!(FORUM_CHAT_ID && chatId === FORUM_CHAT_ID),
    textPrefix: text.slice(0, 32),
    hasText: !!text,
    hasMedia: !!(message.photo || message.video || message.document),
  });

  // Forum chat: route vào topic handler
  if (FORUM_CHAT_ID && chatId === FORUM_CHAT_ID) {
    if (message?.message_thread_id) {
      return handleTelegramForumMessage(message);
    }
    if (text.startsWith("/bind")) {
      logBackend("bind_command_general_topic_route", {
        chatId,
        messageId: message?.message_id || null,
        replyMessageId: message?.reply_to_message?.message_id || null,
      });
      return handleForumBindCommand(
        message,
        { kind: "inbox", userId: String(userId) },
        { topicId: null, chatId }
      );
    }
  }

  // Global commands
  if (text.startsWith("/help") || text.startsWith("/start")) return handleHelp(chatId);
  if (text.startsWith("/login")) return handleLogin(userId, chatId);
  if (text.startsWith("/status")) return handleStatus(userId, chatId);
  if (text.startsWith("/logout")) return handleLogout(userId, chatId);
  if (text.startsWith("/recover_topics")) {
    try {
      const { recoveredInbox, recoveredThreads, failed } = await recoverMappedForumTopics();
      const failedSummary = failed.length > 0 ? `\nLỗi: ${failed.length}` : "";
      return sendMessage(chatId, `Đã recover topic map.\nInbox: ${recoveredInbox}\nThread: ${recoveredThreads}${failedSummary}`);
    } catch (error) {
      return sendMessage(chatId, `Recover topic map thất bại: ${error?.message || error}`);
    }
  }
  if (text === "/debug_state") return handleDebugState(chatId);
  if (text.startsWith("/health")) return sendMessage(chatId, "✅ Bot is running!");
  if (text.startsWith("/info")) {
    const uptime = process.uptime();
    return sendMessage(chatId, `Bot version: 1.0.0\nUptime: ${Math.floor(uptime)}s`);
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
  // Bỏ qua các update cũ khi khởi động để tránh xử lý lại lệnh từ lần deploy trước
  let offset = 0;
  try {
    const bootstrapUpdates = await tg("getUpdates", { offset: -1, timeout: 0 });
    if (bootstrapUpdates.length > 0) {
      offset = bootstrapUpdates[bootstrapUpdates.length - 1].update_id + 1;
      logBackend("run_bootstrap_offset", { offset, skipped: bootstrapUpdates.length });
    }
  } catch (err) {
    logBackendError("run_bootstrap_offset_failed", err);
  }

  let lastConflictLogAt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      const updates = await tg("getUpdates", {
        offset,
        timeout: 30,
        allowed_updates: ["message", "callback_query"],
      });

      for (const upd of updates) {
        offset = upd.update_id + 1;
        if (upd.message) {
          await handleTelegramMessage(upd.message);
        } else if (upd.callback_query) {
          await handleCallbackQuery(upd.callback_query);
        }
      }
    } catch (error) {
      if (isTelegramPollingConflict(error)) {
        const now = Date.now();
        if (now - lastConflictLogAt >= POLLING_CONFLICT_LOG_INTERVAL_MS) {
          lastConflictLogAt = now;
          logBackend("telegram_polling_conflict", {
            error: error.description,
            backoffMs: POLLING_CONFLICT_BACKOFF_MS,
            hint: "Another process is calling getUpdates with the same TELEGRAM_BOT_TOKEN. Stop duplicate Render services/local bots or rotate the token.",
            renderServiceId: process.env.RENDER_SERVICE_ID || null,
            renderInstanceId: process.env.RENDER_INSTANCE_ID || null,
            renderGitCommit: process.env.RENDER_GIT_COMMIT || null,
          });
        }
        await sleep(POLLING_CONFLICT_BACKOFF_MS);
        continue;
      }

      logBackendError("telegram_polling_error", error);
      await sleep(1500);
    }
  }
}

// HTTP server để Render Web Service không bị kill vì "no open ports"
import http from "node:http";
const PORT = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("ZaleGram OK");
}).listen(PORT, () => {
  logBackend("http_server_started", { port: PORT });
});

initializeRelayState().then(run).catch((err) => {
  console.error(err);
  process.exit(1);
});