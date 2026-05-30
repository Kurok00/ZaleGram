import fs from "node:fs";
import path from "node:path";
import fetch from "node-fetch";
import { ThreadType } from "zca-js";
import { logBackend, logBackendError } from "../utils/logger.js";
import {
  FORUM_CHAT_ID,
} from "../config/env.js";
import {
  REPO_ROOT,
} from "../config/paths.js";
import {
  getSessions,
  getSessionByUserId,
  getTopicMapping,
  getRelayTopicInfo,
  getRelayMessageIndex,
  relayStateCounts,
  findSharedTopicBinding,
  setSharedTopicBinding,
} from "../models/state.js";
import { tg, sendForumMessage, sendMessage, editMessageText, sendPhotoToForum, sendVideoToForum } from "../services/telegram.js";
import { sendToZalo } from "../services/zalo.js";
import {
  threadKeyForZaloMessage,
  resolveTelegramForumTargetThreadKey,
  cleanupDuplicateRelayTopics,
  recoverMappedForumTopics,
  sendZaloRelayToTelegramTopic,
} from "../services/relay.js";
import {
  parseFriendsCommand,
  parseFriendSearchCommand,
  parseFilterCommand,
  parseBindCommand,
  parseUnbindCommand,
  handleLogin,
  handleStatus,
  handleLogout,
  handleDebugState,
  handleUnbindCommand,
  handleRefresh,
  handleCleanup,
} from "./commands.js";
import {
  handleFriendListCommand,
  handleFriendSearchCommand,
  ensureFriendTopic,
} from "../features/friends.js";
import { buildStatusSummary, buildBotInfoSummary, buildMenuKeyboard, buildMenuText } from "./messages.js";
import { resolvedThreadIdForZaloMessage } from "../utils/zaloHelpers.js";
import { restoreRelayStateFromTelegramBackup } from "../models/state.js";
import { formatZaloRelayMessage } from "../utils/formatting.js";

// --- Resolve Target Thread Key with reply lookup ---
function topicInfoForReplyLocal(message) {
  const relayMessageIndex = getRelayMessageIndex();
  const replyMessageId = message?.reply_to_message?.message_id;
  if (!replyMessageId) return null;
  return relayMessageIndex.get(String(replyMessageId)) || null;
}

// --- Callback Query Handler ---
export async function handleCallbackQuery(query) {
  const chatId = query?.message?.chat?.id;
  const userId = query?.from?.id;
  const data = query?.data || "";
  const sourceTopicId = query?.message?.message_thread_id || null;

  await tg("answerCallbackQuery", { callback_query_id: query.id }).catch(() => {});
  if (!chatId || !userId) return;

  const sessions = getSessions();

  if (data === "cmd_friends") {
    return handleFriendListCommand(userId, chatId, 0, query?.message || null);
  }

  if (data === "cmd_menu") {
    return (await import("./messages.js")).sendMenu(chatId, { session: sessions.get(userId) || null, userId });
  }

  if (data.startsWith("friend_page:") || data.startsWith("friend_refresh:")) {
    const parts = data.split(":");
    const ownerId = parts[1] || "";
    const page = Number(parts[2] || 0);
    if (String(userId) !== ownerId) {
      return sendMessage(chatId, "Nút này không thuộc về tài khoản của bạn.");
    }

    try {
      const { ensureSession } = await import("./messages.js");
      const session = await ensureSession(userId, chatId);
      if (!session) return;
      const { fetchAllFriends, buildFriendListText, buildFriendListKeyboard } = await import("../features/friends.js");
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
      const { ensureSession } = await import("./messages.js");
      const session = await ensureSession(userId, chatId);
      if (!session) return;
      const { fetchAllFriends, friendDisplayName } = await import("../features/friends.js");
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

  // Interactive bind callbacks
  if (data.startsWith("bind_toggle:")) {
    const parts = data.split(":");
    const ownerId = parts[1] || "";
    if (String(userId) !== ownerId) {
      return sendMessage(chatId, "Nút này không thuộc về tài khoản của bạn.");
    }
    const threadKey = parts.slice(2).join(":");
    const { handleBindSelectionToggle } = await import("./commands.js");
    return handleBindSelectionToggle(userId, chatId, query.message.message_id, threadKey);
  }

  if (data.startsWith("bind_done:")) {
    const parts = data.split(":");
    const ownerId = parts[1] || "";
    if (String(userId) !== ownerId) {
      return sendMessage(chatId, "Nút này không thuộc về tài khoản của bạn.");
    }
    const { handleBindSelectionDone } = await import("./commands.js");
    return handleBindSelectionDone(userId, chatId, query.message.message_id);
  }

  if (data.startsWith("bind_cancel:")) {
    const parts = data.split(":");
    const ownerId = parts[1] || "";
    if (String(userId) !== ownerId) {
      return sendMessage(chatId, "Nút này không thuộc về tài khoản của bạn.");
    }
    const { clearPendingBindNameInput } = await import("./commands.js");
    clearPendingBindNameInput(userId);
    await editMessageText(chatId, query.message.message_id, "❌ Đã huỷ thao tác bind.", {}).catch(() => {});
    return;
  }
}

// --- Forum Bind Command ---
export async function handleForumBindCommand(message, topicMapping, topicInfo) {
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
  const replyInfo = topicInfoForReplyLocal(message);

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
    const { setRelayTopicInfo, setRelayMessageIndex, deleteRelayMessageIndex } = await import("../models/state.js");

    // Check if THIS topic is already bound to a shared topic with this name
    const existingBinding = findSharedTopicBinding(ownerUserId, normalizedTopicName);
    if (existingBinding && String(existingBinding.topicId) === String(currentTopicInfo.topicId)) {
      await safeSendForumContextMessage(topicInfo, `Topic này đã ở trong topic chung ${normalizedTopicName} rồi.`);
      return;
    }

    // Use existing shared topic or create new one
    const finalTopicId = existingBinding?.topicId || (await tg("createForumTopic", {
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
    setSharedTopicBinding(ownerUserId, normalizedTopicName, {
      topicId: finalTopicId,
      topicName: normalizedTopicName,
      threadKey: topicMapping.threadKey,
    });
    try {
      const { backupRelayStateToTelegram } = await import("../models/state.js");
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
    logBackend("bind_command_fallback_interactive", {
      reason: "missing_reply_index",
      messageId: message?.message_id || null,
      replyMessageId: message?.reply_to_message?.message_id || null,
    });
    const userId = message?.from?.id;
    const { handleInteractiveBindStart } = await import("./commands.js");
    await handleInteractiveBindStart(userId, userId); // Send interactive UI to PM
    await sendForumMessage(topicId, `✅ Đã gửi hướng dẫn bind vào [PM](tg://user?id=${userId}).`);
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

  const { setRelayTopicInfo: setRelayTopicInfoFn, deleteRelayMessageIndex: deleteRelayMessageIndexFn } = await import("../models/state.js");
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

  setRelayTopicInfoFn(replyInfo.threadKey, newTopicInfo);
  deleteRelayMessageIndexFn(message.reply_to_message.message_id);
  try {
    const { backupRelayStateToTelegram } = await import("../models/state.js");
    await backupRelayStateToTelegram();
  } catch (error) {
    logBackendError("bind_immediate_backup_failed", error, { threadKey: replyInfo.threadKey });
  }

  await sendForumMessage(newTopicInfo.topicId, `Đã bind topic riêng cho người gửi này. Từ giờ tin nhắn tiếp theo sẽ đi thẳng vào topic này.`);
  await safeSendForumContextMessage(topicInfo, `Đã bind thành công sang topic ${newTopicInfo.topicId}. Topic Inbox này sẽ được xoá để tránh rối.`);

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

// --- Safe Send Forum Context Message ---
async function safeSendForumContextMessage(topicInfo, text, extra = {}) {
  const { sendForumContextMessage } = await import("../services/telegram.js");
  const { isTelegramMessageThreadNotFound } = await import("../services/telegram.js");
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

// --- Handle Forum Message ---
export async function handleTelegramForumMessage(message) {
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
    hasMedia: !!(message.photo || message.video || message.document || message.sticker || message.dice),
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

  const hasMedia = !!(message.photo || message.video || message.document || message.sticker || message.dice);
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
    const { handleHelp } = await import("./messages.js");
    await handleHelp(chatId);
    return;
  }

  if (text.startsWith("/bind")) {
    await handleForumBindCommand(message, topicMapping, { topicId });
    return;
  }

  if (text.startsWith("/unbind")) {
    const unbindCommand = parseUnbindCommand(text);
    if (unbindCommand?.all) {
      const currentTopicInfo = getRelayTopicInfo(topicMapping.threadKey);
      if (!currentTopicInfo || currentTopicInfo.kind !== "group_shared") {
        await safeSendForumContextMessage({ topicId }, "Topic này không phải là shared topic. Chỉ dùng /unbind all trong một shared topic.");
        return;
      }
      await handleUnbindCommand({
        userId: topicMapping.userId,
        topicId,
        chatId,
        topicName: currentTopicInfo.topicName,
        ownerUserId: String(currentTopicInfo.userId || topicMapping.userId || message?.from?.id || ""),
      });
      return;
    }
    await safeSendForumContextMessage({ topicId }, "Dùng /unbind all để tách tất cả group khỏi shared topic này.");
    return;
  }

  if (text.startsWith("/refresh")) {
    await handleRefresh(message?.from?.id, chatId);
    return;
  }

  if (text.startsWith("/cleanup")) {
    await handleCleanup(message?.from?.id, chatId);
    return;
  }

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
    hasMedia: !!(message.photo || message.video || message.document || message.sticker || message.dice),
    textLength: text.length,
  });

  // Telegram file helpers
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
    const { TELEGRAM_BOT_TOKEN } = await import("../config/env.js");
    if (fileSize > 20 * 1024 * 1024) {
      logBackend("telegram_file_too_large_for_getfile", { fileId, fileSize });
      return { tooLarge: true, fileSize };
    }
    const fileInfo = await tg("getFile", { file_id: fileId });
    if (!fileInfo?.file_path) return null;
    const apiBase = process.env.TELEGRAM_API_BASE_URL || "https://api.telegram.org";
    return `${apiBase}/file/bot${TELEGRAM_BOT_TOKEN}/${fileInfo.file_path}`;
  }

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

  // Media handling
  if (message.photo || message.video || message.document) {
    let tmpPath = null;
    try {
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

      if (message.photo) {
        tmpPath = await downloadTelegramFile(message.photo, "photo.jpg");
      } else if (message.document) {
        tmpPath = await downloadTelegramFile(message.document, message.document.file_name || "file.bin");
      }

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

  // Sticker relay (Telegram → Zalo: download WebP, convert to PNG, send as photo)
  if (message.sticker) {
    try {
      const stickerUrl = await getTelegramFileUrl(message.sticker);
      if (!stickerUrl) {
        await sendForumMessage(topicId, "Không thể lấy sticker từ Telegram.");
        return;
      }
      const res = await fetch(stickerUrl);
      if (!res.ok) {
        await sendForumMessage(topicId, "Không thể tải sticker từ Telegram.");
        return;
      }
      const webpBuf = Buffer.from(await res.arrayBuffer());
      const tempDir = path.join(REPO_ROOT, "temp_downloads");
      if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
      const pngPath = path.join(tempDir, `sticker_${Date.now()}.png`);
      try {
        const sharp = (await import("sharp")).default;
        await sharp(webpBuf).png().toFile(pngPath);
        const emoji = message.sticker.emoji || "";
        const msgPayload = { msg: emoji ? `[Sticker: ${emoji}]` : "[Sticker]", attachments: [pngPath] };
        await sendToZalo(session, msgPayload, zaloThreadId, zaloThreadType);
        logBackend("telegram_sticker_sent_to_zalo", {
          topicId, messageId: message?.message_id || null, emoji, zaloThreadId, zaloThreadType,
        });
      } finally {
        if (fs.existsSync(pngPath)) { try { fs.unlinkSync(pngPath); } catch {} }
      }
    } catch (err) {
      logBackendError("telegram_sticker_send_failed", err, { topicId, zaloThreadId, zaloThreadType });
      await sendForumMessage(topicId, "❌ Không thể gửi sticker đến Zalo.");
    }
    return;
  }

  // Dice relay (Telegram → Zalo: just send the emoji as text)
  if (message.dice) {
    try {
      const emoji = message.dice.emoji || "🎲";
      const msgPayload = { msg: emoji };
      await sendToZalo(session, msgPayload, zaloThreadId, zaloThreadType);
      logBackend("telegram_dice_sent_to_zalo", {
        topicId, messageId: message?.message_id || null, emoji, zaloThreadId, zaloThreadType,
      });
    } catch (err) {
      logBackendError("telegram_dice_send_failed", err, { topicId, zaloThreadId, zaloThreadType });
    }
    return;
  }

  // Text relay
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
