import { ThreadType } from "zca-js";
import { logBackend, logBackendError } from "../utils/logger.js";
import { normalizeSearchText } from "../utils/helpers.js";
import { FORUM_CHAT_ID } from "../config/env.js";
import {
  getRelayTopicInfo,
  getFriendListTopicInfo,
  setRelayTopicInfo,
  setFriendListTopicInfo,
  deleteRelayTopicInfo,
  deleteFriendListTopicInfo,
  getTopicMapping,
} from "../models/state.js";
import { sendMessage, sendForumMessage, tg, isTelegramMessageThreadNotFound } from "../services/telegram.js";

// --- Normalize Friend Collection ---
export function normalizeFriendCollection(result) {
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.friends)) return result.friends;
  if (result && result.changed_profiles && typeof result.changed_profiles === "object") {
    return Object.values(result.changed_profiles);
  }
  if (result && result.data && Array.isArray(result.data)) return result.data;
  return [];
}

// --- Friend Display Name ---
export function friendDisplayName(friend) {
  return (
    String(friend?.displayName || friend?.zaloName || friend?.username || friend?.phoneNumber || friend?.userId || "Bạn bè")
      .trim() || "Bạn bè"
  );
}

// --- Friend Topic Names ---
export function friendTopicName(friend) {
  return `Friend: ${friendDisplayName(friend)}`.slice(0, 128);
}

export function friendListTopicName() {
  return "Friend List";
}

// --- Friend List Pagination ---
export function friendListPageCount(totalFriends, pageSize) {
  return Math.max(1, Math.ceil(totalFriends / pageSize));
}

export function friendListPageSlice(friends, page, pageSize) {
  const safePage = Math.max(0, page);
  const start = safePage * pageSize;
  return friends.slice(start, start + pageSize);
}

// --- Friend List Keyboard ---
export function buildFriendListKeyboard(userId, friends, page = 0, pageSize = 8) {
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

// --- Friend List Text ---
export function buildFriendListText(friends, page = 0, pageSize = 8) {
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

// --- Fetch All Friends ---
export async function fetchAllFriends(session) {
  logBackend("fetchAllFriends_start");
  const rawFriends = await session.api.getAllFriends();
  const friends = normalizeFriendCollection(rawFriends)
    .filter((friend) => friend && friend.userId)
    .map((friend) => ({
      ...friend,
      userId: String(friend.userId),
    }))
    .sort((left, right) => friendDisplayName(left).localeCompare(friendDisplayName(right), "vi"));
  logBackend("fetchAllFriends_done", { count: friends.length });
  return friends;
}

// --- Ensure Friend List Topic ---
export async function ensureFriendListTopic(session, userId) {
  logBackend("ensureFriendListTopic", { userId });
  const normalizedUserId = String(userId);
  const threadKey = `friend_list:${normalizedUserId}`;
  const existing = getFriendListTopicInfo(normalizedUserId) || getRelayTopicInfo(threadKey);
  if (existing) { logBackend("ensureFriendListTopic_exists", { topicId: existing.topicId }); return { topicInfo: existing, isNew: false }; }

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

  const { getRelayThreadTopics } = await import("../models/state.js");
  getRelayThreadTopics().set(threadKey, topicInfo);
  setFriendListTopicInfo(normalizedUserId, topicInfo);
  return { topicInfo, isNew: true };
}

// --- Ensure Friend Topic ---
export async function ensureFriendTopic(userId, friend) {
  const normalizedUserId = String(userId);
  const normalizedFriendId = String(friend?.userId || "");
  if (!normalizedFriendId) {
    throw new Error("Missing friend userId.");
  }

  const threadKey = `${String(normalizedUserId)}:${ThreadType.User}:${String(normalizedFriendId)}`;
  const existing = getRelayTopicInfo(threadKey);
  if (existing) return { topicInfo: existing, isNew: false };

  if (!FORUM_CHAT_ID) {
    throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  }

  const topicNameStr = friendTopicName(friend);
  const createdTopic = await tg("createForumTopic", {
    chat_id: FORUM_CHAT_ID,
    name: topicNameStr,
  });

  const topicInfo = {
    topicId: createdTopic.message_thread_id,
    topicName: createdTopic.name || topicNameStr,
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

// --- Render Friend List Topic ---
export async function renderFriendListTopic(userId, chatId, page = 0, sourceMessage = null) {
  const { ensureSession } = await import("../handlers/messages.js");
  const session = await ensureSession(userId, chatId);
  if (!session) return null;

  const friends = await fetchAllFriends(session);
  const { topicInfo, isNew } = await ensureFriendListTopic(session, userId);
  const text = buildFriendListText(friends, page);
  const keyboard = {
    inline_keyboard: buildFriendListKeyboard(userId, friends, page),
  };

  const normalizedUserId = String(userId);
  const threadKey = `friend_list:${normalizedUserId}`;
  try {
    await sendForumMessage(topicInfo.topicId, text, { reply_markup: keyboard });
  } catch (error) {
    if (!isTelegramMessageThreadNotFound(error)) throw error;
    logBackendError("friend_list_stale_topic_detected", error, {
      userId: normalizedUserId,
      staleTopicId: topicInfo?.topicId ?? null,
    });
    deleteFriendListTopicInfo(normalizedUserId, "telegram_message_thread_not_found");
    deleteRelayTopicInfo(threadKey, "telegram_message_thread_not_found");
    const recreated = await ensureFriendListTopic(session, normalizedUserId);
    await sendForumMessage(recreated.topicInfo.topicId, text, { reply_markup: keyboard });
  }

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

// --- Handle Friend List Command ---
export async function handleFriendListCommand(userId, chatId, page = 0, sourceMessage = null) {
  const { ensureSession } = await import("../handlers/messages.js");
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

// --- Handle Friend Search Command ---
export async function handleFriendSearchCommand(userId, chatId, keyword, sourceMessage = null) {
  logBackend("handleFriendSearchCommand", { userId, chatId, keyword });
  const cleanedKeyword = String(keyword || "").trim();
  if (!cleanedKeyword) {
    await sendMessage(chatId, "Cách dùng: /friend <từ_khoá>. Ví dụ: /friend vi");
    return;
  }

  const { ensureSession } = await import("../handlers/messages.js");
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
