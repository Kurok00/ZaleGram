import fs from "node:fs";
import path from "node:path";
import { parseChatId } from "../utils/helpers.js";
import { REPO_ROOT, ensureCredentialsDir } from "./paths.js";

export function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  }
}

// Load .env on import
loadEnvFile(path.join(REPO_ROOT, ".env"));

// Validate required token
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
if (!TELEGRAM_BOT_TOKEN) {
  throw new Error("Missing TELEGRAM_BOT_TOKEN in environment.");
}

export { TELEGRAM_BOT_TOKEN };

export const FORUM_CHAT_ID = parseChatId(process.env.TELEGRAM_FORUM_CHAT_ID);
export const TELEGRAM_STATE_BACKUP_TOPIC_ID = parseChatId(process.env.TELEGRAM_STATE_BACKUP_TOPIC_ID);
export const ADMIN_CHAT_ID = parseChatId(process.env.TELEGRAM_ADMIN_CHAT_ID) || FORUM_CHAT_ID || null;

export const POLLING_CONFLICT_BACKOFF_MS = Number(process.env.POLLING_CONFLICT_BACKOFF_MS || 30_000);
export const POLLING_CONFLICT_LOG_INTERVAL_MS = Number(process.env.POLLING_CONFLICT_LOG_INTERVAL_MS || 60_000);
export const RENDER_KEEPALIVE_INTERVAL_MS = Number(process.env.RENDER_KEEPALIVE_INTERVAL_MS || 9 * 60 * 1000);
export const RENDER_KEEPALIVE_URL = String(
  process.env.RENDER_KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL || ""
).trim();
export const ZALO_KEEPALIVE_INTERVAL_MS = Number(process.env.ZALO_KEEPALIVE_INTERVAL_MS || 30 * 60 * 1000);
export const OUTGOING_ECHO_WINDOW_MS = Number(process.env.OUTGOING_ECHO_WINDOW_MS || 8_000);
export const AVATAR_AUTO_REFRESH_INTERVAL_MS = Number(process.env.AVATAR_AUTO_REFRESH_INTERVAL_MS || 6 * 60 * 60 * 1000);
export const AVATAR_REFRESH_TTL_MS = Number(process.env.AVATAR_REFRESH_TTL_MS || 60 * 60 * 1000);
export const HEALTH_PING_INTERVAL_MS = Number(process.env.HEALTH_PING_INTERVAL_MS || 2 * 60 * 60 * 1000);
export const LOGIN_DEDUP_WINDOW_MS = 60_000;
export const PORT = Number(process.env.PORT || 3000);

ensureCredentialsDir();
