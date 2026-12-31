import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { RealtimeClient, toWebSocketUrl } from "../dist/realtime.js";

function encodeTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function decodeClientFrames(buffer, onText) {
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b1 = buffer[offset + 1];
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let cursor = offset + 2;
    if (len === 126) {
      if (cursor + 2 > buffer.length) break;
      len = buffer.readUInt16BE(cursor);
      cursor += 2;
    }
    if (masked && cursor + 4 > buffer.length) break;
    const mask = masked ? buffer.subarray(cursor, cursor + 4) : null;
    if (masked) cursor += 4;
    if (cursor + len > buffer.length) break;
    const data = Buffer.from(buffer.subarray(cursor, cursor + len));
    if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
    const opcode = buffer[offset] & 0x0f;
    if (opcode === 0x1) onText(data.toString("utf8"));
    offset = cursor + len;
  }
  return buffer.subarray(offset);
}

test("toWebSocketUrl converts HTTP/HTTPS URLs and preserves base paths", () => {
  assert.equal(
    toWebSocketUrl("https://api.example.com/sub", "ws-1"),
    "wss://api.example.com/sub/ws?workspace_id=ws-1&task_messages=subscribed",
  );
  assert.equal(
    toWebSocketUrl("http://127.0.0.1:8080", "ws-2"),
    "ws://127.0.0.1:8080/ws?workspace_id=ws-2&task_messages=subscribed",
  );
});

test("RealtimeClient authenticates, subscribes, streams task:message and wakes on chat:done", async (t) => {
  const received = [];
  const sockets = new Set();
  const server = createServer();
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    assert.match(req.url, /^\/ws\?workspace_id=ws-1&task_messages=subscribed$/);
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = decodeClientFrames(Buffer.concat([buf, chunk]), (raw) => {
        const msg = JSON.parse(raw);
        received.push(msg);
        if (msg.type === "auth") {
          assert.equal(msg.payload.token, "mul_test");
          socket.write(encodeTextFrame(JSON.stringify({ type: "auth_ack" })));
        } else if (msg.type === "subscribe") {
          socket.write(
            encodeTextFrame(
              JSON.stringify({ type: "subscribe_ack", payload: msg.payload }),
            ),
          );
          socket.write(
            encodeTextFrame(
              JSON.stringify({
                type: "task:message",
                payload: {
                  task_id: "t1",
                  seq: 1,
                  type: "thinking",
                  content: "hidden",
                },
              }),
            ),
          );
          socket.write(
            encodeTextFrame(
              JSON.stringify({
                type: "task:message",
                payload: {
                  task_id: "t1",
                  seq: 2,
                  type: "text",
                  content: "Hello ",
                },
              }),
            ),
          );
          socket.write(
            encodeTextFrame(
              JSON.stringify({
                type: "task:message",
                payload: {
                  task_id: "t1",
                  seq: 3,
                  type: "text",
                  content: "WS!",
                },
              }),
            ),
          );
          socket.write(
            encodeTextFrame(
              JSON.stringify({
                type: "chat:done",
                payload: { chat_session_id: "s1", task_id: "t1" },
              }),
            ),
          );
        }
      });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.closeAllConnections?.();
    server.close();
  });

  const client = new RealtimeClient({
    server: "http://127.0.0.1:" + server.address().port,
    token: "mul_test",
    workspace: "ws-1",
  });
  t.after(() => client.close());

  const ok = await client.ensureConnected(2000);
  assert.equal(ok, true);
  assert.equal(client.status(), "connected");

  const chunks = [];
  const signals = [];
  let doneResolve;
  const donePromise = new Promise((r) => (doneResolve = r));
  const unwatch = client.watch("t1", {
    sessionId: "s1",
    onText(seq, text) {
      chunks.push([seq, text]);
    },
    onSignal(kind) {
      signals.push(kind);
      if (kind === "done") doneResolve();
    },
  });
  await donePromise;
  unwatch();

  assert.deepEqual(chunks, [
    [2, "Hello "],
    [3, "WS!"],
  ]);
  assert.deepEqual(signals, ["done"]);
  assert.equal(received[0].type, "auth");
  assert.deepEqual(received[1], {
    type: "subscribe",
    payload: { scope: "task", id: "t1" },
  });
});

test("RealtimeClient degrades cleanly when WS upgrade fails", async (t) => {
  const server = createServer((req, res) => {
    res.statusCode = 404;
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  const client = new RealtimeClient({
    server: "http://127.0.0.1:" + server.address().port,
    token: "mul_test",
    workspace: "ws-1",
  });
  t.after(() => client.close());

  const ok = await client.ensureConnected(1000);
  assert.equal(ok, false);
  assert.equal(client.status(), "offline");
});

test("no ACK expires the socket, ignores late ACK and re-subscribes only live watches", async (t) => {
  const original = globalThis.WebSocket;
  const opened = [];
  globalThis.WebSocket = class extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor() {
      super();
      opened.push(this);
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(frame) {
      this.sent.push(JSON.parse(frame).type);
    }
    ack() {
      this.dispatchEvent(
        new MessageEvent("message", { data: '{"type":"auth_ack"}' }),
      );
    }
    close() {
      this.readyState = 3;
    }
  };
  const client = new RealtimeClient({
    server: "https://example.invalid",
    token: "fake",
    workspace: "w",
  });
  t.after(() => {
    client.close();
    globalThis.WebSocket = original;
  });
  assert.equal(await client.ensureConnected(10), false);
  assert.equal(opened[0].readyState, 3);
  assert.equal(client.status(), "offline");
  const stop = client.watch("run", {
    sessionId: "a",
    onText() {},
    onSignal() {},
  });
  const next = client.ensureConnected(200);
  await Promise.resolve();
  opened[0].ack();
  assert.equal(client.status(), "connecting");
  opened[1].ack();
  assert.equal(await next, true);
  assert.deepEqual(opened[1].sent, ["auth", "subscribe"]);
  opened[1].dispatchEvent(new Event("close"));
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(opened.length, 3);
  opened[2].ack();
  assert.deepEqual(opened[2].sent, ["auth", "subscribe"]);
  stop();
  opened[2].dispatchEvent(new Event("close"));
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(opened.length, 3);
});
