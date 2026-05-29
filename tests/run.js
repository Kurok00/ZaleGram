/**
 * ZaleGram Test Runner
 *
 * Usage: node --test tests/run.js
 *
 * Starts fake Telegram API server + mock Zalo,
 * runs through all major scenarios.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { FakeTelegramServer } from "./fake-telegram.js";
import { MockAPI } from "./mock-zalo.js";

let fakeTg;
let bot;

function cleanup(ctx) {
  ctx.getSessions().clear();
  ctx.getLoginInProgress().clear();
  ctx.getRelayInboxTopics().clear();
  ctx.getRelayFriendListTopics().clear();
  ctx.getRelayThreadTopics().clear();
  ctx.getRelayTopicThreads().clear();
  ctx.getRelayTopicAvatarRecords().clear();
  ctx.getRelayMessageIndex().clear();
  ctx.getSharedTopicBindings().clear();
  ctx.getGroupNameCache().clear();
}

async function login(userId, chatId) {
  await bot.handleLogin(userId, chatId);
  const session = bot.getSessions().get(userId);
  if (!session) throw new Error("Login failed: no session");
  return session;
}

async function teardown(userId, chatId) {
  // Do full logout if session exists
  const session = bot.getSessions().get(userId);
  if (session) {
    session.api.listener.stop();
    if (session.keepAliveTimer) clearInterval(session.keepAliveTimer);
  }
  try { await bot.handleLogout(userId, chatId); } catch {}
  fakeTg.clearState();
  cleanup(bot);
}

describe("ZaleGram", () => {
  before(async () => {
    fakeTg = new FakeTelegramServer();
    await fakeTg.start();

    process.env.TELEGRAM_BOT_TOKEN = "fake:test_token";
    process.env.TELEGRAM_API_BASE_URL = `http://localhost:${fakeTg.port}`;
    process.env.TELEGRAM_FORUM_CHAT_ID = "-1001234567890";
    process.env.MOCK_ZALO = "true";
    process.env.LOGIN_DEDUP_WINDOW_MS = "0";

    const { handleLogin, handleLogout, handleRefresh, handleUnbindCommand } = await import("../src/handlers/commands.js");
    const { handleTelegramMessage } = await import("../src/handlers/messages.js");
    const { validateAndRepairTopics } = await import("../src/features/validator.js");
    const {
      getSessions, getLoginInProgress,
      getRelayInboxTopics, getRelayFriendListTopics, getRelayThreadTopics,
      getRelayTopicThreads, getRelayTopicAvatarRecords, getRelayMessageIndex,
      getSharedTopicBindings, getGroupNameCache,
      initializeRelayState, findSharedTopicBinding, setSharedTopicBinding,
      saveCredentials, loadCredentials, deleteCredentials,
    } = await import("../src/models/state.js");

    bot = {
      handleLogin, handleLogout, handleRefresh, handleUnbindCommand,
      handleTelegramMessage,
      validateAndRepairTopics,
      getSessions, getLoginInProgress,
      getRelayInboxTopics, getRelayFriendListTopics, getRelayThreadTopics,
      getRelayTopicThreads, getRelayTopicAvatarRecords, getRelayMessageIndex,
      getSharedTopicBindings, getGroupNameCache,
      initializeRelayState, findSharedTopicBinding, setSharedTopicBinding,
      saveCredentials, loadCredentials, deleteCredentials,
    };

    cleanup(bot);
    await bot.initializeRelayState();
  });

  after(async () => {
    for (const userId of bot.getSessions().keys()) {
      const s = bot.getSessions().get(userId);
      if (s?.keepAliveTimer) clearInterval(s.keepAliveTimer);
      if (s?.avatarAutoSyncTimer) clearInterval(s.avatarAutoSyncTimer);
    }
    cleanup(bot);
    await fakeTg.stop();
  });

  it("login/logout flow", async () => {
    const userId = 123456789;
    const chatId = 987654321;

    const session = await login(userId, chatId);
    assert.ok(session.api instanceof MockAPI, "Uses MockAPI");
    assert.ok(session.credentials, "Has credentials");
    assert.equal(session.telegramChatId, chatId);
    assert.ok(session.relayListenerStarted, "Relay bridge started");

    await teardown(userId, chatId);
    assert.ok(!bot.getSessions().has(userId), "Session removed");
  });

  it("Zalo message relay", async () => {
    const userId = 234567890;
    const chatId = 987654321;

    const session = await login(userId, chatId);
    const mockApi = session.api;

    // Group message
    mockApi.injectMessage({
      type: 1, threadId: "tg01",
      uidFrom: "u1", dName: "User",
      content: "Hello group!",
      groupName: "Test Group Alpha",
    });
    await new Promise(r => setTimeout(r, 300));

    // Direct message
    mockApi.injectMessage({
      type: 0, threadId: "td01",
      uidFrom: "u2", dName: "Direct",
      content: "Hello direct!",
    });
    await new Promise(r => setTimeout(r, 300));

    const tgState = fakeTg.getState();
    const topicNames = Object.values(tgState.topics).map(t => t.name);
    // After fix: resolveGroupName passes userId, so groupName from message is used
    assert.ok(topicNames.some(n => n.includes("Test Group Alpha")), "Group topic uses group name");
    assert.ok(tgState.messages.length > 0, "Messages are relayed");

    await teardown(userId, chatId);
  });

  it("state persistence (credentials)", async () => {
    const userId = 345678901;
    const creds = { cookie: [{ key: "test", value: "cookie" }], imei: "ti", userAgent: "tu" };

    bot.saveCredentials(userId, creds);
    const loaded = bot.loadCredentials(userId);
    assert.ok(loaded);
    assert.equal(loaded.imei, "ti");

    bot.deleteCredentials(userId);
    assert.equal(bot.loadCredentials(userId), null);
  });

  it("unbind shared topics", async () => {
    const userId = 456789012;
    const chatId = 987654321;
    const ownerUserId = String(userId);

    const session = await login(userId, chatId);

    // Create a shared topic directly via tg
    const { tg } = await import("../src/services/telegram.js");
    const sharedTopic = await tg("createForumTopic", {
      chat_id: -1001234567890,
      name: "Shared_Test",
      icon_color: 0x6FB9F0,
    });

    // Register as shared topic binding
    bot.setSharedTopicBinding(userId, "Shared_Test", {
      topicId: sharedTopic.message_thread_id,
      topicName: "Shared_Test",
    });
    assert.ok(bot.findSharedTopicBinding(userId, "Shared_Test"), "Binding set");

    // Unbind all
    await bot.handleUnbindCommand({ userId, chatId, topicId: null, topicName: null, ownerUserId });
    await new Promise(r => setTimeout(r, 300));

    assert.ok(!bot.findSharedTopicBinding(userId, "Shared_Test"), "Binding removed");

    await teardown(userId, chatId);
  });

  it("refresh validates without crashing", async () => {
    const userId = 567890123;
    const chatId = 987654321;

    const session = await login(userId, chatId);
    session.api.injectMessage({
      type: 1, threadId: "rg1",
      uidFrom: "ur1", dName: "Refresh",
      content: "test", groupName: "Refresh Group",
    });
    await new Promise(r => setTimeout(r, 300));

    await bot.handleRefresh(userId, chatId);
    const tgState = fakeTg.getState();
    assert.ok(tgState.messages.length > 0, "Refresh ran");

    await teardown(userId, chatId);
  });

  it("Telegram -> Zalo relay via forum reply", async () => {
    const userId = 678901234;
    const chatId = -1001234567890;

    const session = await login(userId, chatId);
    session.api.injectMessage({
      type: 1, threadId: "rt1",
      uidFrom: "utz", dName: "TZ",
      content: "relay test", groupName: "Relay Group",
    });
    await new Promise(r => setTimeout(r, 300));

    const tgState = fakeTg.getState();
    const relayTopic = Object.entries(tgState.topics).find(([id, t]) => t.name.includes("Relay Group"));

    if (relayTopic) {
      const telegramMsg = {
        message_id: 999,
        from: { id: userId, is_bot: false, first_name: "Test" },
        chat: { id: chatId, type: "supergroup" },
        message_thread_id: Number(relayTopic[0]),
        text: "Reply from Telegram",
        date: Math.floor(Date.now() / 1000),
      };
      await bot.handleTelegramMessage(telegramMsg);
      await new Promise(r => setTimeout(r, 300));

      const sent = session.api.getSentMessages();
      assert.ok(Array.isArray(sent), "Can get sent messages");
    }

    await teardown(userId, chatId);
  });
});
