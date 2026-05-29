import { logBackend, logBackendError } from "../utils/logger.js";
import { FORUM_CHAT_ID } from "../config/env.js";
import { tg, sendForumMessage } from "../services/telegram.js";
import {
  getRelayThreadTopics,
  getRelayTopicThreads,
  getRelayMessageIndex,
  setRelayTopicInfo,
  deleteRelayTopicInfo,
  saveRelayState,
  getSharedTopicBindings,
} from "../models/state.js";

function isTopicNotFoundError(err) {
  const msg = String(err?.description || err?.message || err || "").toLowerCase();
  return msg.includes("message thread not found") || msg.includes("topic not found") || msg.includes("not found");
}

async function verifyTopicExists(topicId) {
  try {
    await tg("sendChatAction", {
      chat_id: FORUM_CHAT_ID,
      message_thread_id: Number(topicId),
      action: "typing",
    });
    return true;
  } catch (err) {
    if (isTopicNotFoundError(err)) return false;
    throw err;
  }
}

async function fixTopicName(topicId, expectedName) {
  try {
    await tg("editForumTopic", {
      chat_id: FORUM_CHAT_ID,
      message_thread_id: Number(topicId),
      name: (expectedName || "Zalo").slice(0, 128),
    });
    return true;
  } catch (err) {
    // "same name" is not an error - name was already correct
    if (String(err?.description || "").toLowerCase().includes("same")) return false;
    logBackendError("validate_rename_failed", err, { topicId, expectedName });
    return false;
  }
}

export async function validateAndRepairTopics(userId, chatId) {
  const report = { checked: 0, fixed: { recreated: 0, renamed: 0, orphanedThreadKeys: 0, orphanedMessageIndex: 0, unbindSingleShared: 0 }, errors: 0 };
  const relayThreadTopics = getRelayThreadTopics();
  const relayTopicThreads = getRelayTopicThreads();
  const relayMessageIndex = getRelayMessageIndex();
  const sharedBindings = getSharedTopicBindings();
  const normalizedUserId = String(userId || "");

  // 1) Verify topic existence
  const checkedTopicIds = new Set();
  const toRecreate = [];
  for (const [threadKey, info] of relayThreadTopics) {
    if (normalizedUserId && String(info?.userId || "") !== normalizedUserId) continue;
    if (!info?.topicId) continue;
    const topicId = String(info.topicId);
    if (checkedTopicIds.has(topicId)) continue;
    checkedTopicIds.add(topicId);
    report.checked++;
    try {
      const exists = await verifyTopicExists(topicId);
      if (!exists) toRecreate.push({ threadKey, info, topicId });
    } catch (err) {
      logBackendError("validate_verify_failed", err, { threadKey, topicId });
      report.errors++;
    }
  }

  // Recreate dead topics
  for (const { threadKey, info, topicId } of toRecreate) {
    try {
      const newTopic = await tg("createForumTopic", {
        chat_id: FORUM_CHAT_ID,
        name: (info?.topicName || threadKey).slice(0, 128),
        icon_color: 0x6FB9F0,
      });
      deleteRelayTopicInfo(threadKey, "validate_recreate");
      setRelayTopicInfo(threadKey, {
        ...info,
        topicId: newTopic.message_thread_id,
        topicName: newTopic.name || info?.topicName || threadKey.slice(0, 128),
        kind: info.kind || "topic",
      });
      report.fixed.recreated++;
      logBackend("validate_topic_recreated", { threadKey, oldTopicId: topicId, newTopicId: newTopic.message_thread_id });
    } catch (err) {
      logBackendError("validate_recreate_failed", err, { threadKey, topicId });
      report.errors++;
    }
  }

  // 2) Fix topic names (only if they look like raw threadKeys)
  for (const [threadKey, info] of relayThreadTopics) {
    if (normalizedUserId && String(info?.userId || "") !== normalizedUserId) continue;
    if (!info?.topicId || !info?.topicName) continue;
    if (info.kind === "group_shared") continue;
    if (info.topicName.startsWith("friend:") || info.topicName.startsWith("group:") || info.topicName.startsWith(`${normalizedUserId}:`)) {
      const fixed = await fixTopicName(info.topicId, info?.topicName || threadKey);
      if (fixed) {
        report.fixed.renamed++;
        setRelayTopicInfo(threadKey, { ...info, topicName: (info?.topicName || threadKey).slice(0, 128) });
      }
    }
  }

  // 3) Clean orphaned threadKeys in relayTopicThreads
  for (const [topicId, record] of relayTopicThreads) {
    if (!Array.isArray(record.threadKeys)) continue;
    const validKeys = record.threadKeys.filter((k) => relayThreadTopics.has(k));
    if (validKeys.length !== record.threadKeys.length) {
      report.fixed.orphanedThreadKeys += record.threadKeys.length - validKeys.length;
      record.threadKeys = validKeys;
      record.threadKey = record.lastThreadKey || record.primaryThreadKey || null;
      if (record.threadKeys.length === 0) {
        relayTopicThreads.delete(topicId);
      }
    }
  }

  // 4) Clean orphaned messageIndex entries
  const staleMessages = [];
  for (const [msgId, msgInfo] of relayMessageIndex) {
    if (msgInfo?.threadKey && !relayThreadTopics.has(msgInfo.threadKey)) {
      staleMessages.push(msgId);
    }
  }
  for (const msgId of staleMessages) {
    relayMessageIndex.delete(msgId);
    report.fixed.orphanedMessageIndex++;
  }

  // 5) Unbind shared topics with only 1 group
  const sharedTopicGroupCounts = new Map();
  for (const [threadKey, info] of relayThreadTopics) {
    if (normalizedUserId && String(info?.userId || "") !== normalizedUserId) continue;
    if (info?.kind === "group_shared" && info?.topicId) {
      const key = String(info.topicId);
      sharedTopicGroupCounts.set(key, (sharedTopicGroupCounts.get(key) || 0) + 1);
    }
  }
  for (const [topicId, count] of sharedTopicGroupCounts) {
    if (count <= 1) {
      // Find threadKey and topicName for this shared topic
      let targetKey = null;
      let targetName = "";
      for (const [threadKey, info] of relayThreadTopics) {
        if (String(info.topicId) === topicId && info.kind === "group_shared") {
          targetKey = threadKey;
          targetName = info.topicName || "";
          break;
        }
      }
      if (!targetKey) continue;
      try {
        const bindingKeyToDelete = `${normalizedUserId}:${targetName}`;
        if (sharedBindings.has(bindingKeyToDelete)) {
          sharedBindings.delete(bindingKeyToDelete);
        }
        const info = relayThreadTopics.get(targetKey);
        if (!info) continue;
        const originalName = info?.topicName || targetKey;
        const newTopic = await tg("createForumTopic", {
          chat_id: FORUM_CHAT_ID,
          name: originalName.slice(0, 128),
          icon_color: 0x6FB9F0,
        });
        deleteRelayTopicInfo(targetKey, "validate_unbind_single");
        setRelayTopicInfo(targetKey, {
          ...info,
          topicId: newTopic.message_thread_id,
          topicName: originalName.slice(0, 128),
          kind: "topic",
        });
        try {
          await tg("deleteForumTopic", {
            chat_id: FORUM_CHAT_ID,
            message_thread_id: Number(topicId),
          });
        } catch (delErr) {
          logBackendError("validate_delete_shared_topic_failed", delErr, { topicId });
        }
        report.fixed.unbindSingleShared++;
        logBackend("validate_unbind_single_group_shared", { threadKey: targetKey, topicName: targetName });
      } catch (err) {
        logBackendError("validate_unbind_single_failed", err, { threadKey: targetKey, topicName: targetName });
        report.errors++;
      }
    }
  }

  saveRelayState();
  logBackend("validate_and_repair_done", { userId: normalizedUserId, ...report });
  return report;
}
