import { ThreadType } from "zca-js";
import { logBackend } from "./logger.js";

export function resolvedThreadIdForZaloMessage(message) {
  const type = Number(message?.type);
  if (type === Number(ThreadType.User)) {
    const uidFrom = String(message?.data?.uidFrom || "");
    const uidTo = String(message?.data?.uidTo || "");
    const rawThreadId = String(message?.threadId || "");

    // Use conversation partner's ID for consistent threadKey regardless of isSelf.
    // Self (Me → Alice): partner = uidTo (Alice)
    // Non-self (Alice → Me): partner = uidFrom (Alice)
    if (message?.isSelf) {
      const resolvedId = uidTo || rawThreadId || uidFrom || "";
      logBackend("zalo_self_thread_resolution", {
        threadId: rawThreadId || null,
        uidFrom: uidFrom || null,
        uidTo: uidTo || null,
        resolvedThreadId: resolvedId,
      });
      return resolvedId;
    }
    return uidFrom || rawThreadId || uidTo || "";
  }

  return String(message?.threadId || "");
}

export function topicInfoForReply(message, relayMessageIndex) {
  const replyMessageId = message?.reply_to_message?.message_id;
  if (!replyMessageId) {
    logBackend("bind_reply_lookup_skipped", {
      messageId: message?.message_id || null,
      reason: "no_reply_to_message",
    });
    return null;
  }

  const replyInfo = relayMessageIndex.get(String(replyMessageId)) || null;
  logBackend("bind_reply_lookup", {
    messageId: message?.message_id || null,
    replyMessageId: String(replyMessageId),
    found: !!replyInfo,
    replyInfo: replyInfo
      ? {
          userId: replyInfo.userId ?? null,
          threadKey: replyInfo.threadKey,
          threadType: replyInfo.threadType ?? null,
          threadId: replyInfo.threadId ?? null,
          senderId: replyInfo.senderId ?? null,
          senderName: replyInfo.senderName || null,
        }
      : null,
    indexedMessageIds: Array.from(relayMessageIndex.keys()).slice(-20),
  });
  return replyInfo;
}
