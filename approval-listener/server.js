const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = parseInt(process.env.APPROVAL_PORT || "8089", 10);
const BRIDGE_URL = process.env.BRIDGE_URL || "http://127.0.0.1:8085";
const WATCH_SENDER = process.env.WATCH_SENDER || "";
const QUEUE_FILE = path.join(__dirname, "queue.json");

function loadState() {
  try {
    if (fs.existsSync(QUEUE_FILE)) {
      return JSON.parse(fs.readFileSync(QUEUE_FILE, "utf8"));
    }
  } catch (e) {}
  return { messages: [], drafts: [] };
}

let state = loadState();

function saveState() {
  fs.writeFileSync(QUEUE_FILE, JSON.stringify(state, null, 2));
}

function isDuplicateMessage(id) {
  return state.messages.some((m) => m.id === id);
}

function recordIncoming(ev) {
  if (!ev || !ev.id) return;
  if (ev.is_from_me) return;
  const senderStr = `${ev.sender || ""} ${ev.chat_jid || ""}`;
  if (WATCH_SENDER && !senderStr.includes(WATCH_SENDER)) return;
  if (isDuplicateMessage(ev.id)) return;

  const entry = {
    id: ev.id,
    chat_jid: ev.chat_jid,
    chat_name: ev.chat_name || WATCH_SENDER,
    sender: ev.sender,
    content: ev.content || "",
    media_type: ev.media_type || "",
    timestamp: ev.timestamp || new Date().toISOString(),
    received_at: new Date().toISOString(),
  };
  state.messages.unshift(entry);
  state.messages = state.messages.slice(0, 100);

  // Create a pending approval slot (never auto-sent)
  state.drafts.unshift({
    id: `draft_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    trigger_message_id: ev.id,
    recipient: ev.chat_jid || `${WATCH_SENDER}@s.whatsapp.net`,
    incoming_text: entry.content || `[${entry.media_type || "media"}]`,
    draft_text: "",
    status: "pending",
    created_at: new Date().toISOString(),
  });
  state.drafts = state.drafts.slice(0, 100);
  saveState();
  console.log(`[approval-listener] Queued incoming message ${ev.id} from ${ev.sender}`);
}

function connectSSE() {
  const sseUrl = `${BRIDGE_URL}/api/events?sender=${encodeURIComponent(WATCH_SENDER)}`;
  console.log(`[approval-listener] Connecting SSE -> ${sseUrl}`);
  const req = http.get(sseUrl, (res) => {
    let buffer = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => {
      buffer += chunk;
      const parts = buffer.split("\n\n");
      buffer = parts.pop() || "";
      for (const block of parts) {
        const lines = block.split("\n");
        let eventName = "message";
        let dataLine = "";
        for (const line of lines) {
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          if (line.startsWith("data:")) dataLine += line.slice(5).trim();
        }
        if (eventName === "message" && dataLine) {
          try {
            recordIncoming(JSON.parse(dataLine));
          } catch (e) {}
        }
      }
    });
    res.on("end", () => {
      console.log("[approval-listener] SSE ended, reconnecting in 3s...");
      setTimeout(connectSSE, 3000);
    });
  });
  req.on("error", (err) => {
    console.error("[approval-listener] SSE error:", err.message);
    setTimeout(connectSSE, 3000);
  });
}

function sendViaBridge(recipient, message) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ recipient, message });
    const parsed = new URL(`${BRIDGE_URL}/api/send`);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, data: JSON.parse(body) });
          } catch (e) {
            resolve({ status: res.statusCode, data: { success: false, message: body } });
          }
        });
      }
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        resolve({});
      }
    });
  });
}

function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/approval")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(fs.readFileSync(path.join(__dirname, "index.html"), "utf8"));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/approval/queue") {
    return json(res, 200, { watch_sender: WATCH_SENDER, messages: state.messages, drafts: state.drafts });
  }

  if (req.method === "POST" && url.pathname === "/api/approval/webhook") {
    const body = await readBody(req);
    recordIncoming(body);
    return json(res, 200, { ok: true });
  }

  if (req.method === "POST" && url.pathname === "/api/approval/draft") {
    const body = await readBody(req);
    const draftText = (body.draft_text || "").trim();
    const recipient = (body.recipient || `${WATCH_SENDER}@s.whatsapp.net`).trim();
    if (!draftText) return json(res, 400, { success: false, message: "draft_text is required" });

    if (body.draft_id) {
      const existing = state.drafts.find((d) => d.id === body.draft_id);
      if (!existing) return json(res, 404, { success: false, message: "Draft not found" });
      existing.draft_text = draftText;
      existing.updated_at = new Date().toISOString();
      saveState();
      return json(res, 200, { success: true, draft: existing });
    }

    const draft = {
      id: `draft_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      trigger_message_id: body.trigger_message_id || null,
      recipient,
      incoming_text: body.incoming_text || "",
      draft_text: draftText,
      status: "pending",
      created_at: new Date().toISOString(),
    };
    state.drafts.unshift(draft);
    saveState();
    return json(res, 200, { success: true, draft });
  }

  if (req.method === "POST" && url.pathname === "/api/approval/approve") {
    const body = await readBody(req);
    const draft = state.drafts.find((d) => d.id === body.draft_id);
    if (!draft) return json(res, 404, { success: false, message: "Draft not found" });
    if (draft.status === "sent") return json(res, 400, { success: false, message: "Already sent" });
    const textToSend = (body.draft_text !== undefined ? body.draft_text : draft.draft_text).trim();
    if (!textToSend) return json(res, 400, { success: false, message: "Cannot send empty reply" });

    const result = await sendViaBridge(draft.recipient, textToSend);
    if (result.status === 200 && result.data.success) {
      draft.draft_text = textToSend;
      draft.status = "sent";
      draft.sent_at = new Date().toISOString();
      saveState();
      return json(res, 200, { success: true, draft, bridge: result.data });
    }
    return json(res, 500, { success: false, message: result.data.message || "Send failed" });
  }

  if (req.method === "POST" && url.pathname === "/api/approval/reject") {
    const body = await readBody(req);
    const draft = state.drafts.find((d) => d.id === body.draft_id);
    if (!draft) return json(res, 404, { success: false, message: "Draft not found" });
    draft.status = "rejected";
    draft.rejected_at = new Date().toISOString();
    saveState();
    return json(res, 200, { success: true, draft });
  }

  json(res, 404, { error: "Not found" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[approval-listener] Running on http://127.0.0.1:${PORT} watching ${WATCH_SENDER}`);
  connectSSE();
});
