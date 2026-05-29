import { logBackend, logBackendError } from "../utils/logger.js";
import { parseRelayThreadKey } from "../utils/helpers.js";
import { FORUM_CHAT_ID, AVATAR_AUTO_REFRESH_INTERVAL_MS, AVATAR_REFRESH_TTL_MS } from "../config/env.js";
import {
  getRelayTopicAvatarRecord,
  setRelayTopicAvatarRecord,
  getRelayTopicThreads,
  getRelayTopicInfo,
} from "../models/state.js";
import { sendPhotoToForum, pinTelegramForumMessage, deleteTelegramForumMessage } from "../services/telegram.js";

function normalizeAvatarSource(value) {
  const source = String(value || "").trim();
  return source || null;
}

function resolveAvatarSyncTarget(topicMapping) {
  if (!topicMapping) return null;
  const threadKey = String(topicMapping.threadKey || topicMapping.userId || "").trim();
  if (!threadKey) return null;

  const parsed = parseRelayThreadKey(threadKey);
  if (!parsed.threadId) return null;

  return {
    kind: topicMapping.kind || "thread",
    threadKey,
    ownerUserId: parsed.userId,
    threadType: parsed.threadType,
    threadId: parsed.threadId,
  };
}

async function fetchZaloAvatarSource(session, avatarTarget) {
  if (!session?.api) return null;
  if (!avatarTarget?.threadId) return null;

  const { ThreadType } = await import("zca-js");

  if (Number(avatarTarget.threadType) === Number(ThreadType.Group)) {
    if (typeof session.api.getGroupInfo !== "function") return null;
    const groupInfoResponse = await session.api.getGroupInfo(avatarTarget.threadId);
    const groupInfo =
      groupInfoResponse?.gridInfoMap?.[avatarTarget.threadId] ||
      Object.values(groupInfoResponse?.gridInfoMap || {})[0] ||
      null;
    return normalizeAvatarSource(groupInfo?.fullAvt || groupInfo?.avt || groupInfo?.avatar);
  }

  if (typeof session.api.getUserInfo !== "function") return null;
  const userInfoResponse = await session.api.getUserInfo(avatarTarget.threadId);
  const profile =
    userInfoResponse?.changed_profiles?.[avatarTarget.threadId] ||
    userInfoResponse?.changed_profiles?.[String(avatarTarget.threadId)] ||
    Object.values(userInfoResponse?.changed_profiles || {})[0] ||
    null;
  return normalizeAvatarSource(profile?.avatar || profile?.bgavatar || profile?.cover);
}

export async function refreshTelegramTopicAvatar(session, topicId, topicMapping, topicInfo = null, options = {}) {
  const force = !!options.force;
  if (!FORUM_CHAT_ID) throw new Error("TELEGRAM_FORUM_CHAT_ID is not configured.");
  if (!topicId || !session?.api) return { updated: false, reason: "missing_context" };

  const avatarTarget = resolveAvatarSyncTarget(topicMapping);
  if (!avatarTarget || avatarTarget.kind === "friend_list") {
    return { updated: false, reason: "unsupported_topic" };
  }

  let avatarSource = null;
  try {
    avatarSource = await fetchZaloAvatarSource(session, avatarTarget);
  } catch (error) {
    logBackendError("topic_avatar_fetch_failed", error, {
      topicId: String(topicId),
      threadKey: avatarTarget.threadKey,
      threadType: avatarTarget.threadType ?? null,
      threadId: avatarTarget.threadId ?? null,
    });
    return { updated: false, reason: "fetch_failed" };
  }

  if (!avatarSource) {
    return { updated: false, reason: "missing_avatar_source" };
  }

  const currentRecord = getRelayTopicAvatarRecord(topicId);
  const now = Date.now();
  if (!force && currentRecord?.source === avatarSource && currentRecord?.updatedAt && now - Number(currentRecord.updatedAt) < AVATAR_REFRESH_TTL_MS) {
    return { updated: false, reason: "fresh" };
  }

  if (currentRecord?.messageId) {
    try {
      await deleteTelegramForumMessage(topicId, currentRecord.messageId);
    } catch (error) {
      logBackendError("topic_avatar_previous_delete_failed", error, {
        topicId: String(topicId),
        messageId: currentRecord.messageId,
      });
    }
  }

  const topicName = String(topicInfo?.topicName || currentRecord?.label || avatarTarget.threadId || "Topic");
  const caption = `🖼 Avatar cập nhật: ${topicName}`.slice(0, 1024);

  const sentMessage = await sendPhotoToForum(topicId, avatarSource, caption);

  try {
    await pinTelegramForumMessage(topicId, sentMessage.message_id);
  } catch (error) {
    logBackendError("topic_avatar_pin_failed", error, {
      topicId: String(topicId),
      messageId: sentMessage.message_id,
    });
  }

  setRelayTopicAvatarRecord(topicId, {
    source: avatarSource,
    messageId: sentMessage.message_id,
    updatedAt: now,
    threadKey: avatarTarget.threadKey,
    kind: avatarTarget.kind,
    label: topicName,
  });

  logBackend("topic_avatar_refreshed", {
    topicId: String(topicId),
    threadKey: avatarTarget.threadKey,
    threadType: avatarTarget.threadType ?? null,
    threadId: avatarTarget.threadId ?? null,
    messageId: sentMessage.message_id,
    force,
  });

  return { updated: true, messageId: sentMessage.message_id, source: avatarSource };
}

export async function refreshAllRelayTopicAvatars(session, options = {}) {
  const summary = { updated: 0, skipped: 0, failed: 0 };
  if (!session?.api) return summary;

  const relayTopicThreads = getRelayTopicThreads();
  for (const [topicId, topicMapping] of relayTopicThreads.entries()) {
    if (topicMapping?.kind === "friend_list") {
      summary.skipped += 1;
      continue;
    }

    try {
      const topicInfo = topicMapping?.threadKey ? getRelayTopicInfo(topicMapping.threadKey) : null;
      const result = await refreshTelegramTopicAvatar(session, topicId, topicMapping, topicInfo, options);
      if (result?.updated) summary.updated += 1;
      else summary.skipped += 1;
    } catch (error) {
      summary.failed += 1;
      logBackendError("topic_avatar_refresh_failed", error, {
        topicId: String(topicId),
        threadKey: topicMapping?.threadKey || null,
        kind: topicMapping?.kind || null,
      });
    }
  }

  return summary;
}

export function startAvatarAutoSync(session, userId) {
  if (!session || session.avatarAutoSyncTimer) return false;

  const runAvatarSync = () => {
    void refreshAllRelayTopicAvatars(session, { force: false }).catch((error) => {
      logBackendError("avatar_auto_sync_failed", error, { userId: String(userId) });
    });
  };

  session.avatarAutoSyncTimer = setInterval(runAvatarSync, AVATAR_AUTO_REFRESH_INTERVAL_MS);
  runAvatarSync();

  logBackend("avatar_auto_sync_started", {
    userId: String(userId),
    intervalMs: AVATAR_AUTO_REFRESH_INTERVAL_MS,
  });

  return true;
}

export function stopAvatarAutoSync(session, userId) {
  if (!session?.avatarAutoSyncTimer) return false;

  clearInterval(session.avatarAutoSyncTimer);
  session.avatarAutoSyncTimer = null;

  logBackend("avatar_auto_sync_stopped", { userId: String(userId) });
  return true;
}
