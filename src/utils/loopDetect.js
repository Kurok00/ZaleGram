import { messageCaptionFromContent, extractZaloMediaFromMessage } from "./formatting.js";

export function recordOutgoingToZalo(session, threadId, threadType, msgPayload, OUTGOING_ECHO_WINDOW_MS) {
  if (!session) return;
  try {
    session.recentOutgoing = session.recentOutgoing || [];
    const msgText = String((msgPayload && msgPayload.msg) || "");
    const attachments = Array.isArray(msgPayload?.attachments)
      ? msgPayload.attachments.map((a) => a.filePath || a.name || String(a)).join("|")
      : "";
    const hash = JSON.stringify({ threadId: String(threadId), threadType: String(threadType), msg: msgText, attachments });
    session.recentOutgoing.push({ hash, ts: Date.now() });
    const cutoff = Date.now() - OUTGOING_ECHO_WINDOW_MS;
    session.recentOutgoing = session.recentOutgoing.filter((e) => e.ts >= cutoff);
  } catch (err) {
    // ignore
  }
}

export function isLikelyLoop(session, message, OUTGOING_ECHO_WINDOW_MS) {
  try {
    if (!session || !Array.isArray(session.recentOutgoing) || session.recentOutgoing.length === 0) return false;
    const msgText = messageCaptionFromContent(message?.data?.content) || (typeof message?.data?.content === "string" ? message.data.content : "") || "";
    const media = extractZaloMediaFromMessage(message);
    const attachments = media ? `${media.kind}:${String(media.source || "")}` : "";
    const hash = JSON.stringify({ threadId: String(message.threadId), threadType: String(message.type), msg: String(msgText), attachments });
    const cutoff = Date.now() - OUTGOING_ECHO_WINDOW_MS;
    return session.recentOutgoing.some((e) => e.hash === hash && e.ts >= cutoff);
  } catch (err) {
    return false;
  }
}
