import { logBackend, logBackendError } from "../utils/logger.js";
import { normalizeSearchText } from "../utils/helpers.js";
import {
  getSessions,
  getSessionByUserId,
  getLoginInProgress,
  getRelayInboxTopics,
  getRelayFriendListTopics,
  getRelayThreadTopics,
  getRelayTopicThreads,
  getRelayMessageIndex,
  setRelayTopicInfo,
  setInboxTopicInfo,
  setFriendListTopicInfo,
  deleteRelayTopicInfo,
  setRelayMessageIndex,
  deleteRelayMessageIndex,
  saveRelayState,
  loadCredentials,
  saveCredentials,
  deleteCredentials,
  recoverRelayBindingsForUser,
  getSharedTopicBindings,
  setSharedTopicBinding,
} from "../models/state.js";
import { sendMessage, sendForumMessage, tg, sendPhoto } from "../services/telegram.js";
import { makeZalo, sendToZalo } from "../services/zalo.js";
import {
  ensureRelayBridge,
  threadKeyForFriendList,
  threadKeyForFriend,
} from "../services/relay.js";
import { ensureSessionKeepAlive, stopSessionKeepAlive } from "../features/keepalive.js";
import { FORUM_CHAT_ID, LOGIN_DEDUP_WINDOW_MS } from "../config/env.js";
import { ThreadType } from "zca-js";

// --- Command Parsers ---
export function parseBindCommand(text) {
  const trimmed = (text || "").trim();
  if (!trimmed.toLowerCase().startsWith("/bind")) return null;
  const rest = trimmed.slice(5).trim();
  return rest || null;
}

export function parseFriendsCommand(text) {
  const trimmed = (text || "").trim();
  if (!trimmed.toLowerCase().startsWith("/friends")) return null;
  const rest = trimmed.slice(8).trim();
  if (!rest) return { page: 0, keyword: "" };
  const page = Number(rest);
  if (Number.isFinite(page) && page >= 0) return { page, keyword: "" };
  return { page: 0, keyword: rest };
}

export function parseFriendSearchCommand(text) {
  const trimmed = (text || "").trim();
  if (!trimmed.toLowerCase().startsWith("/friend")) return null;
  if (trimmed.toLowerCase().startsWith("/friends")) return null;
  const rest = trimmed.slice(7).trim();
  return rest || "";
}

export function parseUnbindCommand(text) {
  const trimmed = (text || "").trim();
  if (!trimmed.toLowerCase().startsWith("/unbind")) return null;
  const rest = trimmed.slice(7).trim().toLowerCase();
  return { all: rest === "all" };
}

export function parseFilterCommand(text) {
  const trimmed = (text || "").trim();
  if (!trimmed.toLowerCase().startsWith("/filter")) return null;
  const rest = trimmed.slice(7).trim().toLowerCase();
  return { mode: rest === "name" ? "name" : "strict" };
}

// --- Login ---
const loginStartedAt = new Map();

export async function handleLogin(userId, chatId) {
  const sessions = getSessions();
  const loginInProgress = getLoginInProgress();

  if (loginInProgress.has(userId)) {
    await sendMessage(chatId, "Bạn đang có phiên /login chạy dở. Vui lòng đợi hoàn tất.");
    return;
  }

  const lastStart = loginStartedAt.get(userId);
  if (lastStart && Date.now() - lastStart < LOGIN_DEDUP_WINDOW_MS) {
    await sendMessage(chatId, "Bạn đang có phiên /login chạy dở. Vui lòng đợi hoàn tất.");
    return;
  }
  loginStartedAt.set(userId, Date.now());
  loginInProgress.add(userId);

  try {
    const { ensureSession } = await import("./messages.js");
    const existingSession = await ensureSession(userId, chatId);
    if (existingSession) {
      await sendMessage(chatId, "Bạn đã đăng nhập sẵn. Dùng /status để kiểm tra.");
      return;
    }

    await sendMessage(chatId, "Bắt đầu tạo QR đăng nhập Zalo...");

    const { LoginQRCallbackEventType } = await import("zca-js");
    const zalo = await makeZalo();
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

    // Start avatar auto-sync in background
    try {
      const { startAvatarAutoSync } = await import("../features/avatar.js");
      startAvatarAutoSync(session, userId);
    } catch (err) {
      logBackendError("login_start_avatar_auto_sync_failed", err);
    }

    // Auto-validate & repair topics
    let validationNote = "";
    try {
      const { validateAndRepairTopics } = await import("../features/validator.js");
      const report = await validateAndRepairTopics(userId, chatId);
      const parts = [];
      if (report.fixed.recreated > 0) parts.push(`recreate ${report.fixed.recreated} topic`);
      if (report.fixed.renamed > 0) parts.push(`rename ${report.fixed.renamed} topic`);
      if (report.fixed.orphanedThreadKeys > 0) parts.push(`clean ${report.fixed.orphanedThreadKeys} threadKeys`);
      if (report.fixed.orphanedMessageIndex > 0) parts.push(`clean ${report.fixed.orphanedMessageIndex} messageIndex`);
      if (report.fixed.unbindSingleShared > 0) parts.push(`unbind ${report.fixed.unbindSingleShared} topic`);
      if (parts.length > 0 || report.errors > 0) {
        const intro = report.errors > 0 ? `⚠️ Tìm thấy ${report.errors} lỗi. ` : "✅ ";
        validationNote = `\n🔧 Đã kiểm tra ${report.checked} topic.\n${intro}${parts.join(", ") || "không có lỗi"}.`;
      }
    } catch (err) {
      logBackendError("login_auto_validate_failed", err);
    }

    if (latestCredentials) {
      saveCredentials(userId, latestCredentials);
    }

    const { sendMenu } = await import("./messages.js");
    await sendMenu(chatId, {
      intro:
        `Đăng nhập Zalo thành công (zca-js).\n` +
        `Credentials đã được lưu để tái sử dụng.\n` +
        `Bindings đã khôi phục: inbox ${recovered.recoveredInbox}, thread ${recovered.recoveredThreads}.${validationNote}`,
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

// --- Status ---
export async function handleStatus(userId, chatId) {
  logBackend("handleStatus", { userId, chatId });
  const { ensureSession } = await import("./messages.js");
  const sessions = getSessions();
  const session = (await ensureSession(userId, chatId)) || sessions.get(userId);
  if (!session) {
    await sendMessage(chatId, "Bạn chưa đăng nhập. Dùng /login để đăng nhập bằng QR.");
    return;
  }
  const { buildStatusSummary } = await import("./messages.js");
  await sendMessage(chatId, buildStatusSummary(session, userId));
}

// --- Logout ---
export async function handleLogout(userId, chatId) {
  const normalizedUserId = String(userId);
  const sessions = getSessions();
  const session = sessions.get(userId);
  if (session?.api?.listener?.stop) {
    try { session.api.listener.stop(); } catch {}
  }
  stopSessionKeepAlive(session);

  const topicIdsToDelete = new Set();
  let removedInbox = 0;
  let removedThreads = 0;
  let removedMessageIndexes = 0;

  const relayInboxTopics = getRelayInboxTopics();
  const relayFriendListTopics = getRelayFriendListTopics();
  const relayThreadTopics = getRelayThreadTopics();
  const relayMessageIndex = getRelayMessageIndex();
  const relayTopicThreads = getRelayTopicThreads();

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

  // Stop avatar auto-sync
  try {
    const { stopAvatarAutoSync } = await import("../features/avatar.js");
    stopAvatarAutoSync(session, userId);
  } catch {}

  sessions.delete(userId);

  // Clean up shared topic bindings for this user
  const sharedBindings = getSharedTopicBindings();
  for (const [key, info] of sharedBindings.entries()) {
    if (key.startsWith(`${normalizedUserId}:`)) {
      sharedBindings.delete(key);
    }
  }

  logBackend("logout_cleanup_done", {
    userId: normalizedUserId,
    removedInbox,
    removedThreads,
    removedMessageIndexes,
    deletedTopics: topicIdsToDelete.size,
  });
  saveRelayState();
  deleteCredentials(userId);
  await   sendMessage(
    chatId,
    "Đã logout và xóa credentials đã lưu.\n" +
    `Đã xóa ${topicIdsToDelete.size} topic Telegram đã bind của tài khoản này.`
  );
}

// --- Unbind ---
export async function unbindSingleSharedTopic({ sharedTopicId, sharedTopicName, ownerUserId, bindingKey, chatId }) {
  const relayThreadTopics = getRelayThreadTopics();
  const affectedKeys = [];
  for (const [threadKey, info] of relayThreadTopics) {
    if (info.topicName === sharedTopicName && info.kind === "group_shared" && String(info.topicId) === String(sharedTopicId)) {
      affectedKeys.push(threadKey);
    }
  }

  let created = 0;
  for (const threadKey of affectedKeys) {
    const info = relayThreadTopics.get(threadKey);
    if (!info) continue;
    try {
      const originalName = info?.topicName || threadKey;
      const newTopic = await tg("createForumTopic", {
        chat_id: FORUM_CHAT_ID,
        name: originalName.slice(0, 128),
        icon_color: 0x6FB9F0,
      });
      deleteRelayTopicInfo(threadKey, "unbind");
      setRelayTopicInfo(threadKey, {
        ...info,
        topicId: newTopic.message_thread_id,
        topicName: originalName.slice(0, 128),
        kind: "topic",
      });
      created++;
    } catch (err) {
      logBackendError("unbind_create_topic_failed", err, { threadKey });
    }
  }

  if (bindingKey) getSharedTopicBindings().delete(bindingKey);

  try {
    await tg("deleteForumTopic", {
      chat_id: FORUM_CHAT_ID,
      message_thread_id: Number(sharedTopicId),
    });
  } catch (err) {
    logBackendError("unbind_delete_shared_topic_failed", err, { topicId: sharedTopicId });
  }

  return { created, name: sharedTopicName };
}

export async function handleUnbindCommand({ userId, topicId, chatId, topicName, ownerUserId }) {
  logBackend("handleUnbindCommand", { userId, topicId, chatId, topicName, ownerUserId });
  const sharedBindings = getSharedTopicBindings();

  // Unbind a single shared topic
  if (topicId) {
    const bindingKey = `${ownerUserId}:${topicName}`;
    const binding = sharedBindings.get(bindingKey);
    if (!binding) {
      await sendMessage(chatId, "Không tìm thấy shared topic này trong bindings.", { message_thread_id: topicId });
      return;
    }
    const result = await unbindSingleSharedTopic({
      sharedTopicId: topicId,
      sharedTopicName: topicName,
      ownerUserId,
      bindingKey,
      chatId,
    });
    saveRelayState();
    await sendMessage(
      chatId,
      `✅ Đã unbind "${result.name}". Tạo ${result.created} topic riêng.`,
      { message_thread_id: topicId }
    );
    return;
  }

  // Unbind ALL shared topics for this user
  const results = [];

  // Try bindings first
  for (const [key, binding] of sharedBindings) {
    if (key.startsWith(`${ownerUserId}:`)) {
      const result = await unbindSingleSharedTopic({
        sharedTopicId: binding.topicId,
        sharedTopicName: binding.topicName,
        ownerUserId,
        bindingKey: key,
        chatId,
      });
      results.push(result);
    }
  }

  // Fallback: detect shared topics from relayTopicThreads (multi-threadKey) or relayThreadTopics kind
  if (results.length === 0) {
    const relayThreadTopics = getRelayThreadTopics();
    const relayTopicThreads = getRelayTopicThreads();
    const seen = new Set();

    // Collect candidate shared topic IDs
    for (const [topicId, record] of relayTopicThreads) {
      const uniqueKeys = new Set(record.threadKeys || []);
      if (uniqueKeys.size >= 2) {
        // Multiple groups point to the same topic => shared topic
        seen.add(String(topicId));
      }
    }

    // Also check relayThreadTopics for group_shared kind flag
    for (const [, info] of relayThreadTopics) {
      if (info.kind === "group_shared") {
        seen.add(String(info.topicId));
      }
    }

    // Deduplicate by topicName + topicId to avoid unbinding same shared topic twice
    const sharedTopics = new Map();
    for (const [threadKey, info] of relayThreadTopics) {
      if (info.topicId && seen.has(String(info.topicId))) {
        const key = `${info.topicName || ""}:${info.topicId}`;
        if (!sharedTopics.has(key)) {
          sharedTopics.set(key, { topicName: info.topicName, topicId: info.topicId });
        }
      }
    }

    for (const st of sharedTopics.values()) {
      const result = await unbindSingleSharedTopic({
        sharedTopicId: st.topicId,
        sharedTopicName: st.topicName,
        ownerUserId,
        bindingKey: null,
        chatId,
      });
      results.push(result);
    }
  }

  saveRelayState();
  const totalCreated = results.reduce((s, r) => s + r.created, 0);
  await sendMessage(
    chatId,
    results.length > 0
      ? `✅ Đã unbind tất cả shared topic (${results.length}). Tạo ${totalCreated} topic riêng.`
      : "Không có shared topic nào để unbind."
  );
}

// --- Refresh ---
export async function handleRefresh(userId, chatId) {
  logBackend("handleRefresh", { userId, chatId });
  const { validateAndRepairTopics } = await import("../features/validator.js");
  const report = await validateAndRepairTopics(userId, chatId);
  let text = `✅ /refresh hoàn tất.\nKiểm tra ${report.checked} topics.`;
  if (report.fixed.recreated > 0 || report.fixed.renamed > 0 || report.fixed.orphanedThreadKeys > 0 || report.fixed.orphanedMessageIndex > 0 || report.fixed.unbindSingleShared > 0) {
    const details = [];
    if (report.fixed.recreated > 0) details.push(`recreate ${report.fixed.recreated} topic`);
    if (report.fixed.renamed > 0) details.push(`rename ${report.fixed.renamed} topic`);
    if (report.fixed.orphanedThreadKeys > 0) details.push(`clean ${report.fixed.orphanedThreadKeys} threadKeys`);
    if (report.fixed.orphanedMessageIndex > 0) details.push(`clean ${report.fixed.orphanedMessageIndex} messageIndex`);
    if (report.fixed.unbindSingleShared > 0) details.push(`unbind ${report.fixed.unbindSingleShared} shared topic`);
    text += `\n🔧 Đã sửa: ${details.join(", ")}.`;
  } else {
    text += "\n✅ Không phát hiện lỗi.";
  }
  if (report.errors > 0) text += `\n⚠️ ${report.errors} lỗi xảy ra trong quá trình xử lý.`;
  await sendMessage(chatId, text);
}

// --- Cleanup ---
export async function handleCleanup(userId, chatId) {
  logBackend("handleCleanup", { userId, chatId });
  const { cleanupStaleTopics } = await import("../features/validator.js");
  const report = await cleanupStaleTopics(userId, chatId);
  let text = `🧹 /cleanup hoàn tất.\nKiểm tra ${report.checked} topics.`;
  if (report.deleted > 0) {
    text += `\n🗑️ Đã xoá state của ${report.deleted} topic không còn tồn tại trên Telegram.`;
  }
  if (report.stateCleaned > 0) {
    text += `\n🧹 Đã dọn ${report.stateCleaned} mục state rác.`;
  }
  if (report.deleted === 0 && report.stateCleaned === 0) {
    text += "\n✅ Không có topic rác nào cần dọn.";
  }
  if (report.errors > 0) text += `\n⚠️ ${report.errors} lỗi xảy ra trong quá trình xử lý.`;
  await sendMessage(chatId, text);
}

// --- Debug State ---
export function handleDebugState(chatId) {
  logBackend("handleDebugState", { chatId });
  const relayThreadTopics = getRelayThreadTopics();
  const relayTopicThreads = getRelayTopicThreads();
  const threadsCount = relayThreadTopics.size;
  const topicsCount = relayTopicThreads.size;
  const topicKeys = Array.from(relayTopicThreads.keys()).join(", ");

  tg("sendMessage", {
    chat_id: chatId,
    text: `Debug State:\n- Threads: ${threadsCount}\n- Topics: ${topicsCount}\n- Topic IDs: ${topicKeys}`
  }).catch(console.error);
}
