const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const BB_HOST = "api.bots.business";
const BB_PATH_PREFIX = "/v1/bots/3016820/new-webhook";
const userQueues = new Map();
const INDEX_FILE = path.join(__dirname, "public", "index.html");
const LOGO_FILE = path.join(__dirname, "Glowing Blue Water Droplet.png");


function validateBridgeUrl(value) {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.hostname !== BB_HOST ||
        parsed.port || !parsed.pathname.startsWith(BB_PATH_PREFIX) ||
        parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

async function withUserQueue(userId, task) {
  const previous = userQueues.get(userId) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  userQueues.set(userId, previous.then(() => current));
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (userQueues.get(userId) === current) userQueues.delete(userId);
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store"
  });
  res.end(body);
}

function sendApp(res) {
  fs.readFile(INDEX_FILE, (error, html) => {
    if (error) return sendJson(res, 500, { ok: false, error: "Mini App could not be loaded" });
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(html),
      "cache-control": "no-cache"
    });
    res.end(html);
  });
}

function sendLogo(res) {
  fs.readFile(LOGO_FILE, (error, image) => {
    if (error) return sendJson(res, 404, { ok: false, error: "Logo not found" });
    res.writeHead(200, {
      "content-type": "image/png",
      "content-length": image.length,
      "cache-control": "public, max-age=86400"
    });
    res.end(image);
  });
}

function readBody(req, maxBytes = 32768) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", chunk => {
      data += chunk;
      if (Buffer.byteLength(data) > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function verifyTelegramInitData(initData) {
  if (!BOT_TOKEN || typeof initData !== "string" || !initData) return null;
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) return null;

  params.delete("hash");
  const entries = [...params.entries()].sort(([a], [b]) => a.localeCompare(b));
  const dataCheckString = entries.map(([key, value]) => key + "=" + value).join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calculatedHash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest();
  const received = Buffer.from(receivedHash, "hex");
  if (received.length !== calculatedHash.length || !crypto.timingSafeEqual(received, calculatedHash)) return null;

  const authDate = Number(params.get("auth_date"));
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authDate) || authDate > now + 60 || now - authDate > 86400) return null;

  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch { return null; }
  if (!user || !Number.isSafeInteger(Number(user.id))) return null;
  return { id: String(user.id), first_name: user.first_name || "", username: user.username || "" };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { ok: true, service: "my-drop-backend" });
  }

  if (req.method === "GET" && url.pathname === "/Glowing%20Blue%20Water%20Droplet.png") {
    return sendLogo(res);
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    return sendApp(res);
  }

  if (req.method === "POST" && url.pathname === "/api/balance") {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || "{}");
      const user = verifyTelegramInitData(body.initData);
      if (!user) return sendJson(res, 401, { ok: false, error: "Invalid or expired Telegram initData" });

      const bridgeUrl = validateBridgeUrl(body.bridgeUrl);
      if (!bridgeUrl) {
        return sendJson(res, 400, { ok: false, error: "Open My Drop using the button in the Telegram bot to connect your account" });
      }

      const bridgeResponse = await fetch(bridgeUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "get_state" }),
        signal: AbortSignal.timeout(8000)
      });
      const bridgeData = await bridgeResponse.json().catch(() => null);
      if (!bridgeResponse.ok || !bridgeData || bridgeData.ok !== true ||
          String(bridgeData.telegram_id || "") !== user.id ||
          !Number.isFinite(Number(bridgeData.balance))) {
        return sendJson(res, 502, { ok: false, error: "Balance service did not return a valid account balance" });
      }
      return sendJson(res, 200, { ok: true, balance: Number(bridgeData.balance) });
    } catch {
      return sendJson(res, 502, { ok: false, error: "Could not reach the secure balance service" });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/auth") {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || "{}");
      const user = verifyTelegramInitData(body.initData);
      if (!user) return sendJson(res, 401, { ok: false, error: "Invalid or expired Telegram initData" });
      return sendJson(res, 200, { ok: true, user });
    } catch {
      return sendJson(res, 400, { ok: false, error: "Invalid request" });
    }
  }

  return sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("My Drop Mini App listening on port " + PORT);
});
