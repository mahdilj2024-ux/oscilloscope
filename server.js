"use strict";

// DIFF: new backend. One HTTP server serves the UI and two raw WebSocket endpoints.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { WebSocketServer, WebSocket } = require("ws");

// DIFF: network settings. Keep these in sync with the firmware.
const HOST = process.env.SCOPE_HOST || "0.0.0.0";
const PORT = Number(process.env.SCOPE_PORT || 8082);
const ESP_PATH = "/esp32";
const UI_PATH = "/ui";
const MAX_SAMPLES = 8192;
const MAX_PAYLOAD = 256 * 1024;
const STALE_AFTER_MS = 2500;
const MAX_UI_BACKLOG = 512 * 1024;

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("SCOPE_PORT must be an integer from 1 to 65535");
}

const staticFiles = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/oscilloscope-api.js", ["oscilloscope-api.js", "text/javascript; charset=utf-8"]],
  ["/display.js", ["display.js", "text/javascript; charset=utf-8"]],
  ["/controls.js", ["controls.js", "text/javascript; charset=utf-8"]]
]);

const espServer = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_PAYLOAD,
  perMessageDeflate: false
});
const uiServer = new WebSocketServer({
  noServer: true,
  maxPayload: 16 * 1024,
  perMessageDeflate: false
});

let activeEsp = null;
let latestFrame = null;
let lastFrameAt = null;
let framesReceived = 0;
let rejectedFrames = 0;
let lastError = "";
let nextFrameId = 0;

// DIFF: preserve the firmware fields and reject malformed arrays/coordinates.
function validateFrame(input) {
  const integer = (v, min = 0, max = Number.MAX_SAFE_INTEGER) =>
    Number.isSafeInteger(v) && v >= min && v <= max;
  const rate = (v) => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1e7;
  const optionalInt = (key) => {
    if (input[key] == null) return null;
    if (!integer(input[key])) throw new Error("Invalid " + key);
    return input[key];
  };

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Expected a JSON object");
  }
  if (typeof input.device !== "string" || !input.device.trim() || input.device.length > 80) {
    throw new Error("Invalid device");
  }
  if (input.channel !== 1) throw new Error("Only channel 1 is supported");
  if (!integer(input.frame)) throw new Error("Invalid frame number");
  const n = input.sample_count;
  if (!integer(n, 2, MAX_SAMPLES)) throw new Error("Invalid sample_count");
  if (!rate(input.sample_rate)) throw new Error("Invalid sample_rate");
  if (!Array.isArray(input.t) || !Array.isArray(input.v) ||
      input.t.length !== n || input.v.length !== n) {
    throw new Error("t and v must have sample_count entries");
  }
  let previous = -Infinity;
  for (let i = 0; i < n; i++) {
    if (!integer(input.t[i], 0, 1e9) || input.t[i] <= previous) {
      throw new Error("t must increase strictly (microseconds)");
    }
    if (typeof input.v[i] !== "number" || !Number.isFinite(input.v[i]) ||
        Math.abs(input.v[i]) > 1e6) {
      throw new Error("Invalid voltage in v (millivolts)");
    }
    previous = input.t[i];
  }
  if (input.raw != null && (!Array.isArray(input.raw) ||
      input.raw.length !== n || !input.raw.every((v) => integer(v, 0, 4095)))) {
    throw new Error("raw must contain sample_count 12-bit ADC values");
  }
  if (input.sample_rate_target != null && !rate(input.sample_rate_target)) {
    throw new Error("Invalid sample_rate_target");
  }
  if (input.observed_sample_rate != null && input.observed_sample_rate !== 0 &&
      !rate(input.observed_sample_rate)) {
    throw new Error("Invalid observed_sample_rate");
  }

  const frame = {
    device: input.device,
    mode: typeof input.mode === "string" ? input.mode.slice(0, 40) : "ADC",
    channel: 1,
    frame: input.frame,
    stream_id: optionalInt("stream_id"),
    frame_start_us: optionalInt("frame_start_us"),
    sample_count: n,
    sample_rate: input.sample_rate,
    sample_rate_target: input.sample_rate_target ?? input.sample_rate,
    observed_sample_rate: input.observed_sample_rate ?? null,
    timing: input.timing === "nominal" ? "nominal" : "provided",
    dma_overflows: optionalInt("dma_overflows"),
    queue_drops: optionalInt("queue_drops"),
    send_failures: optionalInt("send_failures"),
    t: input.t,
    v: input.v
  };
  if (input.raw != null) frame.raw = input.raw;
  return frame;
}

// DIFF: status and latest frame are available to new browsers and /health.
function getStatus() {
  const connected = Boolean(activeEsp && activeEsp.readyState === WebSocket.OPEN);
  return {
    deviceConnected: connected,
    receiving: connected && lastFrameAt !== null && Date.now() - lastFrameAt <= STALE_AFTER_MS,
    device: latestFrame?.payload.device ?? null,
    framesReceived,
    rejectedFrames,
    lastFrameAt,
    lastError,
    lastFrame: latestFrame ? {
      frame: latestFrame.payload.frame,
      stream_id: latestFrame.payload.stream_id,
      sample_count: latestFrame.payload.sample_count,
      sample_rate: latestFrame.payload.sample_rate,
      observed_sample_rate: latestFrame.payload.observed_sample_rate,
      dma_overflows: latestFrame.payload.dma_overflows,
      queue_drops: latestFrame.payload.queue_drops,
      send_failures: latestFrame.payload.send_failures
    } : null
  };
}

function send(ws, text) {
  // A slow browser may skip frames; never block the acquisition pipeline.
  if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > MAX_UI_BACKLOG) return;
  ws.send(text, (err) => {
    if (err && ws.readyState === WebSocket.OPEN) ws.terminate();
  });
}

function broadcast(message) {
  const json = JSON.stringify(message);
  for (const client of uiServer.clients) send(client, json);
}

function broadcastStatus() {
  broadcast({ type: "bridge_status", payload: getStatus() });
}

// DIFF: an ESP32 opens ws://LAPTOP_IP:8082/esp32 and pushes JSON text frames.
espServer.on("connection", (ws, request) => {
  ws.on("error", (err) => console.warn("[ESP32 socket]", err.message));
  if (activeEsp && activeEsp.readyState === WebSocket.OPEN) {
    ws.close(1008, "Only one acquisition device is supported");
    return;
  }

  activeEsp = ws;
  lastFrameAt = null;
  latestFrame = null;
  lastError = "";
  console.log("[ESP32] connected:", request.socket.remoteAddress);
  broadcastStatus();

  ws.on("message", (data, isBinary) => {
    if (activeEsp !== ws) return;
    try {
      if (isBinary) throw new Error("The ESP32 must send a JSON text frame");
      const frame = validateFrame(JSON.parse(data.toString("utf8")));
      lastFrameAt = Date.now();
      framesReceived++;
      lastError = "";
      latestFrame = {
        type: "scope_frame",
        payload: frame,
        receivedAt: lastFrameAt,
        serverFrame: ++nextFrameId,
        framesReceived,
        rejectedFrames
      };
      if (framesReceived === 1 || framesReceived % 200 === 0) {
        console.log("[ESP32]", frame.device, "| frames:", framesReceived,
          "| requested/timebase:", frame.sample_rate, "S/s");
      }
      broadcast(latestFrame);
    } catch (err) {
      rejectedFrames++;
      lastError = String(err.message).slice(0, 200);
      if (rejectedFrames === 1 || rejectedFrames % 50 === 0) {
        console.warn("[ESP32] rejected frame:", lastError);
      }
      broadcastStatus();
    }
  });

  ws.on("close", () => {
    if (activeEsp !== ws) return;
    activeEsp = null;
    console.log("[ESP32] disconnected");
    broadcastStatus();
  });
});

// DIFF: browser connections receive frames; UI controls are local. No commands
// are forwarded to this firmware, because it does not implement remote control.
uiServer.on("connection", (ws) => {
  ws.on("error", (err) => console.warn("[UI socket]", err.message));
  if (latestFrame) send(ws, JSON.stringify(latestFrame));
  send(ws, JSON.stringify({ type: "bridge_status", payload: getStatus() }));
  ws.on("message", () => { /* existing ui_event messages can be extended later */ });
});

// DIFF: expose only the intended static assets, plus a diagnostic endpoint.
const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = new URL(req.url || "/", "http://localhost").pathname;
  } catch {
    res.writeHead(400);
    return res.end("Invalid URL");
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" });
    return res.end();
  }
  if (pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(req.method === "HEAD" ? undefined : JSON.stringify(getStatus(), null, 2));
  }
  const file = staticFiles.get(pathname);
  if (!file) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Not found");
  }
  fs.readFile(path.join(__dirname, file[0]), (err, bytes) => {
    if (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("File unavailable");
    }
    res.writeHead(200, {
      "Content-Type": file[1],
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
    res.end(req.method === "HEAD" ? undefined : bytes);
  });
});

server.on("upgrade", (req, socket, head) => {
  socket.on("error", () => socket.destroy());
  let pathname;
  try {
    pathname = new URL(req.url || "/", "http://localhost").pathname;
  } catch {
    return socket.destroy();
  }
  const target = pathname === ESP_PATH ? espServer : pathname === UI_PATH ? uiServer : null;
  if (!target) {
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    return;
  }
  // ws accepts the ESP32 client's offered "arduino" subprotocol automatically.
  target.handleUpgrade(req, socket, head, (ws) => target.emit("connection", ws, req));
});

// DIFF: heartbeat closes disconnected sockets and periodic status detects stale data.
function heartbeat() { this.isAlive = true; }
for (const wss of [espServer, uiServer]) {
  wss.on("connection", (ws) => {
    ws.isAlive = true;
    ws.on("pong", heartbeat);
  });
}
const pulse = setInterval(() => {
  for (const wss of [espServer, uiServer]) {
    for (const ws of wss.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }
}, 15000);
const statusTimer = setInterval(broadcastStatus, 1000);
pulse.unref();
statusTimer.unref();

server.on("error", (err) => {
  console.error("[server]", err.message);
  if (err.code === "EADDRINUSE") console.error("Port already used. Stop the other HTTP server first.");
  process.exitCode = 1;
});
server.listen(PORT, HOST, () => {
  console.log("Browser: http://localhost:" + PORT);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const a of addresses || []) {
      if (a.family === "IPv4" && !a.internal) {
        console.log("LAN:", "http://" + a.address + ":" + PORT,
          "| ESP32:", "ws://" + a.address + ":" + PORT + ESP_PATH);
      }
    }
  }
  console.log("Waiting for ESP32. Ctrl+C to stop.");
});
