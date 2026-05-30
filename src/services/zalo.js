import fs from "node:fs";
import { Zalo, ThreadType } from "zca-js";
import sharp from "sharp";
import { logBackend, logBackendError } from "../utils/logger.js";
import { recordOutgoingToZalo } from "../utils/loopDetect.js";
import { OUTGOING_ECHO_WINDOW_MS } from "../config/env.js";

async function imageMetadataGetter(filePath) {
  const data = await fs.promises.readFile(filePath);
  const metadata = await sharp(data).metadata();
  return {
    width: metadata.width,
    height: metadata.height,
    size: metadata.size || data.byteLength,
  };
}

export async function makeZalo() {
  let ZaloClass;
  if (process.env.MOCK_ZALO === 'true' || process.env.MOCK_ZALO === '1') {
    const mod = await import("../../tests/mock-zalo.js");
    ZaloClass = mod.MockZalo || mod.default;
    logBackend("makeZalo_mock", { mockModule: "../../tests/mock-zalo.js" });
  } else {
    const mod = await import("zca-js");
    ZaloClass = mod.Zalo;
    logBackend("makeZalo_real");
  }
  return new ZaloClass({ imageMetadataGetter, selfListen: true });
}

export async function sendToZalo(session, payload, threadId, threadType) {
  logBackend("zalo_send_attempt", {
    threadId: String(threadId),
    threadType: Number(threadType),
    hasText: !!String(payload?.msg || ""),
    textLength: String(payload?.msg || "").length,
    hasAttachments: Array.isArray(payload?.attachments) && payload.attachments.length > 0,
  });
  const res = await session.api.sendMessage(payload, threadId, threadType);
  try {
    recordOutgoingToZalo(session, threadId, threadType, payload, OUTGOING_ECHO_WINDOW_MS);
  } catch (e) {}
  logBackend("zalo_send_success", {
    threadId: String(threadId),
    threadType: Number(threadType),
    hasText: !!String(payload?.msg || ""),
    textLength: String(payload?.msg || "").length,
    hasAttachments: Array.isArray(payload?.attachments) && payload.attachments.length > 0,
  });
  return res;
}

export async function resolveGroupName(session, userId, message) {
  const { getGroupNameCache } = await import("../models/state.js");
  const groupNameCache = getGroupNameCache();
  const groupId = String(message?.threadId || "");
  const cacheKey = `${String(userId || "")}:${String(groupId)}`;
  if (groupNameCache.has(cacheKey)) {
    return groupNameCache.get(cacheKey);
  }

  const messageGroupName =
    (typeof message?.data?.groupName === "string" && message.data.groupName.trim()) ||
    "";
  if (messageGroupName && messageGroupName !== groupId) {
    groupNameCache.set(cacheKey, messageGroupName);
    return messageGroupName;
  }

  if (session?.api?.getGroupInfo && groupId) {
    try {
      const groupInfo = await session.api.getGroupInfo(groupId);
      const resolved =
        groupInfo?.gridInfoMap?.[groupId]?.name ||
        "";
      if (resolved) {
        groupNameCache.set(cacheKey, resolved);
        return resolved;
      }
    } catch (error) {
      logBackendError("group_name_fetch_failed", error, {
        groupId,
        userId: userId || null,
      });
    }
  }

  const fallback = groupId || "Nhóm Zalo";
  groupNameCache.set(cacheKey, fallback);
  return fallback;
}

export async function fetchAllFriends(session) {
  logBackend("fetchAllFriends_from_zalo", {});
  const rawFriends = await session.api.getAllFriends();
  const { normalizeFriendCollection } = await import("../features/friends.js");
  const friends = normalizeFriendCollection(rawFriends)
    .filter((friend) => friend && friend.userId)
    .map((friend) => ({
      ...friend,
      userId: String(friend.userId),
    }))
    .sort((left, right) => friendDisplayName(left).localeCompare(friendDisplayName(right), "vi"));
  return friends;
}

function friendDisplayName(friend) {
  return (
    String(friend?.displayName || friend?.zaloName || friend?.username || friend?.phoneNumber || friend?.userId || "Bạn bè")
      .trim() || "Bạn bè"
  );
}

export async function fetchZaloAvatarSource(session, avatarTarget) {
  if (!session?.api) return null;
  if (!avatarTarget?.threadId) return null;

  if (Number(avatarTarget.threadType) === Number(ThreadType.Group)) {
    if (typeof session.api.getGroupInfo !== "function") return null;
    const groupInfoResponse = await session.api.getGroupInfo(avatarTarget.threadId);
    const groupInfo =
      groupInfoResponse?.gridInfoMap?.[avatarTarget.threadId] ||
      Object.values(groupInfoResponse?.gridInfoMap || {})[0] ||
      null;
    return normalizeAvatarSource(groupInfo?.fullAvt || groupInfo?.avt || groupInfo?.avatar);
  }

  logBackend("fetchZaloAvatarSource", { threadId: avatarTarget.threadId, threadType: avatarTarget.threadType });
  if (typeof session.api.getUserInfo !== "function") return null;
  const userInfoResponse = await session.api.getUserInfo(avatarTarget.threadId);
  const profile =
    userInfoResponse?.changed_profiles?.[avatarTarget.threadId] ||
    userInfoResponse?.changed_profiles?.[String(avatarTarget.threadId)] ||
    Object.values(userInfoResponse?.changed_profiles || {})[0] ||
    null;
  return normalizeAvatarSource(profile?.avatar || profile?.bgavatar || profile?.cover);
}

function normalizeAvatarSource(value) {
  const source = String(value || "").trim();
  return source || null;
}
