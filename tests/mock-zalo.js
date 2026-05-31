import { EventEmitter } from "node:events";

export const ThreadType = { User: 0, Group: 1 };
export const LoginQRCallbackEventType = {
  QRCodeGenerated: 0,
  QRCodeExpired: 1,
  QRCodeScanned: 2,
  QRCodeDeclined: 3,
  GotLoginInfo: 4,
};

let nextMsgId = 1000;
let nextTopicId = 5000;

export class MockAPI {
  constructor(opts = {}) {
    this.listener = new EventEmitter();
    this.listener.started = false;
    this.listener.start = () => { this.listener.started = true; };
    this.listener.stop = () => { this.listener.started = false; };
    this._opts = opts;
    this._friends = opts.friends || [];
    this._groups = opts.groups || {};
    this._users = opts.users || {};
    this._ownId = opts.ownId || "123456789";
    this._sentMessages = [];
    this._autoEvents = [];
    this._autoEventInterval = null;
  }

  injectMessage(msg) {
    this.listener.emit("message", {
      type: msg.type ?? ThreadType.User,
      threadId: msg.threadId || "thread_1",
      isSelf: msg.isSelf ?? false,
      data: {
        msgId: String(++nextMsgId),
        cliMsgId: String(nextMsgId),
        uidFrom: msg.uidFrom || "sender_1",
        uidTo: msg.uidTo || "recipient_1",
        dName: msg.dName || "Test User",
        content: msg.content ?? "test message",
        ts: String(Date.now()),
        msgType: "text",
        attachments: msg.attachments || [],
        groupName: msg.groupName || undefined,
        ...msg.data,
      },
    });
  }

  injectError(err) {
    this.listener.emit("error", err);
  }

  startAutoEvents(events, intervalMs = 500) {
    this._autoEvents = events;
    let idx = 0;
    this._autoEventInterval = setInterval(() => {
      if (idx >= this._autoEvents.length) return;
      const ev = this._autoEvents[idx++];
      if (ev.type === "message") this.injectMessage(ev.payload);
      if (ev.type === "error") this.injectError(ev.payload);
    }, intervalMs);
  }

  stopAutoEvents() {
    if (this._autoEventInterval) clearInterval(this._autoEventInterval);
  }

  getSentMessages() { return this._sentMessages; }

  async sendMessage(payload, threadId, threadType) {
    const result = { message: { msgId: ++nextMsgId }, attachment: [] };
    const stickerId = payload?.stickerId || null;
    this._sentMessages.push({ payload, threadId, threadType, stickerId, result });
    return result;
  }

  async sendSticker(stickerId, threadId, threadType) {
    const result = { message: { msgId: ++nextMsgId }, attachment: [] };
    this._sentMessages.push({ stickerId, threadId, threadType, result });
    return result;
  }

  async getStickersDetail(stickerId) {
    const ids = Array.isArray(stickerId) ? stickerId : [stickerId];
    return ids.map(id => ({
      id: Number(id),
      cateId: 0,
      type: 0,
      text: "",
      uri: "",
      fkey: 0,
      status: 1,
      stickerUrl: `http://example.com/sticker_${id}.webp`,
      stickerSpriteUrl: "",
      stickerWebpUrl: null,
      totalFrames: 0,
      duration: 0,
      effectId: 0,
      checksum: "",
      ext: 0,
      source: 0,
      fss: null,
      fssInfo: null,
      version: 0,
      extInfo: null,
    }));
  }

  async getAllFriends() {
    return this._friends;
  }

  async getGroupInfo(groupId) {
    const info = this._groups[groupId] || {
      groupId,
      name: `Fake Group ${groupId}`,
      desc: "",
      type: 0,
      creatorId: "creator_1",
      avt: "",
      fullAvt: "",
      memberIds: ["123456789", "member_2"],
      adminIds: ["123456789"],
      totalMember: 2,
    };
    return { gridInfoMap: { [groupId]: info } };
  }

  async getUserInfo(userId) {
    const profile = this._users[userId] || {
      userId: String(userId),
      displayName: `User ${userId}`,
      zaloName: `User ${userId}`,
      username: `user_${userId}`,
      avatar: "",
      bgavatar: "",
      cover: "",
      gender: 0,
    };
    return { changed_profiles: { [userId]: profile } };
  }

  async fetchAccountInfo() {
    return {
      profile: {
        userId: this._ownId,
        displayName: "Mock User",
        zaloName: "Mock User",
        username: "mock_user",
        avatar: "",
      },
    };
  }

  async keepAlive() {
    return { config_vesion: 1 };
  }

  getOwnId() {
    return this._ownId;
  }
}

export class MockZalo {
  constructor(options) {
    this._options = options;
    this._loginQRCalled = false;
    this._loginCalled = false;
  }

  async login(credentials) {
    this._loginCalled = true;
    this._credentials = credentials;
    return new MockAPI({ ownId: "123456789" });
  }

  async loginQR(options, callback) {
    this._loginQRCalled = true;
    const QRCodeGeneratedData = {
      code: "mock_qr_code",
      image: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      options: { qrPath: undefined },
      token: "mock_token",
    };
    const actions = {
      saveToFile: () => {},
      retry: () => {},
      abort: () => {},
    };

    if (callback) {
      await callback({ type: LoginQRCallbackEventType.QRCodeGenerated, data: QRCodeGeneratedData, actions });
      await callback({ type: LoginQRCallbackEventType.QRCodeScanned, data: { avatar: "", display_name: "Mock Phone" }, actions });
      await callback({
        type: LoginQRCallbackEventType.GotLoginInfo,
        data: {
          cookie: [{ key: "zalo_session", value: "mock_session", domain: ".zalo.me" }],
          imei: "mock_imei_12345",
          userAgent: "Mozilla/5.0 (Mock) Zalo/1.0",
        },
        actions: null,
      });
    }

    return new MockAPI({ ownId: "123456789" });
  }
}
