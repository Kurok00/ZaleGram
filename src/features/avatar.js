import { logBackend, logBackendError } from "../utils/logger.js";
import { FORUM_CHAT_ID, AVATAR_AUTO_REFRESH_INTERVAL_MS } from "../config/env.js";
import {
  getRelayTopicAvatarRecord,
  setRelayTopicAvatarRecord,
  getRelayTopicThreads,
  getRelayTopicInfo,
} from "../models/state.js";
import { tg } from "../services/telegram.js";

let topicIconsCache = null;

async function getTopicIcons() {
  if (topicIconsCache) return topicIconsCache;
  try {
    const stickers = await tg("getForumTopicIconStickers", {});
    const ids = (stickers || []).map(s => s.custom_emoji_id).filter(Boolean);
    topicIconsCache = ids;
    return ids;
  } catch (err) {
    logBackendError("get_topic_icons_failed", err);
    return [];
  }
}

function iconIndexForKind(kind) {
  switch (kind) {
    case "inbox": return 0;
    case "friend_list": return 1;
    case "group_shared": return 3;
    default: return 2;
  }
}

export async function refreshTelegramTopicAvatar(_session, topicId, topicMapping, topicInfo = null, options = {}) {
  const force = !!options.force;
  if (!FORUM_CHAT_ID) return { updated: false, reason: "no_forum_chat" };
  if (!topicId) return { updated: false, reason: "missing_topic_id" };

  const kind = topicMapping?.kind || "thread";
  if (kind === "friend_list") return { updated: false, reason: "unsupported_topic" };

  const currentRecord = getRelayTopicAvatarRecord(topicId);
  if (!force && currentRecord?.iconId) return { updated: false, reason: "fresh" };

  const icons = await getTopicIcons();
  const idx = iconIndexForKind(kind);
  const iconId = icons[idx] || icons[0] || null;
  if (!iconId) return { updated: false, reason: "no_icons_available" };

  try {
    await tg("editForumTopic", {
      chat_id: FORUM_CHAT_ID,
      message_thread_id: Number(topicId),
      icon_custom_emoji_id: iconId,
    });

    setRelayTopicAvatarRecord(topicId, {
      iconId,
      kind,
      updatedAt: Date.now(),
      label: topicInfo?.topicName || topicMapping?.topicName || null,
    });

    logBackend("topic_icon_set", {
      topicId: String(topicId),
      kind,
      iconId,
    });

    return { updated: true, iconId };
  } catch (err) {
    logBackendError("topic_icon_set_failed", err, { topicId, kind, iconId });
    return { updated: false, reason: "edit_failed" };
  }
}

export async function refreshAllRelayTopicAvatars(session, options = {}) {
  const summary = { updated: 0, skipped: 0, failed: 0 };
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
      logBackendError("topic_icon_refresh_failed", error, {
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

  const runOnce = () => {
    void refreshAllRelayTopicAvatars(session, { force: false }).catch((error) => {
      logBackendError("avatar_auto_sync_failed", error, { userId: String(userId) });
    });
  };

  // Run immediately on login; periodic refresh catches any missing icons
  session.avatarAutoSyncTimer = setInterval(runOnce, AVATAR_AUTO_REFRESH_INTERVAL_MS);
  runOnce();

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
