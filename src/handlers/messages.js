import { logBackend } from "../utils/logger.js";
import { FORUM_CHAT_ID } from "../config/env.js";
import {
  getSessions,
  getSessionByUserId,
  getRelayThreadTopics,
  getRelayInboxTopics,
  loadCredentials,
  saveCredentials,
  deleteCredentials,
  recoverRelayBindingsForUser,
  saveRelayState,
} from "../models/state.js";
import { sendMessage } from "../services/telegram.js";
import { makeZalo } from "../services/zalo.js";
import { ensureRelayBridge } from "../services/relay.js";
import { ensureSessionKeepAlive } from "../features/keepalive.js";
import { ThreadType } from "zca-js";

// --- UI Builders ---
export function buildStatusSummary(session, userId) {
  if (!session) {
    return "Bạn chưa đăng nhập Zalo.";
  }

  const normalizedUserId = String(userId);
  const relayThreadTopics = getRelayThreadTopics();
  const relayInboxTopics = getRelayInboxTopics();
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

export function buildBotInfoSummary() {
  return `Bot version: 1.0.0\nUptime: ${Math.floor(process.uptime())}s`;
}

export function buildMenuKeyboard() {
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

export function buildMenuText({ intro = "", session = null, userId = null } = {}) {
  const parts = [];
  if (intro) parts.push(intro.trim());
  parts.push("🤖 ZaleGram — Menu");
  parts.push(`📊 Status\n${buildStatusSummary(session, userId)}`);
  parts.push(`ℹ️ Info\n${buildBotInfoSummary()}`);
  parts.push(
    "Chọn lệnh bên dưới hoặc gõ trực tiếp:\n" +
      "/menu: mở menu lệnh.\n" +
      "/login: đăng nhập Zalo bằng QR.\n" +
      "/logout: đăng xuất Zalo.\n" +
      "/status: xem trạng thái phiên.\n" +
      "/refresh: kiểm tra & sửa lỗi tất cả topics.\n" +
      "/bind <name>: gộp group vào topic chung (dùng trong forum topic).\n" +
      "/unbind all: tách group khỏi shared topic.\n" +
      "/friends [keyword|page]: mở Friend List hoặc tìm bạn gần đúng theo từ khoá.\n" +
      "/friend <keyword>: tìm bạn theo từ khoá, ví dụ /friend vi.\n" +
      "/filter [name]: dọn mapping/topic trùng (mặc định strict).\n" +
      "/recover_topics: tạo lại các forum topic đã map.\n" +
      "/health: kiểm tra bot alive.\n" +
      "/info: thông tin phiên bản.\n" +
      "/debug_state: xem trạng thái internal."
  );
  return parts.join("\n\n");
}

export async function sendMenu(chatId, options = {}) {
  logBackend("sendMenu", { chatId, hasIntro: !!options.intro });
  await sendMessage(chatId, buildMenuText(options), { reply_markup: buildMenuKeyboard() });
}

// --- Ensure Session ---
export async function ensureSession(userId, chatId) {
  logBackend("ensureSession", { userId, chatId });
  const sessions = getSessions();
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
    const zalo = await makeZalo();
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

// --- Handle Help ---
export async function handleHelp(chatId) {
  await sendMenu(chatId);
}

// --- Top-level Telegram Message Router ---
export async function handleTelegramMessage(message) {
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

  // Forum chat: route into topic handler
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
      const { handleTelegramForumMessage } = await import("./forum.js");
      return handleTelegramForumMessage(message);
    }
    if (text.startsWith("/bind")) {
      logBackend("bind_command_general_topic_route", {
        chatId,
        messageId: message?.message_id || null,
        replyMessageId: message?.reply_to_message?.message_id || null,
      });
      const { handleForumBindCommand } = await import("./forum.js");
      return handleForumBindCommand(
        message,
        { kind: "inbox", userId: String(userId) },
        { topicId: null, chatId }
      );
    }
    if (text.startsWith("/friends")) {
      const { parseFriendsCommand } = await import("./commands.js");
      const { handleFriendSearchCommand, handleFriendListCommand } = await import("../features/friends.js");
      const friendsCommand = parseFriendsCommand(text);
      if (friendsCommand?.keyword) {
        return handleFriendSearchCommand(userId, chatId, friendsCommand.keyword, message);
      }
      return handleFriendListCommand(userId, chatId, friendsCommand?.page || 0, message);
    }
  }

  // Global commands
  const { parseFriendsCommand, parseFriendSearchCommand, parseFilterCommand } = await import("./commands.js");
  const { handleLogin, handleStatus, handleLogout, handleDebugState, handleUnbindCommand, handleRefresh, handleInteractiveBindStart, handleBindNameConfirm, getPendingBindNameInput } = await import("./commands.js");
  const { handleFriendSearchCommand, handleFriendListCommand } = await import("../features/friends.js");
  const { cleanupDuplicateRelayTopics, recoverMappedForumTopics } = await import("../services/relay.js");

  if (text.startsWith("/help") || text.startsWith("/start") || text.startsWith("/menu")) return handleHelp(chatId);
  if (text.startsWith("/login")) return handleLogin(userId, chatId);
  if (text.startsWith("/status")) return handleStatus(userId, chatId);
  if (text.startsWith("/logout")) return handleLogout(userId, chatId);

  // Interactive bind (global, PM with bot)
  if (text.startsWith("/bind") && chatId !== FORUM_CHAT_ID) {
    return handleInteractiveBindStart(userId, chatId);
  }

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
  if (text.startsWith("/refresh")) return handleRefresh(userId, chatId);
  if (text.startsWith("/unbind")) return handleUnbindCommand({ userId, chatId, topicId: null, topicName: null, ownerUserId: String(userId) });
  if (text.startsWith("/health")) return sendMessage(chatId, "✅ Bot is running!");
  if (text.startsWith("/info")) {
    const uptime = process.uptime();
    return sendMessage(chatId, `Bot version: 1.0.0\nUptime: ${Math.floor(uptime)}s`);
  }

  // Pending bind name input
  if (text) {
    const pending = getPendingBindNameInput(userId);
    if (pending) {
      return handleBindNameConfirm(userId, chatId, text);
    }
    const sessions = getSessions();
    const session = sessions.get(userId);
    if (session && FORUM_CHAT_ID) {
      await sendMessage(chatId, "Hãy gửi tin nhắn trong topic forum tương ứng để trả lời Zalo.");
      return;
    }
  }
}
