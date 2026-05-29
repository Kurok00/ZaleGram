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

function parseChatId(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return null;

  const asNumber = Number(trimmed);
  return Number.isNaN(asNumber) ? trimmed : asNumber;
}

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

loadEnvFile(path.join(REPO_ROOT, ".env"));

const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
if (!TELEGRAM_BOT_TOKEN) {
  throw new Error("Missing TELEGRAM_BOT_TOKEN in environment.");
}

const FORUM_CHAT_ID = parseChatId(process.env.TELEGRAM_FORUM_CHAT_ID);
const TELEGRAM_STATE_BACKUP_TOPIC_ID = parseChatId(process.env.TELEGRAM_STATE_BACKUP_TOPIC_ID);

if (!fs.existsSync(CREDENTIALS_DIR)) {
  fs.mkdirSync(CREDENTIALS_DIR, { recursive: true });
}

const sessions = new Map();
const loginInProgress = new Set();
const RELAY_STATE_PATH = path.join(REPO_ROOT, "relay-state.json");
const RELAY_STATE_BACKUP_FILE_NAME = "zalegram-relay-state.json";
const RELAY_STATE_BACKUP_CAPTION = "ZaleGram relay state backup";
const REPLAY_BIND_HINT = "Dùng /bind bằng cách reply vào tin nhắn này để tạo topic riêng.";
const POLLING_CONFLICT_BACKOFF_MS = Number(process.env.POLLING_CONFLICT_BACKOFF_MS || 30_000);
const POLLING_CONFLICT_LOG_INTERVAL_MS = Number(process.env.POLLING_CONFLICT_LOG_INTERVAL_MS || 60_000);
const RENDER_KEEPALIVE_INTERVAL_MS = Number(process.env.RENDER_KEEPALIVE_INTERVAL_MS || 9 * 60 * 1000);
const RENDER_KEEPALIVE_URL = String(
  process.env.RENDER_KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL || ""
).trim();
const ZALO_KEEPALIVE_INTERVAL_MS = Number(process.env.ZALO_KEEPALIVE_INTERVAL_MS || 30 * 60 * 1000);
const OUTGOING_ECHO_WINDOW_MS = Number(process.env.OUTGOING_ECHO_WINDOW_MS || 8_000);

const relayInboxTopics = new Map();
const relayFriendListTopics = new Map();
const relayThreadTopics = new Map();
const relayTopicThreads = new Map();
const relayMessageIndex = new Map();
const groupNameCache = new Map();
let relayStateBackupTimer = null;
let relayStateBackupInProgress = false;
let relayStateBackupQueued = false;

class TelegramApiError extends Error {
  constructor(method, data) {
    super(`Telegram API error (${method}): ${data?.description || "unknown"}`);
    this.name = "TelegramApiError";
    this.method = method;
    this.errorCode = data?.error_code || null;
    this.description = data?.description || null;
  }
}

function relayStateCounts() {
  return {
    inboxes: relayInboxTopics.size,
    friendLists: relayFriendListTopics.size,
    threads: relayThreadTopics.size,
    topicMappings: relayTopicThreads.size,
    messageIndexes: relayMessageIndex.size,
  };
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

function stopSessionKeepAlive(session) {
  if (!session?.keepAliveTimer) return;
  clearInterval(session.keepAliveTimer);
  session.keepAliveTimer = null;
  session.keepAliveInFlight = false;
}

async function runSessionKeepAlive(session, userId) {
  if (!session?.api || typeof session.api.keepAlive !== "function") return false;
  if (session.keepAliveInFlight) return false;

  session.keepAliveInFlight = true;
  try {
    await session.api.keepAlive();
    logBackend("zalo_session_keepalive_ok", { userId: String(userId) });
    return true;
  } catch (error) {
    logBackendError("zalo_session_keepalive_failed", error, { userId: String(userId) });
    return false;
  } finally {
    session.keepAliveInFlight = false;
  }
}

function ensureSessionKeepAlive(session, userId) {
  if (!session?.api || typeof session.api.keepAlive !== "function") return false;
  if (session.keepAliveTimer) return true;

  session.keepAliveInFlight = false;
  runSessionKeepAlive(session, userId).catch((error) => {
    logBackendError("zalo_session_keepalive_failed", error, { userId: String(userId) });
  });

  session.keepAliveTimer = setInterval(() => {
    runSessionKeepAlive(session, userId).catch((error) => {
      logBackendError("zalo_session_keepalive_failed", error, { userId: String(userId) });
    });
  }, ZALO_KEEPALIVE_INTERVAL_MS);

  logBackend("zalo_session_keepalive_started", {
    userId: String(userId),
    intervalMs: ZALO_KEEPALIVE_INTERVAL_MS,
  });
  return true;
}

// Outgoing-send tracking to avoid relay loops (Telegram -> Zalo -> Telegram)
function recordOutgoingToZalo(session, threadId, threadType, msgPayload) {
  if (!session) return;
  try {
    session.recentOutgoing = session.recentOutgoing || [];
    const msgText = String((msgPayload && msgPayload.msg) || "");
    const attachments = Array.isArray(msgPayload?.attachments)
      ? msgPayload.attachments.map((a) => a.filePath || a.name || String(a)).join("|")
      : "";
    const hash = JSON.stringify({ threadId: String(threadId), threadType: String(threadType), msg: msgText, attachments });
    session.recentOutgoing.push({ hash, ts: Date.now() });
    // keep small window
    const cutoff = Date.now() - OUTGOING_ECHO_WINDOW_MS;
    session.recentOutgoing = session.recentOutgoing.filter((e) => e.ts >= cutoff);
  } catch (err) {
    // ignore
  }
}

function isLikelyLoop(session, message) {
  try {
    if (!session || !Array.isArray(session.recentOutgoing) || session.recentOutgoing.length === 0) return false;
    const msgText = messageCaptionFromContent(message?.data?.content) || (typeof message?.data?.content === "string" ? message.data.content : "") || "";
    const media = extractZaloMediaFromMessage(message);
    const attachments = media ? `${media.kind}:${String(media.source || "")}` : "";
    const hash = JSON.stringify({ threadId: String(message.threadId), threadType: String(message.type), msg: String(msgText), attachments });
    const cutoff = Date.now() - OUTGOING_ECHO_WINDOW_MS;
    return session.recentOutgoing.some((e) => e.hash === hash && e.ts >= cutoff);
  } catch (err) {
    return false;
  }
}

async function sendToZalo(session, payload, threadId, threadType) {
  logBackend("zalo_send_attempt", {
    threadId: String(threadId),
    threadType: Number(threadType),
    hasText: !!String(payload?.msg || ""),
    textLength: String(payload?.msg || "").length,
    hasAttachments: Array.isArray(payload?.attachments) && payload.attachments.length > 0,
  });
  const res = await session.api.sendMessage(payload, threadId, threadType);
  try {
    recordOutgoingToZalo(session, threadId, threadType, payload);
  } catch (e) {}
  logBackend("zalo_send_success", {
    threadId: String(threadId),
    threadType: Number(threadType),
    hasText: !!String(payload?.msg || ""),
    textLength: String(payload?.msg || "").length,
    hasAttachments: Array.isArray(payload?.attachments) && payload.attachments.length > 0,
  });
  return res;
}

function buildStatusSummary(session, userId) {
  if (!session) {
    return "Bạn chưa đăng nhập Zalo.";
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

  return (
    `Đang đăng nhập Zalo.\n` +
    `Thời điểm tạo phiên: ${session.createdAt}\n` +
    `Inbox topic đã map: ${userInboxCount}\n` +
    `Forum topics đã map: ${userTopicCount}`
  );
}

function buildBotInfoSummary() {
  return `Bot version: 1.0.0\nUptime: ${Math.floor(process.uptime())}s`;
}

function buildMenuKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "📋 Menu", callback_data: "cmd_menu" },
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
        { text: "👥 Friend List", callback_data: "cmd_friends" },
        { text: "♻️ Recover topics", callback_data: "cmd_recover_topics" },
      ],
    ],
  };
}

function buildMenuText({ intro = "", session = null, userId = null } = {}) {
  const parts = [];
  if (intro) parts.push(intro.trim());
  parts.push("🤖 ZaleGram — Menu");
  parts.push(`📊 Status\n${buildStatusSummary(session, userId)}`);
  parts.push(`ℹ️ Info\n${buildBotInfoSummary()}`);
  parts.push(
    "Chọn lệnh bên dưới hoặc gõ trực tiếp:\n" +
      "/menu: mở menu lệnh.\n" +
      "/login: đăng nhập Zalo bằng QR.\n" +
      "/status: xem trạng thái phiên.\n" +
      "/friends [keyword|page]: mở Friend List hoặc tìm bạn gần đúng theo từ khoá.\n" +
      "/friend <keyword>: tìm bạn theo từ khoá, ví dụ /friend vi.\n" +
      "/filter [name]: dọn mapping/topic trùng (mặc định strict).\n" +
      "/recover_topics: tạo lại các forum topic đã map."
  );
  return parts.join("\n\n");
}

async function sendMenu(chatId, options = {}) {
  await sendMessage(chatId, buildMenuText(options), { reply_markup: buildMenuKeyboard() });
}

function applyRelayState(parsed) {
  try {
    const inboxes = parsed?.inboxes || {};
    const friendLists = parsed?.friendLists || {};
    const threads = parsed?.threads || {};
    const messages = parsed?.messages || {};

    logBackend("relay_state_apply_start", {
      inboxKeys: Object.keys(inboxes),
      friendListKeys: Object.keys(friendLists),
      threadKeys: Object.keys(threads),
      messageCount: Object.keys(messages).length,
    });

    relayInboxTopics.clear();
    relayFriendListTopics.clear();
    relayThreadTopics.clear();
    relayTopicThreads.clear();
    relayMessageIndex.clear();

    for (const [userId, info] of Object.entries(inboxes)) {
      if (!info?.topicId) continue;
      relayInboxTopics.set(String(userId), {
        topicId: info.topicId,
        topicName: info.topicName || null,
      });
      ensureRelayTopicRecord(String(info.topicId), {
        kind: "inbox",
        userId: String(userId),
        topicName: info.topicName || null,
      });
    }

    for (const [userId, info] of Object.entries(friendLists)) {
      if (!info?.topicId) continue;
      relayFriendListTopics.set(String(userId), {
        topicId: info.topicId,
        topicName: info.topicName || null,
      });
      ensureRelayTopicRecord(String(info.topicId), {
        kind: "friend_list",
        userId: String(userId),
        topicName: info.topicName || null,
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
        kind: info.kind || "thread",
      });
      ensureRelayTopicRecord(String(info.topicId), {
        kind: info.kind || "thread",
        userId: String(info.userId || ""),
        topicName: info.topicName || null,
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
  const friendLists = {};
  const threads = {};
  const messages = {};

  for (const [userId, info] of relayInboxTopics.entries()) {
    inboxes[userId] = info;
  }

  for (const [userId, info] of relayFriendListTopics.entries()) {
    friendLists[userId] = info;
  }

  for (const [threadKey, info] of relayThreadTopics.entries()) {
    threads[threadKey] = info;
  }

  for (const [messageId, info] of relayMessageIndex.entries()) {
    messages[messageId] = info;
  }

  return { inboxes, friendLists, threads, messages };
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

function resolvedThreadIdForZaloMessage(message) {
  const type = Number(message?.type);
  if (type === Number(ThreadType.User)) {
    const uidFrom = String(message?.data?.uidFrom || "");
    const uidTo = String(message?.data?.uidTo || "");
    const rawThreadId = String(message?.threadId || "");

    // Outgoing personal message can carry threadId as own uid; prefer recipient uid.
    if (uidTo && (message?.isSelf || rawThreadId === uidFrom)) {
      if (message?.isSelf) {
        logBackend("zalo_self_thread_resolution", {
          threadId: rawThreadId || null,
          uidFrom: uidFrom || null,
          uidTo: uidTo || null,
          resolvedThreadId: uidTo,
        });
      }
      return uidTo;
    }

    return rawThreadId || uidTo || uidFrom || "";
  }

  return String(message?.threadId || "");
}

function threadKeyForZaloMessage(userId, message) {
  const threadId = resolvedThreadIdForZaloMessage(message);
  return `${userId}:${message.type}:${threadId}`;
}

function groupNameCacheKey(userId, groupId) {
  return `${String(userId)}:${String(groupId)}`;
}

function threadKeyForFriendList(userId) {
  return `friend_list:${String(userId)}`;
}

function threadKeyForFriend(userId, friendId) {
  return `${String(userId)}:${ThreadType.User}:${String(friendId)}`;
}

function topicNameForZaloMessage(message) {
  const rawName = message.data?.dName || message.data?.uidFrom || "Zalo";
  const kind = message.type === ThreadType.Group ? "Nhóm" : "Zalo";
  const topicName = `${kind}: ${rawName}`;
  return topicName.slice(0, 128);
}

function messageCaptionFromContent(content) {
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

function extractZaloPhotoSourceFromContent(content) {
  if (!content || typeof content !== "object") return null;
  return (
    (typeof content.href === "string" && content.href.trim()) ||
    (typeof content.thumb === "string" && content.thumb.trim()) ||
    null
  );
}

function extractZaloMediaFromMessage(message) {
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

async function resolveGroupName(session, userId, message) {
  const groupId = String(message?.threadId || "");
  const cacheKey = groupNameCacheKey(userId || "", groupId);
  if (groupNameCache.has(cacheKey)) {
    return groupNameCache.get(cacheKey);
  }

  const messageGroupName =
    (typeof message?.data?.groupName === "string" && message.data.groupName.trim()) ||
    "";
  if (messageGroupName && messageGroupName !== groupId) {
    groupNameCache.set(cacheKey, messageGroupName);
    return messageGroupName;
  }

  if (session?.api?.getGroupInfo && groupId) {
    try {
      const groupInfo = await session.api.getGroupInfo(groupId);
      const resolved =
        groupInfo?.gridInfoMap?.[groupId]?.name ||
        "";
      if (resolved) {
        groupNameCache.set(cacheKey, resolved);
        return resolved;
      }
    } catch (error) {
      logBackendError("group_name_fetch_failed", error, {
        groupId,
        userId: userId || null,
      });
    }
  }

  const fallback = groupId || "Nhóm Zalo";
  groupNameCache.set(cacheKey, fallback);
  return fallback;
}

function getRelayTopicInfo(threadKey) {
  return relayThreadTopics.get(threadKey) || null;
}

function ensureRelayTopicRecord(topicId, base = {}) {
  const key = String(topicId);
  let record = relayTopicThreads.get(key);

  if (!record) {
    record = {
      kind: base.kind || "thread",
      userId: base.userId != null ? String(base.userId) : "",
      topicName: base.topicName || null,
      threadKey: base.threadKey || null,
      primaryThreadKey: base.threadKey || null,
      lastThreadKey: base.threadKey || null,
      threadKeys: [],
    };
    relayTopicThreads.set(key, record);
  }

  if (base.kind) record.kind = base.kind;
  if (base.userId != null) record.userId = String(base.userId);
  if (base.topicName !== undefined) record.topicName = base.topicName || null;
  if (!Array.isArray(record.threadKeys)) record.threadKeys = [];

  if (base.threadKey) {
    if (!record.threadKeys.includes(base.threadKey)) {
      record.threadKeys.push(base.threadKey);
    }
    if (!record.primaryThreadKey) {
      record.primaryThreadKey = base.threadKey;
    }
    record.lastThreadKey = base.threadKey;
  }

  record.threadKey = record.lastThreadKey || record.primaryThreadKey || null;
  return record;
}

function touchRelayTopicRecord(topicId, threadKey) {
  if (!topicId || !threadKey) return null;
  const key = String(topicId);
  const record = relayTopicThreads.get(key);
  if (!record) return null;

  if (!Array.isArray(record.threadKeys)) record.threadKeys = [];
  if (!record.threadKeys.includes(threadKey)) {
    record.threadKeys.push(threadKey);
  }
  if (!record.primaryThreadKey) record.primaryThreadKey = threadKey;
  record.lastThreadKey = threadKey;
  record.threadKey = record.lastThreadKey || record.primaryThreadKey || null;
  return record;
}

function getInboxTopicInfo(userId) {
  return relayInboxTopics.get(String(userId)) || null;
}

function getFriendListTopicInfo(userId) {
  return relayFriendListTopics.get(String(userId)) || null;
}

function findRelayThreadInfoByTopicName(userId, topicName) {
  const normalizedUserId = String(userId || "");
  const normalizedName = String(topicName || "").trim();
  if (!normalizedName) return null;

  for (const info of relayThreadTopics.values()) {
    if (!info?.topicId) continue;
    if (String(info.userId || "") !== normalizedUserId) continue;
    if (String(info.topicName || "") !== normalizedName) continue;
    return info;
  }

  return null;
}

function resolveTelegramForumTargetThreadKey(message, topicMapping) {
  const replyInfo = topicInfoForReply(message);
  if (replyInfo?.threadKey) {
    const replyThreadInfo = getRelayTopicInfo(replyInfo.threadKey);
    if (replyThreadInfo) {
      return replyInfo.threadKey;
    }
  }

  if (topicMapping?.lastThreadKey && getRelayTopicInfo(topicMapping.lastThreadKey)) {
    return topicMapping.lastThreadKey;
  }

  if (topicMapping?.primaryThreadKey && getRelayTopicInfo(topicMapping.primaryThreadKey)) {
    return topicMapping.primaryThreadKey;
  }

  if (topicMapping?.threadKey && getRelayTopicInfo(topicMapping.threadKey)) {
    return topicMapping.threadKey;
  }

  if (Array.isArray(topicMapping?.threadKeys)) {
    for (const threadKey of topicMapping.threadKeys) {
      if (getRelayTopicInfo(threadKey)) return threadKey;
    }
  }

  return null;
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
  ensureRelayTopicRecord(String(topicInfo.topicId), {
    kind: topicInfo.kind || "thread",
    userId: String(topicInfo.userId || ""),
    topicName: topicInfo.topicName || null,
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
  if (topicInfo.topicId) {
    const record = relayTopicThreads.get(String(topicInfo.topicId));
    if (record) {
      if (!Array.isArray(record.threadKeys)) record.threadKeys = [];
      record.threadKeys = record.threadKeys.filter((key) => key !== threadKey);
      if (record.primaryThreadKey === threadKey) {
        record.primaryThreadKey = record.threadKeys[0] || record.lastThreadKey || null;
      }
      if (record.lastThreadKey === threadKey) {
        record.lastThreadKey = record.threadKeys[record.threadKeys.length - 1] || record.primaryThreadKey || null;
      }
      record.threadKey = record.lastThreadKey || record.primaryThreadKey || null;
      if (record.threadKeys.length === 0) {
        relayTopicThreads.delete(String(topicInfo.topicId));
      }
    }
  }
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
    existing.threadKey = existing.lastThreadKey || existing.primaryThreadKey || existing.threadKey || null;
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
    const mapping = ensureRelayTopicRecord(key, {
      kind: info.kind || "thread",
      userId: String(info.userId || ""),
      topicName: info.topicName || null,
      threadKey,
    });
    logBackend("topic_mapping_rebuilt", { topicId: key, source: "thread", mapping });
    return mapping;
  }

  logBackend("topic_mapping_miss", { topicId: key, ...relayStateCounts() });
  return null;
}

function recoverRelayBindingsForUser(userId) {
  const normalizedUserId = String(userId);
  let recoveredInbox = 0;
  let recoveredFriendLists = 0;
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

  for (const [friendListKey, info] of relayFriendListTopics.entries()) {
    const belongsToUser = friendListKey === normalizedUserId || friendListKey === `friend_list:${normalizedUserId}`;
    if (!belongsToUser || !info?.topicId) continue;
    relayTopicThreads.set(String(info.topicId), {
      kind: "friend_list",
      userId: normalizedUserId,
    });
    recoveredFriendLists += 1;
  }

  for (const [threadKey, info] of relayThreadTopics.entries()) {
    if (String(info?.userId || "") !== normalizedUserId || !info?.topicId) continue;
    relayTopicThreads.set(String(info.topicId), {
      kind: info.kind || "thread",
      userId: normalizedUserId,
      threadKey,
    });
    recoveredThreads += 1;
  }

  logBackend("relay_bindings_recovered_for_user", {
    userId: normalizedUserId,
    recoveredInbox,
    recoveredFriendLists,
    recoveredThreads,
  });
  return { recoveredInbox, recoveredFriendLists, recoveredThreads };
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

function setFriendListTopicInfo(userId, topicInfo) {
  const normalizedUserId = String(userId);
  relayFriendListTopics.set(normalizedUserId, topicInfo);
  relayTopicThreads.set(String(topicInfo.topicId), {
    kind: "friend_list",
    userId: normalizedUserId,
    threadKey: threadKeyForFriendList(normalizedUserId),
  });
  logBackend("friend_list_topic_set", {
    userId: normalizedUserId,
    topicId: topicInfo.topicId,
    topicName: topicInfo.topicName || null,
  });
  saveRelayState();
}

function deleteFriendListTopicInfo(userId, reason) {
  const normalizedUserId = String(userId);
  const topicInfo = relayFriendListTopics.get(normalizedUserId);
  if (!topicInfo) return;

  relayFriendListTopics.delete(normalizedUserId);
  if (topicInfo.topicId) relayTopicThreads.delete(String(topicInfo.topicId));
  logBackend("friend_list_topic_deleted", {
    reason,
    userId: normalizedUserId,
    topicId: topicInfo.topicId ?? null,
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

  const normalizedThreadId = resolvedThreadIdForZaloMessage(message) || message.threadId;

  const nextInfo = {
    ...topicInfo,
    userId: topicInfo.userId ?? userId,
    threadType: topicInfo.threadType ?? message.type,
    threadId: topicInfo.threadId ?? normalizedThreadId,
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

async function editMessageText(chatId, messageId, text, extra = {}) {
  return tg("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    ...extra,
  });
}

function normalizeFriendCollection(result) {
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.friends)) return result.friends;
  if (result && result.changed_profiles && typeof result.changed_profiles === "object") {
    return Object.values(result.changed_profiles);
  }
  if (result && result.data && Array.isArray(result.data)) return result.data;
  return [];
}

function friendDisplayName(friend) {
  return (
    String(friend?.displayName || friend?.zaloName || friend?.username || friend?.phoneNumber || friend?.userId || "Bạn bè")
      .trim() || "Bạn bè"
  );
}

function normalizeSearchText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function friendTopicName(friend) {
  return `Friend: ${friendDisplayName(friend)}`.slice(0, 128);
}

function friendListTopicName() {
  return "Friend List";
}

function friendListPageCount(totalFriends, pageSize) {
  return Math.max(1, Math.ceil(totalFriends / pageSize));
}

function friendListPageSlice(friends, page, pageSize) {
  const safePage = Math.max(0, page);
  const start = safePage * pageSize;
  return friends.slice(start, start + pageSize);
}

function buildFriendListKeyboard(userId, friends, page = 0, pageSize = 8) {
  const totalPages = friendListPageCount(friends.length, pageSize);
  const safePage = Math.min(Math.max(0, page), totalPages - 1);
  const visibleFriends = friendListPageSlice(friends, safePage, pageSize);
  const inlineKeyboard = [];

  for (let index = 0; index < visibleFriends.length; index += 2) {
    const left = visibleFriends[index];
    const right = visibleFriends[index + 1] || null;
    const row = [
      {
        text: friendDisplayName(left),
        callback_data: `friend_open:${String(userId)}:${String(left.userId)}`,
      },
    ];
    if (right) {
      row.push({
        text: friendDisplayName(right),
        callback_data: `friend_open:${String(userId)}:${String(right.userId)}`,
      });
    }
    inlineKeyboard.push(row);
  }

  const navRow = [];
  if (safePage > 0) {
    navRow.push({
      text: "◀️ Trước",
      callback_data: `friend_page:${String(userId)}:${safePage - 1}`,
    });
  }
  navRow.push({
    text: "🔄 Tải lại",
    callback_data: `friend_refresh:${String(userId)}:${safePage}`,
  });
  if (safePage < totalPages - 1) {
    navRow.push({
      text: "Tiếp ▶️",
      callback_data: `friend_page:${String(userId)}:${safePage + 1}`,
    });
  }
  inlineKeyboard.push(navRow);

  return inlineKeyboard;
}

function buildFriendListText(friends, page = 0, pageSize = 8) {
  const totalPages = friendListPageCount(friends.length, pageSize);
  const safePage = Math.min(Math.max(0, page), totalPages - 1);
  const visibleFriends = friendListPageSlice(friends, safePage, pageSize);
  const header = `👥 Friend List\nTổng bạn bè: ${friends.length}\nTrang ${safePage + 1}/${totalPages}\n\n`;
  if (visibleFriends.length === 0) {
    return `${header}Chưa có bạn bè nào trong danh sách.`;
  }

  const lines = visibleFriends.map((friend, index) => {
    const absoluteIndex = safePage * pageSize + index + 1;
    const name = friendDisplayName(friend);
    const friendId = String(friend?.userId || "");
    const note = friend?.phoneNumber ? ` • ${friend.phoneNumber}` : "";
    return `${absoluteIndex}. ${name} (${friendId})${note}`;
  });

  return `${header}${lines.join("\n")}`;
}

async function fetchAllFriends(session) {
  const rawFriends = await session.api.getAllFriends();
  const friends = normalizeFriendCollection(rawFriends)
    .filter((friend) => friend && friend.userId)
    .map((friend) => ({
      ...friend,
      userId: String(friend.userId),
    }))
    .sort((left, right) => friendDisplayName(left).localeCompare(friendDisplayName(right), "vi"));
  return friends;
}

async function ensureFriendListTopic(session, userId) {
  const normalizedUserId = String(userId);
  const threadKey = threadKeyForFriendList(normalizedUserId);
  const existing = getFriendListTopicInfo(normalizedUserId) || getRelayTopicInfo(threadKey);
  if (existing) return { topicInfo: existing, isNew: false };

  if (!FORUM_CHAT_ID) {
    throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  }

  const createdTopic = await tg("createForumTopic", {
    chat_id: FORUM_CHAT_ID,
    name: friendListTopicName(),
  });

  const topicInfo = {
    topicId: createdTopic.message_thread_id,
    topicName: createdTopic.name || friendListTopicName(),
    userId: normalizedUserId,
    kind: "friend_list",
  };

  relayThreadTopics.set(threadKey, topicInfo);
  setFriendListTopicInfo(normalizedUserId, topicInfo);
  return { topicInfo, isNew: true };
}

async function ensureFriendTopic(userId, friend) {
  const normalizedUserId = String(userId);
  const normalizedFriendId = String(friend?.userId || "");
  if (!normalizedFriendId) {
    throw new Error("Missing friend userId.");
  }

  const threadKey = threadKeyForFriend(normalizedUserId, normalizedFriendId);
  const existing = getRelayTopicInfo(threadKey);
  if (existing) return { topicInfo: existing, isNew: false };

  if (!FORUM_CHAT_ID) {
    throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  }

  const topicName = friendTopicName(friend);
  const createdTopic = await tg("createForumTopic", {
    chat_id: FORUM_CHAT_ID,
    name: topicName,
  });

  const topicInfo = {
    topicId: createdTopic.message_thread_id,
    topicName: createdTopic.name || topicName,
    userId: normalizedUserId,
    threadType: ThreadType.User,
    threadId: normalizedFriendId,
    friendId: normalizedFriendId,
    friendName: friendDisplayName(friend),
    kind: "thread",
  };

  setRelayTopicInfo(threadKey, topicInfo);
  logBackend("friend_topic_auto_created", {
    threadKey,
    topicId: topicInfo.topicId,
    topicName: topicInfo.topicName,
    friendId: normalizedFriendId,
    friendName: topicInfo.friendName,
    userId: normalizedUserId,
  });

  return { topicInfo, isNew: true };
}

async function renderFriendListTopic(userId, chatId, page = 0, sourceMessage = null) {
  const session = await ensureSession(userId, chatId);
  if (!session) return null;

  const friends = await fetchAllFriends(session);
  const { topicInfo, isNew } = await ensureFriendListTopic(session, userId);
  const text = buildFriendListText(friends, page);
  const keyboard = {
    inline_keyboard: buildFriendListKeyboard(userId, friends, page),
  };

  await sendForumMessage(topicInfo.topicId, text, { reply_markup: keyboard });

  if (sourceMessage?.message_thread_id && chatId === FORUM_CHAT_ID) {
    const sourceTopicMapping = getTopicMapping(sourceMessage.message_thread_id);
    if (sourceTopicMapping?.kind !== "friend_list") {
      await sendForumMessage(sourceMessage.message_thread_id, "Đã mở Friend List topic để chọn bạn bè.");
    }
  } else if (chatId === FORUM_CHAT_ID) {
    await sendMessage(chatId, "Đã cập nhật Friend List topic.");
  } else {
    await sendMessage(chatId, "Đã mở Friend List topic trong forum để bạn chọn bạn bè.");
  }

  logBackend("friend_list_rendered", {
    userId: String(userId),
    chatId,
    page,
    totalFriends: friends.length,
    topicId: topicInfo.topicId,
    isNew,
  });

  return { topicInfo, friends };
}

async function handleFriendListCommand(userId, chatId, page = 0, sourceMessage = null) {
  const session = await ensureSession(userId, chatId);
  if (!session) {
    await sendMessage(chatId, "⚠️ Bạn chưa đăng nhập Zalo. Dùng /login để đăng nhập bằng QR.");
    return;
  }

  try {
    await renderFriendListTopic(userId, chatId, page, sourceMessage);
  } catch (error) {
    logBackendError("friend_list_render_failed", error, {
      userId: String(userId),
      page,
      chatId,
    });
    await sendMessage(chatId, `Không thể mở Friend List: ${error?.message || error}`);
  }
}

async function handleFriendSearchCommand(userId, chatId, keyword, sourceMessage = null) {
  const cleanedKeyword = String(keyword || "").trim();
  if (!cleanedKeyword) {
    await sendMessage(chatId, "Cách dùng: /friend <từ_khoá>. Ví dụ: /friend vi");
    return;
  }

  const session = await ensureSession(userId, chatId);
  if (!session) {
    await sendMessage(chatId, "⚠️ Bạn chưa đăng nhập Zalo. Dùng /login để đăng nhập bằng QR.");
    return;
  }

  const needle = normalizeSearchText(cleanedKeyword);
  const friends = await fetchAllFriends(session);
  const matched = friends
    .filter((friend) => {
      const haystack = normalizeSearchText(
        `${friendDisplayName(friend)} ${friend?.zaloName || ""} ${friend?.username || ""} ${friend?.phoneNumber || ""} ${friend?.userId || ""}`
      );
      return haystack.includes(needle);
    })
    .slice(0, 30);

  const { topicInfo } = await ensureFriendListTopic(session, userId);

  if (matched.length === 0) {
    await sendForumMessage(topicInfo.topicId, `Không tìm thấy bạn bè nào với từ khoá: ${cleanedKeyword}`);
    return;
  }

  const inlineKeyboard = [];
  for (let index = 0; index < matched.length; index += 2) {
    const left = matched[index];
    const right = matched[index + 1] || null;
    const row = [
      {
        text: friendDisplayName(left),
        callback_data: `friend_open:${String(userId)}:${String(left.userId)}`,
      },
    ];
    if (right) {
      row.push({
        text: friendDisplayName(right),
        callback_data: `friend_open:${String(userId)}:${String(right.userId)}`,
      });
    }
    inlineKeyboard.push(row);
  }
  inlineKeyboard.push([{ text: "🔄 Mở Friend List đầy đủ", callback_data: `friend_refresh:${String(userId)}:0` }]);

  const preview = matched
    .slice(0, 10)
    .map((friend, idx) => `${idx + 1}. ${friendDisplayName(friend)} (${friend.userId})`)
    .join("\n");

  await sendForumMessage(topicInfo.topicId, `🔎 Kết quả /friend ${cleanedKeyword}\nTìm thấy: ${matched.length}\n\n${preview}`, {
    reply_markup: { inline_keyboard: inlineKeyboard },
  });

  if (sourceMessage?.message_thread_id && chatId === FORUM_CHAT_ID) {
    const sourceTopicMapping = getTopicMapping(sourceMessage.message_thread_id);
    if (sourceTopicMapping?.kind !== "friend_list") {
      await sendForumMessage(sourceMessage.message_thread_id, "Đã mở kết quả tìm bạn trong Friend List topic.");
    }
  }
}

function rebuildTopicMappings() {
  relayTopicThreads.clear();

  for (const [userId, info] of relayInboxTopics.entries()) {
    if (!info?.topicId) continue;
    ensureRelayTopicRecord(String(info.topicId), { kind: "inbox", userId: String(userId), topicName: info.topicName || null });
  }

  for (const [userId, info] of relayFriendListTopics.entries()) {
    if (!info?.topicId) continue;
    ensureRelayTopicRecord(String(info.topicId), {
      kind: "friend_list",
      userId: String(userId),
      topicName: info.topicName || null,
      threadKey: threadKeyForFriendList(userId),
    });
  }

  for (const [threadKey, info] of relayThreadTopics.entries()) {
    if (!info?.topicId) continue;
    ensureRelayTopicRecord(String(info.topicId), {
      kind: info.kind || "thread",
      userId: String(info.userId || ""),
      topicName: info.topicName || null,
      threadKey,
    });
  }
}

async function cleanupDuplicateRelayTopics(mode = "strict") {
  const buckets = new Map();
  const removed = [];

  for (const [threadKey, info] of relayThreadTopics.entries()) {
    if (!info?.topicId) continue;
    const strictKey = `${String(info.userId || "")}:${String(info.threadType || "")}:${String(info.threadId || "")}:${String(info.kind || "thread")}`;
    const nameKey = `${String(info.userId || "")}:${String(info.kind || "thread")}:${String(info.topicName || "")}`;
    const bucketKey = mode === "name" ? nameKey : strictKey;
    if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
    buckets.get(bucketKey).push({ threadKey, info });
  }

  const keptTopicIds = new Set();

  for (const entries of buckets.values()) {
    if (entries.length <= 1) {
      if (entries[0]?.info?.topicId) keptTopicIds.add(String(entries[0].info.topicId));
      continue;
    }

    entries.sort((a, b) => Number(b.info.topicId || 0) - Number(a.info.topicId || 0));
    const keep = entries[0];
    keptTopicIds.add(String(keep.info.topicId));

    for (const loser of entries.slice(1)) {
      relayThreadTopics.delete(loser.threadKey);
      removed.push({
        threadKey: loser.threadKey,
        topicId: String(loser.info.topicId),
        topicName: loser.info.topicName || null,
      });
    }
  }

  rebuildTopicMappings();
  saveRelayState();

  let deletedTelegramTopics = 0;
  for (const item of removed) {
    const shouldDeleteTopic = !keptTopicIds.has(item.topicId);
    if (!shouldDeleteTopic || !FORUM_CHAT_ID) continue;
    try {
      await tg("deleteForumTopic", {
        chat_id: FORUM_CHAT_ID,
        message_thread_id: Number(item.topicId),
      });
      deletedTelegramTopics += 1;
    } catch (error) {
      logBackendError("filter_delete_forum_topic_failed", error, {
        topicId: item.topicId,
        threadKey: item.threadKey,
      });
    }
  }

  try {
    await backupRelayStateToTelegram();
  } catch (error) {
    logBackendError("filter_topics_backup_failed", error, { mode });
  }

  return {
    mode,
    removedMappings: removed.length,
    deletedTelegramTopics,
    removed,
  };
}

async function syncGroupTopicName(session, userId, message, topicInfo) {
  if (!topicInfo?.topicId) return topicInfo;

  const groupName = await resolveGroupName(session, userId, message);
  const desiredTopicName = `Nhóm: ${groupName}`.slice(0, 128);
  if (topicInfo.topicName === desiredTopicName) return topicInfo;

  try {
    await tg("editForumTopic", {
      chat_id: FORUM_CHAT_ID,
      message_thread_id: topicInfo.topicId,
      name: desiredTopicName,
    });
    const nextInfo = {
      ...topicInfo,
      topicName: desiredTopicName,
    };
    setRelayTopicInfo(threadKeyForZaloMessage(userId, message), nextInfo);
    logBackend("group_topic_renamed", {
      userId: String(userId),
      threadId: message.threadId,
      topicId: topicInfo.topicId,
      topicName: desiredTopicName,
    });
    return nextInfo;
  } catch (error) {
    logBackendError("group_topic_rename_failed", error, {
      userId: String(userId),
      threadId: message.threadId,
      topicId: topicInfo.topicId,
      desiredTopicName,
    });
    return topicInfo;
  }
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
        recentOutgoing: [],
      };
      sessions.set(userId, session);
      recoverRelayBindingsForUser(userId);
      relayBindingsRecovered = true;
      ensureSessionKeepAlive(session, userId);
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
async function sendPhotoToForum(topicId, photoSource, caption) {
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

// Gửi video vào đúng topic của forum (Zalo -> Telegram relay)
async function sendVideoToForum(topicId, base64Video, caption) {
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

async function sendZaloRelayToTelegramTopic(message, destinationTopicInfo, caption) {
  let sentMessage = null;
  const media = extractZaloMediaFromMessage(message);
  const contentCaption = messageCaptionFromContent(message?.data?.content);
  const resolvedCaption =
    contentCaption && caption && /\[(Tin nhắn đính kèm|Tin nhắn trống)\]/i.test(caption)
      ? caption.replace(/\[(Tin nhắn đính kèm|Tin nhắn trống)\]/i, contentCaption)
      : caption || contentCaption;

  if (media?.kind === "photo" && media.source) {
    return sendPhotoToForum(destinationTopicInfo.topicId, media.source, resolvedCaption);
  }

  if (media?.kind === "video" && media.source) {
    return sendVideoToForum(destinationTopicInfo.topicId, media.source, resolvedCaption);
  }

  if (media?.kind === "document" && media.source) {
    return sendForumMessage(destinationTopicInfo.topicId, `[File] ${resolvedCaption}`);
  }

  const attachments = message.data?.attachments;
  if (attachments && Array.isArray(attachments) && attachments.length > 0) {
    for (const att of attachments) {
      if (att.type === "image" && att.data) {
        sentMessage = await sendPhotoToForum(
          destinationTopicInfo.topicId,
          att.data.base64 || att.data.url || att.data.href || att.data.thumb || "",
          resolvedCaption
        );
      } else if (att.type === "video" && att.data) {
        sentMessage = await sendVideoToForum(
          destinationTopicInfo.topicId,
          att.data.base64 || att.data.url || att.data.href || "",
          resolvedCaption
        );
      } else {
        sentMessage = await sendForumMessage(destinationTopicInfo.topicId, `[File] ${resolvedCaption}`);
      }
    }
    return sentMessage;
  }

  return sendForumMessage(destinationTopicInfo.topicId, resolvedCaption);
}

// Tạo hoặc lấy topic Telegram cho nhóm Zalo (auto-bind theo tên nhóm)
async function ensureGroupTopic(session, userId, message) {
  const threadKey = threadKeyForZaloMessage(userId, message);

  // Đã có topic cho nhóm này → dùng lại
  const existing = getRelayTopicInfo(threadKey);
  if (existing) return { topicInfo: existing, isNew: false };

  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");

  const groupName = await resolveGroupName(session, message);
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

  const directThreadId = resolvedThreadIdForZaloMessage(message);
  const senderName =
    (message.isSelf
      ? message.data?.toName || message.data?.uidTo
      : message.data?.dName || message.data?.uidFrom) ||
    directThreadId ||
    "Zalo";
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
    threadId: directThreadId,
  };

  setRelayTopicInfo(threadKey, topicInfo);
  logBackend("direct_topic_auto_created", {
    threadKey,
    topicId: topicInfo.topicId,
    topicName,
    senderId: directThreadId || message.data?.uidFrom || null,
    senderName: message.data?.dName || null,
    userId: String(userId),
  });

  return { topicInfo, isNew: true };
}

async function recreateBoundTopic(session, userId, threadKey, previousTopicInfo, message) {
  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");

  const fallbackTopicName =
    previousTopicInfo?.topicName ||
    (message.type === ThreadType.Group
      ? `Nhóm: ${await resolveGroupName(session, userId, message)}`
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
      if (message?.isSelf) {
        logBackend("zalo_self_message_received", {
          userId: String(userId),
          threadId: message.threadId || null,
          resolvedThreadId: resolvedThreadIdForZaloMessage(message) || null,
          senderId: message.data?.uidFrom || null,
          recipientId: message.data?.uidTo || null,
          threadType: message.type ?? null,
        });
      }
      // If this message is sent by the logged-in Zalo account, check whether
      // it likely originated from a recent Telegram->Zalo send to avoid loops.
      if (message?.isSelf) {
        if (isLikelyLoop(session, message)) {
          logBackend("zalo_loop_detected_skip", {
            userId: String(userId),
            threadId: message.threadId || null,
            resolvedThreadId: resolvedThreadIdForZaloMessage(message) || null,
            senderId: message.data?.uidFrom || null,
            recipientId: message.data?.uidTo || null,
          });
          return;
        }
        logBackend("zalo_self_message_forwarding", {
          userId: String(userId),
          threadId: message.threadId || null,
          resolvedThreadId: resolvedThreadIdForZaloMessage(message) || null,
          senderId: message.data?.uidFrom || null,
          recipientId: message.data?.uidTo || null,
        });
      }
      if (!FORUM_CHAT_ID) {
        console.warn("TELEGRAM_FORUM_CHAT_ID is not configured; skipping Zalo relay.");
        return;
      }

      const threadKey = threadKeyForZaloMessage(userId, message);
      const normalizedThreadId = resolvedThreadIdForZaloMessage(message);
      const isGroup = message.type === ThreadType.Group;

      let destinationTopicInfo;
      let pendingBind = false;

      if (isGroup) {
        const boundTopicInfo = getRelayTopicInfo(threadKey);
        if (boundTopicInfo) refreshRelayTopicMetadata(threadKey, message, userId);
        const { topicInfo, isNew } = boundTopicInfo
          ? { topicInfo: boundTopicInfo, isNew: false }
            : await ensureGroupTopic(session, userId, message);
            destinationTopicInfo = boundTopicInfo
              ? await syncGroupTopicName(session, userId, message, topicInfo)
          : topicInfo;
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
      if (destinationTopicInfo?.topicId) {
        touchRelayTopicRecord(destinationTopicInfo.topicId, threadKey);
      }
      logBackend("zalo_message_relay_start", {
        userId: String(userId),
        threadKey,
        threadType: message.type ?? null,
        threadId: normalizedThreadId || message.threadId || null,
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
          destinationTopicInfo = await recreateBoundTopic(session, userId, threadKey, boundTopicInfo, message);
          if (message.type === ThreadType.Group) {
            destinationTopicInfo = await syncGroupTopicName(session, userId, message, destinationTopicInfo);
          }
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
          const { topicInfo: newGroupTopicInfo } = await ensureGroupTopic(session, userId, message);
          destinationTopicInfo = await syncGroupTopicName(session, userId, message, newGroupTopicInfo);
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
          threadId: normalizedThreadId || message.threadId,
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
  ensureSessionKeepAlive(session, userId);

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
    ensureSessionKeepAlive(existing, userId);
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
      recentOutgoing: [],
    };

    sessions.set(userId, session);
    const recovered = recoverRelayBindingsForUser(userId);
    saveRelayState();
    ensureSessionKeepAlive(session, userId);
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
      recentOutgoing: [],
    };

    sessions.set(userId, session);
    const recovered = recoverRelayBindingsForUser(userId);
    saveRelayState();
    await ensureRelayBridge(session, userId, chatId);

    if (latestCredentials) {
      saveCredentials(userId, latestCredentials);
    }

    await sendMenu(chatId, {
      intro:
        `Đăng nhập Zalo thành công (zca-js).\n` +
        `Credentials đã được lưu để tái sử dụng.\n` +
        `Bindings đã khôi phục: inbox ${recovered.recoveredInbox}, thread ${recovered.recoveredThreads}.`,
      session,
      userId,
    });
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

  await sendMessage(chatId, buildStatusSummary(session, userId));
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
  stopSessionKeepAlive(session);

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

  for (const [friendListKey, info] of relayFriendListTopics.entries()) {
    const belongsToUser =
      friendListKey === normalizedUserId ||
      friendListKey === `friend_list:${normalizedUserId}`;
    if (!belongsToUser) continue;
    if (info?.topicId) topicIdsToDelete.add(String(info.topicId));
    relayFriendListTopics.delete(friendListKey);
    removedThreads += 1;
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

function parseFriendsCommand(text) {
  const trimmed = (text || "").trim();
  if (!trimmed.toLowerCase().startsWith("/friends")) return null;

  const rest = trimmed.slice(8).trim();
  if (!rest) {
    return { page: 0, keyword: "" };
  }

  const page = Number(rest);
  if (Number.isFinite(page) && page >= 0) {
    return { page, keyword: "" };
  }

  return { page: 0, keyword: rest };
}

function parseFriendSearchCommand(text) {
  const trimmed = (text || "").trim();
  if (!trimmed.toLowerCase().startsWith("/friend")) return null;
  if (trimmed.toLowerCase().startsWith("/friends")) return null;

  const rest = trimmed.slice(7).trim();
  return rest || "";
}

function parseFilterCommand(text) {
  const trimmed = (text || "").trim();
  if (!trimmed.toLowerCase().startsWith("/filter")) return null;

  const rest = trimmed.slice(7).trim().toLowerCase();
  return {
    mode: rest === "name" ? "name" : "strict",
  };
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

  if (topicMapping.kind !== "inbox") {
    const normalizedTopicName = customTopicName?.slice(0, 128) || "";
    if (!normalizedTopicName) {
      await safeSendForumContextMessage(
        topicInfo,
        "Dùng /bind [newtopicname] trong topic này để gộp group hiện tại vào topic chung cùng tên đó."
      );
      return;
    }

    const currentTopicInfo = getRelayTopicInfo(topicMapping.threadKey);
    if (!currentTopicInfo?.topicId) {
      await safeSendForumContextMessage(topicInfo, "Topic hiện tại chưa có metadata relay hợp lệ để bind lại.");
      return;
    }

    const ownerUserId = String(currentTopicInfo.userId || topicMapping.userId || message?.from?.id || "");
    const existingSharedTopicInfo = findRelayThreadInfoByTopicName(ownerUserId, normalizedTopicName);
    const sharedTopicId = existingSharedTopicInfo?.topicId || null;

    if (sharedTopicId && String(sharedTopicId) === String(currentTopicInfo.topicId)) {
      await safeSendForumContextMessage(topicInfo, `Topic này đã ở trong topic chung ${normalizedTopicName} rồi.`);
      return;
    }

    const finalTopicId = sharedTopicId || (await tg("createForumTopic", {
      chat_id: FORUM_CHAT_ID,
      name: normalizedTopicName,
      icon_color: 0x6FB9F0,
    })).message_thread_id;

    const nextTopicInfo = {
      ...currentTopicInfo,
      topicId: finalTopicId,
      topicName: normalizedTopicName,
      kind: "group_shared",
    };

    setRelayTopicInfo(topicMapping.threadKey, nextTopicInfo);
    try {
      await backupRelayStateToTelegram();
    } catch (error) {
      logBackendError("bind_group_shared_backup_failed", error, {
        threadKey: topicMapping.threadKey,
        targetTopicId: finalTopicId,
      });
    }

    await sendForumMessage(finalTopicId, `🟢 Topic chung đã nhận thêm group này: ${normalizedTopicName}`);
    await safeSendForumContextMessage(topicInfo, `Đã bind group này vào topic chung ${normalizedTopicName}. Topic cũ sẽ bị xoá.`);

    if (String(currentTopicInfo.topicId) !== String(finalTopicId)) {
      try {
        await tg("deleteForumTopic", {
          chat_id: FORUM_CHAT_ID,
          message_thread_id: currentTopicInfo.topicId,
        });
      } catch (err) {
        console.error("Không thể xoá topic cũ sau khi gộp:", err);
      }
    }

    return;
  }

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

  const hasMedia = !!(message.photo || message.video || message.document);
  const friendsCommand = parseFriendsCommand(text);
  const friendSearchKeyword = parseFriendSearchCommand(text);
  const filterCommand = parseFilterCommand(text);
  if (friendsCommand) {
    if (friendsCommand.keyword) {
      await handleFriendSearchCommand(message?.from?.id, chatId, friendsCommand.keyword, message);
      return;
    }
    await handleFriendListCommand(message?.from?.id, chatId, friendsCommand.page, message);
    return;
  }

  if (text.startsWith("/friend") && !text.startsWith("/friends")) {
    await handleFriendSearchCommand(message?.from?.id, chatId, friendSearchKeyword, message);
    return;
  }

  if (text.startsWith("/filter")) {
    const result = await cleanupDuplicateRelayTopics(filterCommand?.mode || "strict");
    await sendForumMessage(
      topicId,
      `🧹 /filter (${result.mode}) hoàn tất.\nMappings đã xoá: ${result.removedMappings}\nForum topics đã xoá: ${result.deletedTelegramTopics}`
    );
    return;
  }

  if (topicMapping.kind === "friend_list") {
    if (text || hasMedia) {
      await sendForumMessage(topicId, "Dùng các nút trong Friend List topic để chọn bạn bè hoặc gõ /friends để tải lại danh sách.");
    }
    return;
  }

  if (text.startsWith("/menu")) {
    await handleHelp(chatId);
    return;
  }

  if (text.startsWith("/bind")) {
    await handleForumBindCommand(message, topicMapping, { topicId });
    return;
  }

  // Khi không có text lẫn media thì bỏ qua
  if (!text && !hasMedia) return;
  if (text && text.startsWith("/")) return;

  if (topicMapping.kind === "inbox" && !text.startsWith("/bind")) {
    await sendForumMessage(topicId, "Reply /bind vào tin nhắn Zalo tương ứng để tạo topic riêng cho người gửi này.");
    return;
  }

  const targetThreadKey = resolveTelegramForumTargetThreadKey(message, topicMapping);
  const topicInfo = targetThreadKey ? getRelayTopicInfo(targetThreadKey) : null;
  if (!topicInfo) {
    logBackend("telegram_to_zalo_missing_topic_info", {
      topicId,
      topicMapping,
      ...relayStateCounts(),
    });
    await sendForumMessage(topicId, "Topic này thiếu metadata liên kết Zalo. Hãy bind lại từ topic gốc hoặc reply vào tin nhắn đã relay.");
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

  logBackend("telegram_forum_forward_target_resolved", {
    topicId,
    messageId: message?.message_id || null,
    topicKind: topicMapping.kind,
    threadKey: topicMapping.threadKey,
    targetThreadKey,
    zaloThreadId,
    zaloThreadType,
    replyMessageId: message?.reply_to_message?.message_id || null,
    hasMedia: !!(message.photo || message.video || message.document),
    textLength: text.length,
  });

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
        await sendToZalo(session, msgPayload, zaloThreadId, zaloThreadType);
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
      await sendToZalo(session, { msg: text }, zaloThreadId, zaloThreadType);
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
  await sendMenu(chatId);
}

async function handleCallbackQuery(query) {
  const chatId = query?.message?.chat?.id;
  const userId = query?.from?.id;
  const data = query?.data || "";
  const sourceTopicId = query?.message?.message_thread_id || null;

  await tg("answerCallbackQuery", { callback_query_id: query.id }).catch(() => {});

  if (!chatId || !userId) return;

  if (data === "cmd_friends") {
    return handleFriendListCommand(userId, chatId, 0, query?.message || null);
  }

  if (data === "cmd_menu") {
    return sendMenu(chatId, { session: sessions.get(userId) || null, userId });
  }

  if (data.startsWith("friend_page:") || data.startsWith("friend_refresh:")) {
    const parts = data.split(":");
    const ownerId = parts[1] || "";
    const page = Number(parts[2] || 0);
    if (String(userId) !== ownerId) {
      return sendMessage(chatId, "Nút này không thuộc về tài khoản của bạn.");
    }

    try {
      const session = await ensureSession(userId, chatId);
      if (!session) return;
      const friends = await fetchAllFriends(session);
      const text = buildFriendListText(friends, page);
      const keyboard = {
        inline_keyboard: buildFriendListKeyboard(userId, friends, page),
      };
      await editMessageText(chatId, query.message.message_id, text, { reply_markup: keyboard });
    } catch (error) {
      logBackendError("friend_list_page_update_failed", error, { userId: String(userId), page, data });
      await sendMessage(chatId, `Không thể tải lại Friend List: ${error?.message || error}`);
    }
    return;
  }

  if (data.startsWith("friend_open:")) {
    const parts = data.split(":");
    const ownerId = parts[1] || "";
    const friendId = parts.slice(2).join(":");
    if (String(userId) !== ownerId) {
      return sendMessage(chatId, "Nút này không thuộc về tài khoản của bạn.");
    }

    try {
      const session = await ensureSession(userId, chatId);
      if (!session) return;
      const friends = await fetchAllFriends(session);
      const friend = friends.find((item) => String(item.userId) === String(friendId));
      if (!friend) {
        await sendMessage(chatId, "Không tìm thấy bạn bè này trong danh sách hiện tại.");
        return;
      }

      const { topicInfo, isNew } = await ensureFriendTopic(userId, friend);
      const topicMessage = isNew
        ? `🟢 Đã tạo topic chat cho ${friendDisplayName(friend)}. Từ giờ nhắn trong topic này để gửi sang Zalo.`
        : `🔁 Đã mở lại topic chat của ${friendDisplayName(friend)}. Bạn có thể tiếp tục nhắn trong topic này.`;

      await sendForumMessage(topicInfo.topicId, topicMessage);
      if (sourceTopicId && sourceTopicId !== topicInfo.topicId) {
        await sendForumMessage(sourceTopicId, `Đã mở topic riêng cho ${friendDisplayName(friend)}.`);
      }
    } catch (error) {
      logBackendError("friend_topic_open_failed", error, { userId: String(userId), friendId, data });
      await sendMessage(chatId, `Không thể mở topic cho bạn bè này: ${error?.message || error}`);
    }
    return;
  }

  if (data === "cmd_login") return handleLogin(userId, chatId);
  if (data === "cmd_status") return handleStatus(userId, chatId);
  if (data === "cmd_menu") return sendMenu(chatId, { session: sessions.get(userId) || null, userId });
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
    return sendMessage(chatId, buildBotInfoSummary());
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
      logBackend("telegram_message_route_to_forum_topic", {
        chatId,
        userId,
        messageId: message?.message_id || null,
        topicId: message?.message_thread_id,
        hasText: !!text,
        hasMedia: !!(message.photo || message.video || message.document),
      });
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
    if (text.startsWith("/friends")) {
      const friendsCommand = parseFriendsCommand(text);
      if (friendsCommand?.keyword) {
        return handleFriendSearchCommand(userId, chatId, friendsCommand.keyword, message);
      }
      return handleFriendListCommand(userId, chatId, friendsCommand?.page || 0, message);
    }
  }

  // Global commands
  if (text.startsWith("/help") || text.startsWith("/start") || text.startsWith("/menu")) return handleHelp(chatId);
  if (text.startsWith("/login")) return handleLogin(userId, chatId);
  if (text.startsWith("/status")) return handleStatus(userId, chatId);
  if (text.startsWith("/logout")) return handleLogout(userId, chatId);
  if (text.startsWith("/friends")) {
    const friendsCommand = parseFriendsCommand(text);
    if (friendsCommand?.keyword) {
      return handleFriendSearchCommand(userId, chatId, friendsCommand.keyword);
    }
    return handleFriendListCommand(userId, chatId, friendsCommand?.page || 0);
  }
  if (text.startsWith("/friend") && !text.startsWith("/friends")) {
    const keyword = parseFriendSearchCommand(text);
    return handleFriendSearchCommand(userId, chatId, keyword);
  }
  if (text.startsWith("/filter")) {
    const options = parseFilterCommand(text);
    const result = await cleanupDuplicateRelayTopics(options?.mode || "strict");
    return sendMessage(
      chatId,
      `🧹 /filter (${result.mode}) hoàn tất.\nMappings đã xoá: ${result.removedMappings}\nForum topics đã xoá: ${result.deletedTelegramTopics}`
    );
  }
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