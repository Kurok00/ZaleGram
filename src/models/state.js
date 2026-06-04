import fs from "node:fs";
import { logBackend, logBackendError } from "../utils/logger.js";
import {
  TELEGRAM_BOT_TOKEN,
  FORUM_CHAT_ID,
  TELEGRAM_STATE_BACKUP_TOPIC_ID,
} from "../config/env.js";
import {
  RELAY_STATE_PATH,
  RELAY_STATE_BACKUP_FILE_NAME,
  RELAY_STATE_BACKUP_CAPTION,
  CREDENTIALS_DIR,
  credentialsPathOf,
} from "../config/paths.js";

// --- State Maps ---
const sessions = new Map();
const loginInProgress = new Set();
const relayInboxTopics = new Map();
const relayFriendListTopics = new Map();
const relayThreadTopics = new Map();
const relayTopicThreads = new Map();
const relayTopicAvatarRecords = new Map();
const relayMessageIndex = new Map();
const groupNameCache = new Map();
const sharedTopicBindings = new Map(); // key: "userId:topicName" → { topicId, topicName, threadKey }

let relayStateBackupTimer = null;
let relayStateBackupInProgress = false;
let relayStateBackupQueued = false;

// --- Getters ---
export function getSessions() { return sessions; }
export function getSessionByUserId(userId) {
  return sessions.get(Number(userId)) || sessions.get(String(userId)) || null;
}
export function getLoginInProgress() { return loginInProgress; }
export function getRelayInboxTopics() { return relayInboxTopics; }
export function getRelayFriendListTopics() { return relayFriendListTopics; }
export function getRelayThreadTopics() { return relayThreadTopics; }
export function getRelayTopicThreads() { return relayTopicThreads; }
export function getRelayTopicAvatarRecords() { return relayTopicAvatarRecords; }
export function getRelayMessageIndex() { return relayMessageIndex; }
export function getGroupNameCache() { return groupNameCache; }
export function getSharedTopicBindings() { return sharedTopicBindings; }

export function findSharedTopicBinding(userId, topicName) {
  const key = `${String(userId)}:${String(topicName)}`;
  const found = sharedTopicBindings.get(key) || null;
  logBackend("findSharedTopicBinding", { userId, topicName, found: !!found });
  return found;
}

export function setSharedTopicBinding(userId, topicName, binding) {
  const key = `${String(userId)}:${String(topicName)}`;
  sharedTopicBindings.set(key, binding);
  logBackend("setSharedTopicBinding", { userId, topicName, topicId: binding?.topicId });
  saveRelayState();
}

// --- Relay State Counts ---
export function relayStateCounts() {
  const counts = {
    inboxes: relayInboxTopics.size,
    friendLists: relayFriendListTopics.size,
    threads: relayThreadTopics.size,
    topicMappings: relayTopicThreads.size,
    topicAvatars: relayTopicAvatarRecords.size,
    messageIndexes: relayMessageIndex.size,
  };
  logBackend("relayStateCounts", counts);
  return counts;
}

// --- Avatar Records ---
export function getRelayTopicAvatarRecord(topicId) {
  const found = relayTopicAvatarRecords.get(String(topicId)) || null;
  logBackend("getRelayTopicAvatarRecord", { topicId, found: !!found });
  return found;
}

export function setRelayTopicAvatarRecord(topicId, record) {
  const key = String(topicId);
  relayTopicAvatarRecords.set(key, {
    topicId: key,
    ...record,
  });
  logBackend("setRelayTopicAvatarRecord", { topicId });
  saveRelayState();
}

export function deleteRelayTopicAvatarRecord(topicId) {
  relayTopicAvatarRecords.delete(String(topicId));
  logBackend("deleteRelayTopicAvatarRecord", { topicId });
  saveRelayState();
}

// --- Relay Topic CRUD ---
export function getRelayTopicInfo(threadKey) {
  const found = relayThreadTopics.get(threadKey) || null;
  logBackend("getRelayTopicInfo", { threadKey, found: !!found, topicId: found?.topicId ?? null });
  return found;
}

export function ensureRelayTopicRecord(topicId, base = {}) {
  logBackend("ensureRelayTopicRecord", { topicId, kind: base.kind, hasThreadKey: !!base.threadKey });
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

export function touchRelayTopicRecord(topicId, threadKey) {
  logBackend("touchRelayTopicRecord", { topicId, threadKey });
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

export function getInboxTopicInfo(userId) {
  const found = relayInboxTopics.get(String(userId)) || null;
  logBackend("getInboxTopicInfo", { userId, found: !!found, topicId: found?.topicId ?? null });
  return found;
}

export function getFriendListTopicInfo(userId) {
  const found = relayFriendListTopics.get(String(userId)) || null;
  logBackend("getFriendListTopicInfo", { userId, found: !!found, topicId: found?.topicId ?? null });
  return found;
}

export function findRelayThreadInfoByTopicName(userId, topicName) {
  logBackend("findRelayThreadInfoByTopicName", { userId, topicName });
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

export function getTopicMapping(topicId) {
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

export function setRelayTopicInfo(threadKey, topicInfo) {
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

export function deleteRelayTopicInfo(threadKey, reason) {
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
  if (topicInfo.topicId) deleteRelayTopicAvatarRecord(topicInfo.topicId);
  saveRelayState();
}

// --- Inbox Topics ---
export function setInboxTopicInfo(userId, topicInfo) {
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

export function deleteInboxTopicInfo(userId, reason) {
  const topicInfo = relayInboxTopics.get(String(userId));
  if (!topicInfo) return;

  relayInboxTopics.delete(String(userId));
  if (topicInfo.topicId) relayTopicThreads.delete(String(topicInfo.topicId));
  if (topicInfo.topicId) deleteRelayTopicAvatarRecord(topicInfo.topicId);
  logBackend("inbox_topic_deleted", {
    reason,
    userId: String(userId),
    topicId: topicInfo.topicId ?? null,
  });
  saveRelayState();
}

// --- Friend List Topics ---
export function setFriendListTopicInfo(userId, topicInfo) {
  const normalizedUserId = String(userId);
  relayFriendListTopics.set(normalizedUserId, topicInfo);
  relayTopicThreads.set(String(topicInfo.topicId), {
    kind: "friend_list",
    userId: normalizedUserId,
    threadKey: `friend_list:${normalizedUserId}`,
  });
  logBackend("friend_list_topic_set", {
    userId: normalizedUserId,
    topicId: topicInfo.topicId,
    topicName: topicInfo.topicName || null,
  });
  saveRelayState();
}

export function deleteFriendListTopicInfo(userId, reason) {
  const normalizedUserId = String(userId);
  const topicInfo = relayFriendListTopics.get(normalizedUserId);
  if (!topicInfo) return;
  const threadKey = `friend_list:${normalizedUserId}`;

  relayFriendListTopics.delete(normalizedUserId);
  relayThreadTopics.delete(threadKey);
  if (topicInfo.topicId) relayTopicThreads.delete(String(topicInfo.topicId));
  if (topicInfo.topicId) deleteRelayTopicAvatarRecord(topicInfo.topicId);
  logBackend("friend_list_topic_deleted", {
    reason,
    userId: normalizedUserId,
    topicId: topicInfo.topicId ?? null,
  });
  saveRelayState();
}

// --- Message Index ---
export function setRelayMessageIndex(messageId, info) {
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

export function deleteRelayMessageIndex(messageId) {
  relayMessageIndex.delete(String(messageId));
  logBackend("relay_message_index_deleted", { messageId: String(messageId) });
  saveRelayState();
}

// --- Apply / Serialize ---
export function applyRelayState(parsed) {
  try {
    const inboxes = parsed?.inboxes || {};
    const friendLists = parsed?.friendLists || {};
    const threads = parsed?.threads || {};
    const messages = parsed?.messages || {};
    const topicAvatars = parsed?.topicAvatars || {};
    const sharedBindings = parsed?.sharedTopicBindings || {};

    logBackend("relay_state_apply_start", {
      inboxKeys: Object.keys(inboxes),
      friendListKeys: Object.keys(friendLists),
      threadKeys: Object.keys(threads),
      avatarKeys: Object.keys(topicAvatars),
      messageCount: Object.keys(messages).length,
      sharedBindingCount: Object.keys(sharedBindings).length,
    });

    relayInboxTopics.clear();
    relayFriendListTopics.clear();
    relayThreadTopics.clear();
    relayTopicThreads.clear();
    relayTopicAvatarRecords.clear();
    relayMessageIndex.clear();
    sharedTopicBindings.clear();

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

    for (const [topicId, info] of Object.entries(topicAvatars)) {
      if (!topicId || !info) continue;
      relayTopicAvatarRecords.set(String(topicId), {
        topicId: String(topicId),
        source: info.source || null,
        messageId: info.messageId ?? null,
        updatedAt: info.updatedAt ?? null,
        threadKey: info.threadKey || null,
        kind: info.kind || null,
        label: info.label || null,
      });
    }

    for (const [key, info] of Object.entries(sharedBindings)) {
      if (!key || !info) continue;
      sharedTopicBindings.set(key, info);
    }

    logBackend("relay_state_applied", relayStateCounts());
    return true;
  } catch (error) {
    logBackendError("relay_state_apply_failed", error);
    return false;
  }
}

export function serializeRelayState() {
  logBackend("serializeRelayState_start", relayStateCounts());
  const inboxes = {};
  const friendLists = {};
  const threads = {};
  const topicAvatars = {};
  const messages = {};
  const sharedTopicBindingsObj = {};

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

  for (const [topicId, info] of relayTopicAvatarRecords.entries()) {
    topicAvatars[topicId] = info;
  }

  for (const [key, info] of sharedTopicBindings.entries()) {
    sharedTopicBindingsObj[key] = info;
  }

  logBackend("serializeRelayState_done", { serializable: true });
  return { inboxes, friendLists, threads, topicAvatars, messages, sharedTopicBindings: sharedTopicBindingsObj };
}

// --- Disk Persistence ---
export function loadRelayStateFromDisk() {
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

export function saveRelayState() {
  fs.writeFileSync(RELAY_STATE_PATH, JSON.stringify(serializeRelayState(), null, 2), "utf8");
  logBackend("relay_state_saved_disk", relayStateCounts());
  scheduleRelayStateBackup();
}

// --- Credentials ---
export function saveCredentials(userId, credentials) {
  logBackend("saveCredentials", { userId, hasCookie: !!credentials?.cookie, hasImei: !!credentials?.imei });
  fs.writeFileSync(credentialsPathOf(userId), JSON.stringify(credentials, null, 2), "utf8");
}

export function loadCredentials(userId) {
  const p = credentialsPathOf(userId);
  if (!fs.existsSync(p)) { logBackend("loadCredentials_missing", { userId, path: p }); return null; }
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!parsed?.imei || !parsed?.userAgent || !parsed?.cookie) {
      logBackend("loadCredentials_invalid", { userId, missing: { imei: !parsed?.imei, userAgent: !parsed?.userAgent, cookie: !parsed?.cookie } });
      return null;
    }
    logBackend("loadCredentials_success", { userId });
    return parsed;
  } catch (err) {
    logBackendError("loadCredentials_parse_error", err, { userId });
    return null;
  }
}

export function deleteCredentials(userId) {
  const p = credentialsPathOf(userId);
  if (fs.existsSync(p)) {
    fs.unlinkSync(p);
    logBackend("deleteCredentials", { userId });
  } else {
    logBackend("deleteCredentials_skipped", { userId, reason: "not_found" });
  }
}

// --- Telegram Backup ---
export function scheduleRelayStateBackup() {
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

// Import telegram service lazily to avoid circular dependency
let _tg = null;
let _sendDocument = null;
async function getTg() {
  if (!_tg) {
    const mod = await import("../services/telegram.js");
    _tg = mod.tg;
    _sendDocument = mod.sendDocument;
  }
  return { tg: _tg, sendDocument: _sendDocument };
}

export async function backupRelayStateToTelegram() {
  if (!FORUM_CHAT_ID) return null;

  if (relayStateBackupInProgress) {
    relayStateBackupQueued = true;
    return null;
  }

  relayStateBackupInProgress = true;
  try {
    // Don't overwrite a valid pinned backup with empty state
    const counts = relayStateCounts();
    if (counts.inboxes === 0 && counts.threads === 0 && counts.topicMappings === 0) {
      logBackend("relay_state_backup_skipped_empty", counts);
      return null;
    }

    const { tg: tgFn, sendDocument } = await getTg();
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
        await tgFn("pinChatMessage", {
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

export async function downloadTelegramFileById(fileId) {
  const { tg: tgFn } = await getTg();
  const fileInfo = await tgFn("getFile", { file_id: fileId });
  if (!fileInfo?.file_path) return null;

  const fetch = (await import("node-fetch")).default;
  const url = `https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${fileInfo.file_path}`;
  for (let i = 1; i <= 3; i++) {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        throw new Error(`Failed to download Telegram file: HTTP ${res.status}`);
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (i < 3) {
        logBackend("relay_file_download_retry", { attempt: i, fileId });
        await new Promise((r) => setTimeout(r, 1000 * i));
      } else {
        throw err;
      }
    }
  }
  return null;
}

export async function restoreRelayStateFromTelegramBackup() {
  if (!FORUM_CHAT_ID) return false;

  const { tg: tgFn } = await getTg();
  const chat = await tgFn("getChat", { chat_id: FORUM_CHAT_ID });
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

// --- Recover Relay Bindings ---
export function recoverRelayBindingsForUser(userId) {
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

// --- Initialize Relay State ---
async function restoreWithRetry(attempts = 3, delayMs = 2000) {
  for (let i = 1; i <= attempts; i++) {
    try {
      const result = await restoreRelayStateFromTelegramBackup();
      return result;
    } catch (err) {
      if (i < attempts) {
        logBackend("relay_state_restore_retry", { attempt: i, maxAttempts: attempts, delayMs });
        await new Promise((r) => setTimeout(r, delayMs * i));
      } else {
        throw err;
      }
    }
  }
  return false;
}

export async function initializeRelayState() {
  if (loadRelayStateFromDisk()) {
    scheduleRelayStateBackup();
  } else {
    try {
      const restored = await restoreWithRetry(3, 2000);
      if (!restored) {
        logBackend("relay_state_restore_not_found", { forumChatId: FORUM_CHAT_ID });
      } else {
        scheduleRelayStateBackup();
      }
    } catch (error) {
      logBackendError("relay_state_restore_failed", error);
    }
  }

  await autoRestoreSessions();
}

// --- Auto Restore Sessions ---
export async function autoRestoreSessions() {
  if (!fs.existsSync(CREDENTIALS_DIR)) {
    logBackend("auto_restore_sessions_skipped", { reason: "no_credentials_dir" });
    return;
  }

  const { ensureSessionKeepAlive } = await import("../features/keepalive.js");
  const { ensureRelayBridge } = await import("../services/relay.js");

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
      const { makeZalo } = await import("../services/zalo.js");
      const zalo = await makeZalo();
      const api = await zalo.login(credentials);
      const session = {
        api,
        createdAt: new Date().toISOString(),
        credentials,
        telegramChatId: FORUM_CHAT_ID,
        relayListenerStarted: false,
        recentOutgoing: [],
      };
      sessions.set(userId, session);
      recoverRelayBindingsForUser(userId);
      relayBindingsRecovered = true;
      ensureSessionKeepAlive(session, userId);
      await ensureRelayBridge(session, userId, null);
      logBackend("auto_restore_session_success", { userId });

      if (FORUM_CHAT_ID) {
        try {
          const { sendMessage } = await import("../services/telegram.js");
          await sendMessage(FORUM_CHAT_ID, `✅ Đã tự động khôi phục phiên Zalo cho user ${userId}. Relay bridge đang chạy.`);
        } catch (_) {}
      }
    } catch (err) {
      logBackendError("auto_restore_session_failed", err, { userId });
      deleteCredentials(userId);
      if (FORUM_CHAT_ID) {
        try {
          const { sendMessage } = await import("../services/telegram.js");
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

export function clearRelayStateBackupTimer() {
  if (relayStateBackupTimer) {
    clearTimeout(relayStateBackupTimer);
    relayStateBackupTimer = null;
  }
}
