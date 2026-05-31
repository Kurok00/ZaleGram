import { ThreadType } from "zca-js";
import { logBackend, logBackendError } from "../utils/logger.js";
import { parseRelayThreadKey } from "../utils/helpers.js";
import { FORUM_CHAT_ID } from "../config/env.js";
import {
  getRelayTopicInfo,
  getRelayTopicAvatarRecord,
  setRelayTopicInfo,
  deleteRelayTopicInfo,
  setInboxTopicInfo,
  getInboxTopicInfo,
  setFriendListTopicInfo,
  getFriendListTopicInfo,
  getTopicMapping,
  touchRelayTopicRecord,
  setRelayMessageIndex,
  getSessions,
  getSessionByUserId,
  recoverRelayBindingsForUser,
  saveRelayState,
  relayStateCounts,
  getRelayInboxTopics,
  getRelayFriendListTopics,
  getRelayThreadTopics,
  getRelayTopicThreads,
  getRelayMessageIndex,
} from "../models/state.js";
import { tg, sendForumMessage, sendMessage, isTelegramMessageThreadNotFound } from "./telegram.js";
import { resolvedThreadIdForZaloMessage, topicInfoForReply } from "../utils/zaloHelpers.js";

// --- Key Builders ---
export function threadKeyForZaloMessage(userId, message) {
  const threadId = resolvedThreadIdForZaloMessage(message);
  return `${userId}:${message.type}:${threadId}`;
}

export function threadKeyForFriendList(userId) {
  return `friend_list:${String(userId)}`;
}

export function threadKeyForFriend(userId, friendId) {
  return `${String(userId)}:${ThreadType.User}:${String(friendId)}`;
}

export function topicNameForZaloMessage(message) {
  const rawName = message.data?.dName || message.data?.uidFrom || "Zalo";
  const kind = message.type === ThreadType.Group ? "Nhóm" : "Zalo";
  const topicName = `${kind}: ${rawName}`;
  return topicName.slice(0, 128);
}

export function inboxKeyForZaloMessage(userId, message) {
  return threadKeyForZaloMessage(userId, message);
}

export function inboxTopicNameForZaloMessage(userId, message) {
  const rawName = message.data?.dName || message.data?.uidFrom || message.threadId || userId;
  const topicName = `Inbox: ${rawName}`;
  return topicName.slice(0, 128);
}

// --- Topic Metadata ---
export function refreshRelayTopicMetadata(threadKey, message, userId) {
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

// --- Resolve Target Thread Key ---
export function resolveTelegramForumTargetThreadKey(message, topicMapping) {
  logBackend("resolveTelegramForumTargetThreadKey", { hasMessage: !!message, hasMapping: !!topicMapping });
  const relayMessageIndex = getRelayMessageIndex();
  const replyInfo = topicInfoForReply(message, relayMessageIndex);
  if (replyInfo?.threadKey) {
    const replyThreadInfo = getRelayTopicInfo(replyInfo.threadKey);
    if (replyThreadInfo) {
      logBackend("resolveTelegramForumTargetThreadKey_matched", { source: "replyInfo", threadKey: replyInfo.threadKey });
      return replyInfo.threadKey;
    }
  }

  if (topicMapping?.lastThreadKey && getRelayTopicInfo(topicMapping.lastThreadKey)) {
    logBackend("resolveTelegramForumTargetThreadKey_matched", { source: "lastThreadKey", threadKey: topicMapping.lastThreadKey });
    return topicMapping.lastThreadKey;
  }

  if (topicMapping?.primaryThreadKey && getRelayTopicInfo(topicMapping.primaryThreadKey)) {
    logBackend("resolveTelegramForumTargetThreadKey_matched", { source: "primaryThreadKey", threadKey: topicMapping.primaryThreadKey });
    return topicMapping.primaryThreadKey;
  }

  if (topicMapping?.threadKey && getRelayTopicInfo(topicMapping.threadKey)) {
    logBackend("resolveTelegramForumTargetThreadKey_matched", { source: "threadKey", threadKey: topicMapping.threadKey });
    return topicMapping.threadKey;
  }

  if (Array.isArray(topicMapping?.threadKeys)) {
    for (const threadKey of topicMapping.threadKeys) {
      if (getRelayTopicInfo(threadKey)) {
        logBackend("resolveTelegramForumTargetThreadKey_matched", { source: "threadKeys[]", threadKey });
        return threadKey;
      }
    }
  }

  logBackend("resolveTelegramForumTargetThreadKey_miss", {});
  return null;
}

// --- Ensure Topics ---
export async function ensureInboxTopic(session, userId, message = null) {
  logBackend("ensureInboxTopic", { userId, hasMessage: !!message });
  const inboxKey = message ? inboxKeyForZaloMessage(userId, message) : `inbox:${String(userId)}`;
  const fallbackTopicName = message ? inboxTopicNameForZaloMessage(userId, message) : `Inbox ${userId}`;
  let topicInfo = getInboxTopicInfo(inboxKey);
  if (topicInfo) { logBackend("ensureInboxTopic_exists", { inboxKey, topicId: topicInfo.topicId }); return topicInfo; }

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
  logBackend("ensureInboxTopic_created", { inboxKey, topicId: topicInfo.topicId, topicName: topicInfo.topicName });
  return topicInfo;
}

// --- Rebuild Topic Mappings ---
export function rebuildTopicMappings() {
  logBackend("rebuildTopicMappings_start");
  const relayTopicThreads = getRelayTopicThreads();
  const relayInboxTopics = getRelayInboxTopics();
  const relayFriendListTopics = getRelayFriendListTopics();
  const relayThreadTopics = getRelayThreadTopics();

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
  logBackend("rebuildTopicMappings_done", { topicCount: relayTopicThreads.size });
}

// --- Cleanup Duplicate Topics ---
export async function cleanupDuplicateRelayTopics(mode = "strict") {
  const relayThreadTopics = getRelayThreadTopics();
  const relayTopicThreads = getRelayTopicThreads();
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
    const { backupRelayStateToTelegram } = await import("../models/state.js");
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

// --- Recover Mapped Forum Topics ---
export async function recoverMappedForumTopics() {
  if (!FORUM_CHAT_ID) {
    throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  }

  const relayInboxTopics = getRelayInboxTopics();
  const relayThreadTopics = getRelayThreadTopics();
  const relayTopicThreads = getRelayTopicThreads();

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
    const { backupRelayStateToTelegram } = await import("../models/state.js");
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

// --- Group Topic Name Sync ---
export async function syncGroupTopicName(session, userId, message, topicInfo) {
  if (!topicInfo?.topicId) return topicInfo;
  if (topicInfo?.kind === "group_shared") return topicInfo;

  const { resolveGroupName } = await import("./zalo.js");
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

// --- Send Zalo Relay to Telegram Topic ---
export async function sendZaloRelayToTelegramTopic(message, destinationTopicInfo, caption, api) {
  logBackend("sendZaloRelayToTelegramTopic", { topicId: destinationTopicInfo?.topicId, captionLen: (caption || "").length, hasApi: !!api });
  const { extractZaloMediaFromMessage, messageCaptionFromContent } = await import("../utils/formatting.js");
  let sentMessage = null;
  const media = extractZaloMediaFromMessage(message);
  const contentCaption = messageCaptionFromContent(message?.data?.content);
  const resolvedCaption =
    contentCaption && caption && /\[(Tin nhắn đính kèm|Tin nhắn trống)\]/i.test(caption)
      ? caption.replace(/\[(Tin nhắn đính kèm|Tin nhắn trống)\]/i, contentCaption)
      : caption || contentCaption;

  const { sendPhotoToForum, sendVideoToForum, sendStickerToForum } = await import("./telegram.js");

  const sticker = (await import("../utils/formatting.js")).extractZaloStickerFromMessage(message);
  if (sticker) {
    const stickerCaption = `[Sticker${sticker.stickerId ? ` #${sticker.stickerId}` : ""}]`;
    let stickerSource = sticker.source;
    if (!stickerSource && sticker.stickerId && api?.getStickersDetail) {
      try {
        const details = await api.getStickersDetail(Number(sticker.stickerId));
        if (Array.isArray(details) && details.length > 0 && details[0].stickerUrl) {
          stickerSource = details[0].stickerUrl;
          logBackend("sticker_url_resolved_via_api", { stickerId: sticker.stickerId, stickerUrl: stickerSource });
        }
      } catch (err) {
        logBackendError("sticker_url_resolve_failed", err, { stickerId: sticker.stickerId });
      }
    }
    if (stickerSource) {
      return sendStickerToForum(destinationTopicInfo.topicId, stickerSource, stickerCaption);
    }
    return sendForumMessage(destinationTopicInfo.topicId, stickerCaption);
  }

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

// --- Ensure Group Topic ---
export async function ensureGroupTopic(session, userId, message) {
  const threadKey = threadKeyForZaloMessage(userId, message);
  const existing = getRelayTopicInfo(threadKey);
  if (existing) return { topicInfo: existing, isNew: false };

  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");

  const { resolveGroupName } = await import("./zalo.js");
  const { refreshTelegramTopicAvatar } = await import("../features/avatar.js");
  const groupName = await resolveGroupName(session, userId, message);
  const topicName = `Nhóm: ${groupName}`.slice(0, 128);

  const createdTopic = await tg("createForumTopic", {
    chat_id: FORUM_CHAT_ID,
    name: topicName,
    icon_color: 0x6FB9F0,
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
  void refreshTelegramTopicAvatar(session, topicInfo.topicId, getTopicMapping(topicInfo.topicId), topicInfo, {
    force: true,
  }).catch((error) => {
    logBackendError("group_topic_avatar_refresh_failed", error, {
      userId: String(userId),
      threadKey,
      topicId: topicInfo.topicId,
    });
  });

  return { topicInfo, isNew: true };
}

// --- Ensure Direct Topic ---
export async function ensureDirectTopic(session, userId, message) {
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
  const { refreshTelegramTopicAvatar } = await import("../features/avatar.js");
  void refreshTelegramTopicAvatar(session, topicInfo.topicId, getTopicMapping(topicInfo.topicId), topicInfo, {
    force: true,
  }).catch((error) => {
    logBackendError("direct_topic_avatar_refresh_failed", error, {
      userId: String(userId),
      threadKey,
      topicId: topicInfo.topicId,
    });
  });

  return { topicInfo, isNew: true };
}

// --- Recreate Bound Topic ---
export async function recreateBoundTopic(session, userId, threadKey, previousTopicInfo, message) {
  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");

  const { resolveGroupName } = await import("./zalo.js");
  const { refreshTelegramTopicAvatar } = await import("../features/avatar.js");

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
  void refreshTelegramTopicAvatar(session, nextTopicInfo.topicId, getTopicMapping(nextTopicInfo.topicId), nextTopicInfo, {
    force: true,
  }).catch((error) => {
    logBackendError("recreated_topic_avatar_refresh_failed", error, {
      userId: String(userId),
      threadKey,
      topicId: nextTopicInfo.topicId,
    });
  });
  return nextTopicInfo;
}

// --- Ensure Relay Bridge ---
export async function ensureRelayBridge(session, userId, chatId) {
  if (!session || session.relayListenerStarted || !session.api?.listener) return;

  session.relayListenerStarted = true;

  session.api.listener.on("message", async (message) => {
    try {
      const { isLikelyLoop } = await import("../utils/loopDetect.js");
      const { formatZaloRelayMessage } = await import("../utils/formatting.js");
      const { OUTGOING_ECHO_WINDOW_MS } = await import("../config/env.js");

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
      if (message?.isSelf) {
        if (isLikelyLoop(session, message, OUTGOING_ECHO_WINDOW_MS)) {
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
          : await ensureDirectTopic(session, userId, message);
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
          formatZaloRelayMessage(message, { pendingBind }),
          session.api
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
            formatZaloRelayMessage(message, { pendingBind: false }),
            session.api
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
            formatZaloRelayMessage(message, { pendingBind: false }),
            session.api
          );
          logBackend("zalo_relay_group_topic_recreated", {
            userId: String(userId),
            threadKey,
            destinationTopicId: destinationTopicInfo.topicId,
            sentTelegramMessageId: sentMessage?.message_id || null,
          });
        } else {
          deleteRelayTopicInfo(threadKey, "telegram_message_thread_not_found");
          const { topicInfo: directTopicInfo } = await ensureDirectTopic(session, userId, message);
          destinationTopicInfo = directTopicInfo;
          sentMessage = await sendZaloRelayToTelegramTopic(
            message,
            destinationTopicInfo,
            formatZaloRelayMessage(message, { pendingBind: false }),
            session.api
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
  const { ensureSessionKeepAlive } = await import("../features/keepalive.js");
  ensureSessionKeepAlive(session, userId);

  if (chatId) {
    if (FORUM_CHAT_ID) {
      await sendMessage(chatId, "Đã bật bridge Zalo -> Telegram. Bot sẽ tự động bind topic cho từng cuộc trò chuyện cá nhân và từng nhóm.");
    } else {
      await sendMessage(chatId, "Đã đăng nhập Zalo, nhưng chưa cấu hình TELEGRAM_FORUM_CHAT_ID để relay sang Telegram.");
    }
  }
}
