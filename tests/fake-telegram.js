import http from "node:http";
import { Buffer } from "node:buffer";

/**
 * Fake Telegram Bot API server for local testing.
 * Usage:
 *   const server = new FakeTelegramServer();
 *   await server.start();
 *   // ... run tests ...
 *   await server.stop();
 *   const state = server.getState();
 */
export class FakeTelegramServer {
  constructor() {
    this._port = 0;
    this._server = null;
    this._reset();
  }

  _reset() {
    this._state = {
      // topicId → { name, icon_custom_emoji_id, icon_color }
      topics: new Map(),
      // messageId → { chat_id, text, thread_id, ... }
      messages: [],
      // file_id → Buffer
      files: new Map(),
      pinnedMessageId: null,
      callbacksAnswered: [],
      nextTopicId: 1,
      nextMessageId: 1,
      nextFileId: 1,
      getUpdatesCalls: 0,
    };
  }

  getState() {
    return {
      topics: Object.fromEntries(this._state.topics),
      messages: this._state.messages,
      pinnedMessageId: this._state.pinnedMessageId,
      getUpdatesCalls: this._state.getUpdatesCalls,
    };
  }

  clearState() {
    this._reset();
  }

  get port() { return this._port; }
  get url() { return `http://localhost:${this._port}`; }

  start(port = 0) {
    return new Promise((resolve) => {
      this._server = http.createServer((req, res) => this._handle(req, res));
      this._server.listen(port, () => {
        this._port = this._server.address().port;
        resolve();
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      if (this._server) this._server.close(resolve);
      else resolve();
    });
  }

  async _handle(req, res) {
    const url = new URL(req.url, `http://localhost`);
    const pathParts = url.pathname.split("/").filter(Boolean);

    // Route: /file/bot<token>/<file_path> -> serve stored file
    if (pathParts[0] === "file" && pathParts.length >= 3 && pathParts[1].startsWith("bot")) {
      const filePath = pathParts.slice(2).join("/");
      return this._serveFile(filePath, res);
    }

    // Expect: /bot<token>/<method>
    if (pathParts.length < 2 || !pathParts[0].startsWith("bot")) {
      return this._json(res, 404, { ok: false, description: "not_found" });
    }

    const method = pathParts.slice(1).join("/");
    const ct = req.headers["content-type"] || "";

    let body;
    if (ct.includes("multipart/form-data")) {
      body = await this._parseMultipart(req, ct);
    } else {
      body = await this._parseJson(req);
    }

    try {
      await this._route(method, body, res);
    } catch (err) {
      this._json(res, 500, { ok: false, description: String(err) });
    }
  }

  async _route(method, body, res) {
    switch (method) {
      case "getUpdates": return this._handleGetUpdates(res);
      case "sendMessage": return this._handleSendMessage(body, res);
      case "editMessageText": return this._handleEditMessageText(body, res);
      case "sendPhoto": return this._handleSendPhoto(body, res);
      case "sendDocument": return this._handleSendDocument(body, res);
      case "sendVideo": return this._handleSendVideo(body, res);
      case "createForumTopic": return this._handleCreateForumTopic(body, res);
      case "deleteForumTopic": return this._handleDeleteForumTopic(body, res);
      case "editForumTopic": return this._handleEditForumTopic(body, res);
      case "getForumTopicIconStickers": return this._handleGetForumTopicIconStickers(res);
      case "answerCallbackQuery": return this._handleAnswerCallbackQuery(body, res);
      case "getFile": return this._handleGetFile(body, res);
      case "getChat": return this._handleGetChat(res);
      case "pinChatMessage": return this._handlePinChatMessage(body, res);
      case "sendChatAction": return this._handleSendChatAction(res);
      case "deleteMessage": return this._handleDeleteMessage(body, res);
      default:
        this._json(res, 404, { ok: false, description: `unknown_method: ${method}` });
    }
  }

  // --- Endpoint Handlers ---

  _handleGetUpdates(res) {
    this._state.getUpdatesCalls++;
    this._json(res, 200, { ok: true, result: [] });
  }

  _handleSendMessage(body, res) {
    const msgId = this._state.nextMessageId++;
    this._state.messages.push({
      message_id: msgId,
      chat_id: body.chat_id,
      thread_id: body.message_thread_id || null,
      text: body.text,
      date: Math.floor(Date.now() / 1000),
    });
    this._json(res, 200, {
      ok: true,
      result: { message_id: msgId, chat: { id: body.chat_id }, text: body.text, date: Math.floor(Date.now() / 1000) },
    });
  }

  _handleEditMessageText(body, res) {
    this._json(res, 200, { ok: true, result: true });
  }

  _handleSendPhoto(body, res) {
    const msgId = this._state.nextMessageId++;
    this._state.messages.push({
      message_id: msgId,
      chat_id: body.chat_id,
      thread_id: body.message_thread_id || null,
      text: body.caption || "",
      hasPhoto: true,
      date: Math.floor(Date.now() / 1000),
    });
    this._json(res, 200, {
      ok: true,
      result: { message_id: msgId, chat: { id: body.chat_id }, caption: body.caption || "", date: Math.floor(Date.now() / 1000) },
    });
  }

  _handleSendDocument(body, res) {
    const msgId = this._state.nextMessageId++;
    const fileId = `fake_file_${this._state.nextFileId++}`;
    const docName = typeof body === "object" && body !== null ? body.fileName || "doc.json" : "doc.json";
    this._state.files.set(fileId, Buffer.from("{}"));
    this._state.messages.push({
      message_id: msgId,
      chat_id: body.chat_id,
      thread_id: body.message_thread_id || null,
      text: body.caption || "",
      hasDocument: true,
      fileId,
      fileName: docName,
      date: Math.floor(Date.now() / 1000),
    });
    this._json(res, 200, {
      ok: true,
      result: {
        message_id: msgId,
        chat: { id: body.chat_id },
        document: { file_id: fileId, file_name: docName },
        caption: body.caption || "",
        date: Math.floor(Date.now() / 1000),
      },
    });
  }

  _handleSendVideo(body, res) {
    const msgId = this._state.nextMessageId++;
    const fileId = `fake_file_${this._state.nextFileId++}`;
    this._state.files.set(fileId, Buffer.from("fake_video_data"));
    this._state.messages.push({
      message_id: msgId,
      chat_id: body.chat_id,
      thread_id: body.message_thread_id || null,
      text: body.caption || "",
      hasVideo: true,
      fileId,
      date: Math.floor(Date.now() / 1000),
    });
    this._json(res, 200, {
      ok: true,
      result: {
        message_id: msgId,
        chat: { id: body.chat_id },
        video: { file_id: fileId },
        caption: body.caption || "",
        date: Math.floor(Date.now() / 1000),
      },
    });
  }

  _handleCreateForumTopic(body, res) {
    const topicId = this._state.nextTopicId++;
    const name = body.name || "Untitled";
    this._state.topics.set(String(topicId), { name, icon_custom_emoji_id: null, icon_color: body.icon_color || null });
    this._json(res, 200, {
      ok: true,
      result: { message_thread_id: topicId, name },
    });
  }

  _handleDeleteForumTopic(body, res) {
    const tid = String(body.message_thread_id);
    this._state.topics.delete(tid);
    this._json(res, 200, { ok: true, result: true });
  }

  _handleEditForumTopic(body, res) {
    const tid = String(body.message_thread_id);
    const topic = this._state.topics.get(tid);
    if (!topic) {
      return this._json(res, 400, { ok: false, description: "TOPIC_NOT_FOUND", error_code: 400 });
    }
    if (body.name !== undefined) topic.name = body.name;
    if (body.icon_custom_emoji_id !== undefined) topic.icon_custom_emoji_id = body.icon_custom_emoji_id;
    this._json(res, 200, { ok: true, result: true });
  }

  _handleGetForumTopicIconStickers(res) {
    const stickers = [
      { custom_emoji_id: "5372449478313934563" },
      { custom_emoji_id: "5372449478313934564" },
      { custom_emoji_id: "5372449478313934565" },
    ];
    this._json(res, 200, { ok: true, result: stickers });
  }

  _handleAnswerCallbackQuery(body, res) {
    this._state.callbacksAnswered.push(body.callback_query_id);
    this._json(res, 200, { ok: true, result: true });
  }

  _handleGetFile(body, res) {
    const fileId = body.file_id || "unknown";
    if (!this._state.files.has(fileId)) {
      return this._json(res, 400, { ok: false, description: "file_not_found", error_code: 400 });
    }
    this._json(res, 200, {
      ok: true,
      result: { file_id: fileId, file_path: fileId },
    });
  }

  _handleGetChat(res) {
    const pinnedInfo = this._state.pinnedMessageId
      ? (() => {
          const msg = this._state.messages.find(m => m.message_id === this._state.pinnedMessageId);
          if (!msg) return null;
          return {
            message_id: msg.message_id,
            document: msg.fileId ? { file_id: msg.fileId, file_name: msg.fileName || "doc.json" } : undefined,
            caption: msg.text || undefined,
          };
        })()
      : null;

    this._json(res, 200, {
      ok: true,
      result: {
        id: -1001234567890,
        type: "supergroup",
        title: "Test Forum",
        pinned_message: pinnedInfo,
      },
    });
  }

  _handlePinChatMessage(body, res) {
    this._state.pinnedMessageId = body.message_id;
    this._json(res, 200, { ok: true, result: true });
  }

  _handleSendChatAction(res) {
    this._json(res, 200, { ok: true, result: true });
  }

  _handleDeleteMessage(body, res) {
    this._json(res, 200, { ok: true, result: true });
  }

  _serveFile(filePath, res) {
    const buf = this._state.files.get(filePath);
    if (!buf) {
      return this._json(res, 404, { ok: false, description: "file_not_found" });
    }
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(buf);
  }

  // --- Helpers ---

  _json(res, status, data) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  }

  _parseJson(req) {
    return new Promise((resolve) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        try { resolve(JSON.parse(raw || "{}")); }
        catch { resolve({}); }
      });
    });
  }

  _parseMultipart(req, contentType) {
    return new Promise((resolve) => {
      const boundary = contentType.split("boundary=")[1];
      if (!boundary) return resolve({});

      let raw = Buffer.alloc(0);
      req.on("data", (chunk) => { raw = Buffer.concat([raw, chunk]); });
      req.on("end", () => {
        const result = {};
        const parts = raw.toString("latin1").split(`--${boundary}`);
        for (const part of parts) {
          const lineEnd = part.indexOf("\r\n\r\n");
          if (lineEnd === -1) continue;
          const headers = part.slice(0, lineEnd);
          const value = part.slice(lineEnd + 4).replace(/\r\n$/, "").trim();
          const nameMatch = headers.match(/name="([^"]+)"/);
          const fileNameMatch = headers.match(/filename="([^"]+)"/);
          if (nameMatch) {
            const name = nameMatch[1];
            if (value && value !== "\r\n" && value !== "" && !fileNameMatch) {
              result[name] = value;
            }
            if (fileNameMatch) {
              result[name] = value;
              result.fileName = fileNameMatch[1];
            }
          }
        }
        resolve(result);
      });
    });
  }
}
