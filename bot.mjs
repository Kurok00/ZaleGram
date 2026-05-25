import fs from "node:fs";
import fetch from "node-fetch";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Zalo, LoginQRCallbackEventType } from "zca-js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = __dirname;
const CREDENTIALS_DIR = path.join(REPO_ROOT, "credentials");

function loadEnvFile(filePath) {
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

loadEnvFile(path.join(REPO_ROOT, ".env"));

const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
if (!TELEGRAM_BOT_TOKEN) {
  throw new Error("Missing TELEGRAM_BOT_TOKEN in environment.");
}

if (!fs.existsSync(CREDENTIALS_DIR)) {
  fs.mkdirSync(CREDENTIALS_DIR, { recursive: true });
}

const sessions = new Map();
const loginInProgress = new Set();

function credentialsPathOf(userId) {
  return path.join(CREDENTIALS_DIR, `${userId}.json`);
}

function saveCredentials(userId, credentials) {
  fs.writeFileSync(credentialsPathOf(userId), JSON.stringify(credentials, null, 2), "utf8");
}

function loadCredentials(userId) {
  const p = credentialsPathOf(userId);
  if (!fs.existsSync(p)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!parsed?.imei || !parsed?.userAgent || !parsed?.cookie) return null;
    return parsed;
  } catch {
    return null;
  }
}

function deleteCredentials(userId) {
  const p = credentialsPathOf(userId);
  if (fs.existsSync(p)) fs.unlinkSync(p);
}

async function tg(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram API error (${method}): ${data.description || "unknown"}`);
  }
  return data.result;
}

async function sendMessage(chatId, text) {
  return tg("sendMessage", { chat_id: chatId, text });
}

async function sendPhoto(chatId, base64Png, caption) {
  const dataUri = `data:image/png;base64,${base64Png}`;
  return tg("sendPhoto", { chat_id: chatId, photo: dataUri, caption });
}

async function ensureSession(userId, chatId) {
  const existing = sessions.get(userId);
  if (existing) return existing;

  const credentials = loadCredentials(userId);
  if (!credentials) return null;

  try {
    const zalo = new Zalo();
    const api = await zalo.login(credentials);
    sessions.set(userId, {
      api,
      createdAt: new Date().toISOString(),
      credentials,
    });
    await sendMessage(chatId, "Đã khôi phục phiên Zalo từ credentials đã lưu.");
    return sessions.get(userId);
  } catch {
    deleteCredentials(userId);
    return null;
  }
}

async function handleStart(chatId) {
  await sendMessage(
    chatId,
    "Xin chào!\n" +
      "Dùng các lệnh:\n" +
      "/login - Đăng nhập Zalo bằng QR theo cách zca-js\n" +
      "/status - Kiểm tra trạng thái phiên\n" +
      "/logout - Xóa phiên đăng nhập"
  );
}

async function handleLogin(userId, chatId) {
  if (loginInProgress.has(userId)) {
    await sendMessage(chatId, "Bạn đang có phiên /login chạy dở. Vui lòng đợi hoàn tất.");
    return;
  }

  loginInProgress.add(userId);

  try {
    const session = await ensureSession(userId, chatId);
    if (session) {
      await sendMessage(chatId, "Bạn đã đăng nhập sẵn. Dùng /status để kiểm tra.");
      return;
    }

    await sendMessage(chatId, "Bắt đầu tạo QR đăng nhập Zalo...");

    const zalo = new Zalo();
    let latestCredentials = null;

    const api = await zalo.loginQR({}, async (event) => {
      switch (event.type) {
        case LoginQRCallbackEventType.QRCodeGenerated:
          await sendPhoto(
            chatId,
            event.data.image,
            "Quét QR trong app Zalo để đăng nhập."
          );
          break;
        case LoginQRCallbackEventType.QRCodeScanned:
          await sendMessage(chatId, `Đã quét QR: ${event.data.display_name}. Xác nhận trên điện thoại...`);
          break;
        case LoginQRCallbackEventType.QRCodeExpired:
          await sendMessage(chatId, "QR đã hết hạn. Vui lòng chạy lại /login.");
          break;
        case LoginQRCallbackEventType.QRCodeDeclined:
          await sendMessage(chatId, "Bạn đã từ chối QR login. Hãy chạy lại /login nếu muốn thử lại.");
          break;
        case LoginQRCallbackEventType.GotLoginInfo:
          latestCredentials = {
            cookie: event.data.cookie,
            imei: event.data.imei,
            userAgent: event.data.userAgent,
          };
          break;
        default:
          break;
      }
    });

    await api.fetchAccountInfo();

    const createdAt = new Date().toISOString();
    sessions.set(userId, {
      api,
      createdAt,
      credentials: latestCredentials,
    });

    if (latestCredentials) {
      saveCredentials(userId, latestCredentials);
    }

    await sendMessage(chatId, "Đăng nhập Zalo thành công (zca-js).\nCredentials đã được lưu để tái sử dụng.");
  } catch (error) {
    console.error("Login failed:", error);
    await sendMessage(chatId, "Đăng nhập thất bại. Vui lòng chạy /login để thử lại.");
  } finally {
    loginInProgress.delete(userId);
  }
}

async function handleStatus(userId, chatId) {
  const session = (await ensureSession(userId, chatId)) || sessions.get(userId);
  if (!session) {
    await sendMessage(chatId, "Bạn chưa đăng nhập. Dùng /login để đăng nhập bằng QR.");
    return;
  }

  await sendMessage(chatId, `Đang đăng nhập Zalo.\nThời điểm tạo phiên: ${session.createdAt}`);
}

async function handleLogout(userId, chatId) {
  sessions.delete(userId);
  deleteCredentials(userId);
  await sendMessage(chatId, "Đã logout và xóa credentials đã lưu.");
}

async function handleCommand(message) {
  const text = (message?.text || "").trim();
  const chatId = message?.chat?.id;
  const userId = message?.from?.id;
  if (!text || !chatId || !userId) return;

  if (text.startsWith("/start")) return handleStart(chatId);
  if (text.startsWith("/login")) return handleLogin(userId, chatId);
  if (text.startsWith("/status")) return handleStatus(userId, chatId);
  if (text.startsWith("/logout")) return handleLogout(userId, chatId);

  return sendMessage(chatId, "Lệnh không hợp lệ. Dùng /start để xem hướng dẫn.");
}

async function run() {
  let offset = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      const updates = await tg("getUpdates", {
        offset,
        timeout: 30,
        allowed_updates: ["message"],
      });

      for (const upd of updates) {
        offset = upd.update_id + 1;
        if (upd.message) {
          // no-await-in-loop intentionally to keep command order per update
          await handleCommand(upd.message);
        }
      }
    } catch (error) {
      console.error("Polling error:", error);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
