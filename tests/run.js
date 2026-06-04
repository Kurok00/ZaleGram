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

    const { handleLogin, handleLogout, handleRefresh, handleUnbindCommand, handleCleanup } = await import("../src/handlers/commands.js");
    const { handleTelegramMessage } = await import("../src/handlers/messages.js");
    const { handleTelegramForumMessage } = await import("../src/handlers/forum.js");
    const { validateAndRepairTopics } = await import("../src/features/validator.js");
    const { handleFriendListCommand, handleFriendSearchCommand } = await import("../src/features/friends.js");
    const {
      getSessions, getLoginInProgress,
      getRelayInboxTopics, getRelayFriendListTopics, getRelayThreadTopics,
      getRelayTopicThreads, getRelayTopicAvatarRecords, getRelayMessageIndex,
      getSharedTopicBindings, getGroupNameCache,
      initializeRelayState, findSharedTopicBinding, setSharedTopicBinding,
      saveCredentials, loadCredentials, deleteCredentials,
      setFriendListTopicInfo, deleteFriendListTopicInfo,
    } = await import("../src/models/state.js");

    bot = {
      handleLogin, handleLogout, handleRefresh, handleUnbindCommand, handleCleanup,
      handleTelegramMessage, handleTelegramForumMessage,
      validateAndRepairTopics,
      handleFriendListCommand, handleFriendSearchCommand,
      getSessions, getLoginInProgress,
      getRelayInboxTopics, getRelayFriendListTopics, getRelayThreadTopics,
      getRelayTopicThreads, getRelayTopicAvatarRecords, getRelayMessageIndex,
      getSharedTopicBindings, getGroupNameCache,
      initializeRelayState, findSharedTopicBinding, setSharedTopicBinding,
      saveCredentials, loadCredentials, deleteCredentials,
      setFriendListTopicInfo, deleteFriendListTopicInfo,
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
    // Clear module-level backup timer to allow clean exit
    const { clearRelayStateBackupTimer } = await import("../src/models/state.js");
    if (clearRelayStateBackupTimer) clearRelayStateBackupTimer();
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

  it("isSelf message relay (same topic as non-self)", async () => {
    const userId = 234567890;
    const chatId = 987654321;

    const session = await login(userId, chatId);
    const mockApi = session.api;

    // Incoming message from Alice (non-self) → creates topic for "alice_id"
    mockApi.injectMessage({
      type: 0, threadId: "alice_id",
      uidFrom: "alice_id", dName: "Alice",
      uidTo: "my_id",
      content: "Hello from Alice!",
    });
    await new Promise(r => setTimeout(r, 300));

    // Self message (user sends to Alice on phone) → should go to same topic
    mockApi.injectMessage({
      type: 0, threadId: "alice_id",
      uidFrom: "my_id",
      uidTo: "alice_id", toName: "Alice",
      isSelf: true,
      content: "Reply from phone!",
    });
    await new Promise(r => setTimeout(r, 300));

    const tgState = fakeTg.getState();
    // Both messages should land in the same topic
    const topicIds = new Set(tgState.messages.map(m => m.topicId));
    assert.equal(topicIds.size, 1, "Self and non-self messages go to the same topic");
    assert.ok(tgState.messages.length >= 2, "Both messages are relayed");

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

  it("Zalo sticker relay to Telegram", async () => {
    const userId = 789012345;
    const chatId = 987654321;

    const session = await login(userId, chatId);
    const mockApi = session.api;

    mockApi.injectMessage({
      type: 1, threadId: "st1",
      uidFrom: "ust", dName: "Sticker",
      content: "[Sticker]",
      groupName: "Sticker Group",
      attachments: [{
        type: "sticker",
        data: { stickerId: "12345", src: "http://example.com/sticker.webp" },
      }],
    });
    await new Promise(r => setTimeout(r, 300));

    const tgState = fakeTg.getState();
    // sendStickerToForum -> sendPhoto -> recorded as message with hasPhoto
    const photoMsgs = tgState.messages.filter(m => m.hasPhoto);
    assert.ok(photoMsgs.length > 0, "Sticker should be sent as photo to Telegram");

    await teardown(userId, chatId);
  });

  it("Telegram dice relay to Zalo", async () => {
    const userId = 890123456;
    const chatId = -1001234567890;

    const session = await login(userId, chatId);
    const mockApi = session.api;

    // Create a group relay topic first
    mockApi.injectMessage({
      type: 1, threadId: "dice1",
      uidFrom: "ud", dName: "Dice",
      content: "dice setup",
      groupName: "Dice Group",
    });
    await new Promise(r => setTimeout(r, 300));

    const tgState = fakeTg.getState();
    const relayTopic = Object.entries(tgState.topics).find(([id, t]) => t.name.includes("Dice Group"));

    assert.ok(relayTopic, "Dice relay topic should exist");

    // Send dice message
    const diceMsg = {
      message_id: 1001,
      from: { id: userId, is_bot: false, first_name: "Test" },
      chat: { id: chatId, type: "supergroup" },
      message_thread_id: Number(relayTopic[0]),
      dice: { emoji: "🎲", value: 5 },
      date: Math.floor(Date.now() / 1000),
    };
    await bot.handleTelegramMessage(diceMsg);
    await new Promise(r => setTimeout(r, 300));

    const sent = session.api.getSentMessages();
    const diceSent = sent.find(s => s.payload?.msg === "🎲");
    assert.ok(diceSent, "Dice emoji should be sent to Zalo");

    await teardown(userId, chatId);
  });

  it("/bind group to shared topic", async () => {
    const userId = 901234567;
    const chatId = -1001234567890;

    const session = await login(userId, chatId);
    const mockApi = session.api;

    // Create a group relay topic
    mockApi.injectMessage({
      type: 1, threadId: "bind1",
      uidFrom: "ub", dName: "Bind",
      content: "bind setup",
      groupName: "Bind Group",
    });
    await new Promise(r => setTimeout(r, 300));

    const tgState = fakeTg.getState();
    const relayTopic = Object.entries(tgState.topics).find(([id, t]) => t.name.includes("Bind Group"));
    assert.ok(relayTopic, "Bind relay topic should exist");

    // Send /bind command in the topic
    const bindMsg = {
      message_id: 2001,
      from: { id: userId, is_bot: false, first_name: "Test" },
      chat: { id: chatId, type: "supergroup" },
      message_thread_id: Number(relayTopic[0]),
      text: "/bind SharedGroup",
      date: Math.floor(Date.now() / 1000),
    };
    await bot.handleTelegramMessage(bindMsg);
    await new Promise(r => setTimeout(r, 300));

    const binding = bot.findSharedTopicBinding(userId, "SharedGroup");
    assert.ok(binding, "Shared topic binding should be created");
    assert.equal(binding.topicName, "SharedGroup");

    const tgState2 = fakeTg.getState();
    const sharedTopic = Object.entries(tgState2.topics).find(([id, t]) => t.name === "SharedGroup");
    assert.ok(sharedTopic, "Shared forum topic should exist on Telegram");

    await teardown(userId, chatId);
  });

  it("/cleanup runs without error", async () => {
    const userId = 123098456;
    const chatId = 987654321;

    const session = await login(userId, chatId);
    const mockApi = session.api;

    // Create some relay topics
    mockApi.injectMessage({
      type: 1, threadId: "cl1",
      uidFrom: "ucl", dName: "Clean",
      content: "cleanup test",
      groupName: "Cleanup Group",
    });
    await new Promise(r => setTimeout(r, 300));

    // Direct cleanup call (no stale topics expected)
    await bot.handleCleanup(userId, chatId);
    const tgState = fakeTg.getState();
    assert.ok(tgState.messages.length > 0, "Messages should exist after cleanup");

    await teardown(userId, chatId);
  });

  it("/friends command with mock friends", async () => {
    const userId = 234567111;
    const chatId = 123456; // non-forum chat ID

    const session = await login(userId, chatId);
    // Populate mock friends
    session.api._friends = [
      { userId: "f1", displayName: "Alice" },
      { userId: "f2", displayName: "Bob" },
      { userId: "f3", displayName: "Charlie" },
    ];

    const friendsMsg = {
      message_id: 3001,
      from: { id: userId, is_bot: false, first_name: "Test" },
      chat: { id: chatId, type: "private" },
      text: "/friends",
      date: Math.floor(Date.now() / 1000),
    };
    await bot.handleTelegramMessage(friendsMsg);
    await new Promise(r => setTimeout(r, 300));

    const tgState = fakeTg.getState();
    const hasFriendListTopic = Object.values(tgState.topics).some(t => t.name === "Friend List");
    assert.ok(hasFriendListTopic, "Friend List topic should be created");

    await teardown(userId, chatId);
  });

  it("deleteFriendListTopicInfo clears friend_list relay thread key", async () => {
    const userId = 99887766;
    const threadKey = `friend_list:${userId}`;
    const topicInfo = { topicId: 4321, topicName: "Friend List", userId: String(userId), kind: "friend_list" };

    bot.getRelayThreadTopics().set(threadKey, topicInfo);
    bot.setFriendListTopicInfo(userId, topicInfo);
    assert.ok(bot.getRelayThreadTopics().has(threadKey), "friend_list thread key should exist before delete");

    bot.deleteFriendListTopicInfo(userId, "test_cleanup");
    assert.ok(!bot.getRelayThreadTopics().has(threadKey), "friend_list thread key should be removed");
  });

  it("duplicate group messages create only one topic", async () => {
    const userId = 345678222;
    const chatId = -1001234567890;

    const session = await login(userId, chatId);
    const mockApi = session.api;

    // Inject two messages for the same group (same threadId)
    mockApi.injectMessage({
      type: 1, threadId: "dup1",
      uidFrom: "ud1", dName: "First",
      content: "first message",
      groupName: "Dupe Group",
    });
    await new Promise(r => setTimeout(r, 100));

    mockApi.injectMessage({
      type: 1, threadId: "dup1",
      uidFrom: "ud2", dName: "Second",
      content: "second message",
      groupName: "Dupe Group",
    });
    await new Promise(r => setTimeout(r, 300));

    const tgState = fakeTg.getState();
    const groupTopics = Object.values(tgState.topics).filter(t => t.name.includes("Dupe Group"));
    assert.equal(groupTopics.length, 1, "Should have exactly 1 topic for the group");

    await teardown(userId, chatId);
  });
});
