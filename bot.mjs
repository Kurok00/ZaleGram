import http from "node:http";
import { logBackend, logBackendError } from "./src/utils/logger.js";
import { PORT, ADMIN_CHAT_ID, HEALTH_PING_INTERVAL_MS, RENDER_KEEPALIVE_URL, RENDER_KEEPALIVE_INTERVAL_MS, POLLING_CONFLICT_BACKOFF_MS, POLLING_CONFLICT_LOG_INTERVAL_MS } from "./src/config/env.js";
import { initializeRelayState } from "./src/models/state.js";
import { tg } from "./src/services/telegram.js";
import { handleTelegramMessage } from "./src/handlers/messages.js";
import { handleCallbackQuery } from "./src/handlers/forum.js";
import { isTelegramPollingConflict } from "./src/services/telegram.js";
import { sleep } from "./src/utils/helpers.js";
import { sendAdminMessage } from "./src/services/telegram.js";

// --- HTTP Server (Render keepalive) ---
http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("ZaleGram OK");
}).listen(PORT, () => {
  logBackend("http_server_started", { port: PORT });
});

// --- Periodic health heartbeat ---
if (ADMIN_CHAT_ID) {
  setInterval(() => {
    try {
      sendAdminMessage(`✅ ZaleGram bot is alive. Uptime: ${Math.floor(process.uptime())}s`);
    } catch (e) {
      console.error('Health ping failed:', e);
    }
  }, HEALTH_PING_INTERVAL_MS);
}

// --- Render keepalive ---
async function pingRenderKeepAlive() {
  if (!RENDER_KEEPALIVE_URL) return;
  try {
    const fetch = (await import("node-fetch")).default;
    const response = await fetch(RENDER_KEEPALIVE_URL, { method: "GET" });
    logBackend("render_keepalive_ping", {
      url: RENDER_KEEPALIVE_URL,
      status: response.status,
      ok: response.ok,
    });
  } catch (error) {
    logBackendError("render_keepalive_ping_failed", error, { url: RENDER_KEEPALIVE_URL });
  }
}

if (RENDER_KEEPALIVE_URL) {
  setTimeout(() => {
    pingRenderKeepAlive().catch((error) => {
      logBackendError("render_keepalive_ping_failed", error, { url: RENDER_KEEPALIVE_URL });
    });
  }, 10_000);

  setInterval(() => {
    pingRenderKeepAlive().catch((error) => {
      logBackendError("render_keepalive_ping_failed", error, { url: RENDER_KEEPALIVE_URL });
    });
  }, RENDER_KEEPALIVE_INTERVAL_MS);
}

// --- Global error handlers ---
process.on('uncaughtException', async (err) => {
  console.error('Uncaught exception:', err);
  try {
    await sendAdminMessage(`⚠️ ZaleGram bot crashed with uncaught exception:\n${String(err && err.stack ? err.stack : err)}`);
  } catch (_) {}
  process.exit(1);
});

process.on('unhandledRejection', async (reason) => {
  console.error('Unhandled rejection:', reason);
  try {
    await sendAdminMessage(`⚠️ ZaleGram bot unhandled promise rejection:\n${String(reason)}`);
  } catch (_) {}
});

// --- Main polling loop ---
async function run() {
  let offset = 0;
  try {
    const bootstrapUpdates = await tg("getUpdates", { offset: -1, timeout: 0 });
    if (bootstrapUpdates.length > 0) {
      offset = bootstrapUpdates[bootstrapUpdates.length - 1].update_id + 1;
      logBackend("run_bootstrap_offset", { offset, skipped: bootstrapUpdates.length });
    }
  } catch (err) {
    logBackendError("run_bootstrap_offset_failed", err);
  }

  let lastConflictLogAt = 0;
  while (true) {
    try {
      const updates = await tg("getUpdates", {
        offset,
        timeout: 30,
        allowed_updates: ["message", "callback_query"],
      });

      for (const upd of updates) {
        offset = upd.update_id + 1;
        if (upd.message) {
          await handleTelegramMessage(upd.message);
        } else if (upd.callback_query) {
          await handleCallbackQuery(upd.callback_query);
        }
      }
    } catch (error) {
      if (isTelegramPollingConflict(error)) {
        const now = Date.now();
        if (now - lastConflictLogAt >= POLLING_CONFLICT_LOG_INTERVAL_MS) {
          lastConflictLogAt = now;
          logBackend("telegram_polling_conflict", {
            error: error.description,
            backoffMs: POLLING_CONFLICT_BACKOFF_MS,
            hint: "Another process is calling getUpdates with the same TELEGRAM_BOT_TOKEN. Stop duplicate Render services/local bots or rotate the token.",
            renderServiceId: process.env.RENDER_SERVICE_ID || null,
            renderInstanceId: process.env.RENDER_INSTANCE_ID || null,
            renderGitCommit: process.env.RENDER_GIT_COMMIT || null,
          });
        }
        await sleep(POLLING_CONFLICT_BACKOFF_MS);
        continue;
      }

      logBackendError("telegram_polling_error", error);
      await sleep(1500);
    }
  }
}

// --- Bootstrap ---
initializeRelayState().then(run).catch((err) => {
  console.error(err);
  process.exit(1);
});
