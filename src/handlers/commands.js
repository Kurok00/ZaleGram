import { logBackend } from "../utils/logger.js";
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

    const { sendMenu } = await import("./messages.js");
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

// --- Status ---
export async function handleStatus(userId, chatId) {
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
        const { logBackendError } = await import("../utils/logger.js");
        logBackendError("logout_delete_forum_topic_failed", error, {
          userId: normalizedUserId,
          topicId,
        });
      }
    }
  }

  sessions.delete(userId);

  // Clean up shared topic bindings for this user
  const { getSharedTopicBindings } = await import("../models/state.js");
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
  await sendMessage(
    chatId,
    "Đã logout và xóa credentials đã lưu.\n" +
    `Đã xóa ${topicIdsToDelete.size} topic Telegram đã bind của tài khoản này.`
  );
}

// --- Debug State ---
export function handleDebugState(chatId) {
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
