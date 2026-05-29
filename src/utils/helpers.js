export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseChatId(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return null;
  const asNumber = Number(trimmed);
  return Number.isNaN(asNumber) ? trimmed : asNumber;
}

export function parseRelayThreadKey(threadKey) {
  const value = String(threadKey || "");
  if (!value) return { userId: "", threadType: null, threadId: "" };
  const firstColon = value.indexOf(":");
  const lastColon = value.lastIndexOf(":");
  if (firstColon < 0 || lastColon <= firstColon) {
    return { userId: value, threadType: null, threadId: "" };
  }
  const userId = value.slice(0, firstColon);
  const threadType = Number(value.slice(firstColon + 1, lastColon));
  const threadId = value.slice(lastColon + 1);
  return {
    userId,
    threadType: Number.isNaN(threadType) ? null : threadType,
    threadId,
  };
}

export function normalizeSearchText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}
