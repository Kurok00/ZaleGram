import { logBackend, logBackendError } from "../utils/logger.js";
import { ZALO_KEEPALIVE_INTERVAL_MS } from "../config/env.js";

export function stopSessionKeepAlive(session) {
  if (!session?.keepAliveTimer) { logBackend("stopSessionKeepAlive_skipped", { reason: "no_timer" }); return; }
  logBackend("stopSessionKeepAlive", { hadTimer: true });
  clearInterval(session.keepAliveTimer);
  session.keepAliveTimer = null;
  session.keepAliveInFlight = false;
}

export async function runSessionKeepAlive(session, userId) {
  if (!session?.api || typeof session.api.keepAlive !== "function") return false;
  if (session.keepAliveInFlight) return false;

  session.keepAliveInFlight = true;
  try {
    await session.api.keepAlive();
    logBackend("zalo_session_keepalive_ok", { userId: String(userId) });
    return true;
  } catch (error) {
    logBackendError("zalo_session_keepalive_failed", error, { userId: String(userId) });
    return false;
  } finally {
    session.keepAliveInFlight = false;
  }
}

export function ensureSessionKeepAlive(session, userId) {
  if (!session?.api || typeof session.api.keepAlive !== "function") return false;
  if (session.keepAliveTimer) return true;

  session.keepAliveInFlight = false;
  runSessionKeepAlive(session, userId).catch((error) => {
    logBackendError("zalo_session_keepalive_failed", error, { userId: String(userId) });
  });

  session.keepAliveTimer = setInterval(() => {
    runSessionKeepAlive(session, userId).catch((error) => {
      logBackendError("zalo_session_keepalive_failed", error, { userId: String(userId) });
    });
  }, ZALO_KEEPALIVE_INTERVAL_MS);

  logBackend("zalo_session_keepalive_started", {
    userId: String(userId),
    intervalMs: ZALO_KEEPALIVE_INTERVAL_MS,
  });
  return true;
}
