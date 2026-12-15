const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const ADMIN_TELEGRAM_ID = String(process.env.ADMIN_TELEGRAM_ID || "");
const DROP_CHANNEL_USERNAME = String(process.env.DROP_CHANNEL_USERNAME || "@mydropfarm").replace(/^https?:\/\/(www\.)?t\.me\//, "@").replace(/^@?/, "@");
const BB_HOST = "api.bots.business";
const BB_PATH_PREFIX = "/v1/bots/3016820/new-webhook";
const ADSGRAM_BLOCK_ID = "65656";
const ADSGRAM_REWARD_SECRET = process.env.ADSGRAM_REWARD_SECRET || "";
const BB_ADSGRAM_BRIDGE_URL = process.env.BB_ADSGRAM_BRIDGE_URL || "";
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
  const tail = previous.catch(() => {}).then(() => current);
  userQueues.set(userId, tail);
  await previous.catch(() => {});
  try {
    return await task();
  } finally {
    release();
    if (userQueues.get(userId) === tail) userQueues.delete(userId);
  }
}

let botUsernameCache = null;
async function getBotUsername() {
  if (botUsernameCache) return botUsernameCache;
  if (!BOT_TOKEN) return null;
  const response = await fetch("https://api.telegram.org/bot" + BOT_TOKEN + "/getMe", { signal: AbortSignal.timeout(5000) });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.ok !== true || !data.result?.username) return null;
  botUsernameCache = data.result.username;
  return botUsernameCache;
}

async function callUserBridge(bridgeUrl, telegramId, payload) {
  const safeUrl = validateBridgeUrl(bridgeUrl);
  if (!safeUrl) throw new Error("Open My Drop from the Telegram bot's personalized link to connect your account");
  const response = await fetch(safeUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000)
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.ok !== true || String(data.telegram_id || "") !== String(telegramId)) {
    throw new Error(data?.error || "Bots.Business did not confirm this account action");
  }
  return data;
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

  if (req.method === "GET" && url.pathname === "/api/adsgram/reward") {
    try {
      if (!ADSGRAM_REWARD_SECRET || !BB_ADSGRAM_BRIDGE_URL) {
        return sendJson(res, 503, { ok: false, error: "Adsgram reward callback is not configured" });
      }
      const suppliedKey = String(url.searchParams.get("key") || "");
      const expectedKey = Buffer.from(ADSGRAM_REWARD_SECRET);
      const actualKey = Buffer.from(suppliedKey);
      if (actualKey.length !== expectedKey.length || !crypto.timingSafeEqual(actualKey, expectedKey)) {
        return sendJson(res, 403, { ok: false, error: "Invalid callback key" });
      }
      const telegramId = String(url.searchParams.get("userid") || url.searchParams.get("userId") || url.searchParams.get("telegramId") || "");
      const blockId = String(url.searchParams.get("blockid") || url.searchParams.get("blockId") || ADSGRAM_BLOCK_ID);
      if (!/^\d{5,20}$/.test(telegramId) || blockId !== ADSGRAM_BLOCK_ID) {
        return sendJson(res, 400, { ok: false, error: "Invalid Adsgram callback parameters" });
      }
      const bridgeUrl = validateBridgeUrl(BB_ADSGRAM_BRIDGE_URL);
      if (!bridgeUrl) return sendJson(res, 503, { ok: false, error: "Adsgram bridge URL is not configured correctly" });
      const response = await fetch(bridgeUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ telegram_id: telegramId, block_id: ADSGRAM_BLOCK_ID }),
        signal: AbortSignal.timeout(8000)
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result || result.ok !== true) {
        return sendJson(res, 502, { ok: false, error: result?.error || "Bots.Business did not accept the Adsgram callback" });
      }
      return sendJson(res, 200, { ok: true, accepted: true });
    } catch (error) {
      return sendJson(res, 502, { ok: false, error: error.message || "Adsgram callback failed" });
    }
  }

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
      const body = JSON.parse(await readBody(req) || "{}");
      const user = verifyTelegramInitData(body.initData);
      if (!user) return sendJson(res, 401, { ok: false, error: "Invalid or expired Telegram initData" });
      const state = await withUserQueue(user.id, () => callUserBridge(body.bridgeUrl, user.id, { type: "get_state" }));
      if (!Number.isFinite(Number(state.balance))) return sendJson(res, 502, { ok: false, error: "Balance service returned an invalid balance" });
      return sendJson(res, 200, {
        ok: true, balance: Number(state.balance),
        last_farm_at: Number(state.last_farm_at || 0),
        last_daily_at: Number(state.last_daily_at || 0),
        referrals: Number(state.referrals || 0),
        referral_earned: Number(state.referral_earned || 0),
        new_referrals: Number(state.new_referrals || 0),
        new_referral_reward: Number(state.new_referral_reward || 0),
        ads_count: Number(state.ads_count || 0),
        ads_cycle_started: Number(state.ads_cycle_started || 0),
        wallet_address: String(state.wallet_address || ""),
        mining_active: state.mining_active === true,
        mining_started_at: Number(state.mining_started_at || 0)
      });
    } catch (error) {
      return sendJson(res, 502, { ok: false, error: error.message || "Could not reach the secure balance service" });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/action") {
    try {
      const body = JSON.parse(await readBody(req) || "{}");
      const user = verifyTelegramInitData(body.initData);
      if (!user) return sendJson(res, 401, { ok: false, error: "Invalid or expired Telegram initData" });
      const allowed = new Set(["claim_farm", "claim_daily", "claim_channel", "save_wallet", "start_mining", "stop_mining"]);
      if (!allowed.has(body.action)) return sendJson(res, 400, { ok: false, error: "Unsupported account action" });
      if (body.action === "claim_channel") {
        const memberResponse = await fetch("https://api.telegram.org/bot" + BOT_TOKEN + "/getChatMember", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: DROP_CHANNEL_USERNAME, user_id: Number(user.id) }),
          signal: AbortSignal.timeout(6000)
        });
        const memberData = await memberResponse.json().catch(() => null);
        const member = memberData?.result;
        const isMember = memberData?.ok === true &&
          (member?.status === "creator" || member?.status === "administrator" ||
           member?.status === "member" || (member?.status === "restricted" && member?.is_member === true));
        if (!isMember) return sendJson(res, 403, {
          ok: false,
          error: "Join " + DROP_CHANNEL_USERNAME + " first, then tap Verify membership."
        });
      }
      const payload = { type: body.action };
      if (body.action === "save_wallet") payload.wallet_address = String(body.walletAddress || "");
      const result = await withUserQueue(user.id, () => callUserBridge(body.bridgeUrl, user.id, payload));
      return sendJson(res, 200, {
        ok: true, success: result.success !== false,
        code: result.code || null, retry_after: Number(result.retry_after || 0),
        reward: Number(result.reward || 0), balance: Number(result.balance || 0),
        wallet_address: String(result.wallet_address || ""),
        mining_active: result.mining_active === true,
        mining_started_at: Number(result.mining_started_at || 0)
      });
    } catch (error) {
      return sendJson(res, 502, { ok: false, error: error.message || "Account action failed" });
    }
  }


  if (req.method === "POST" && url.pathname === "/api/admin/channel-check") {
    try {
      const body = JSON.parse(await readBody(req) || "{}");
      const user = verifyTelegramInitData(body.initData);
      if (!user) return sendJson(res, 401, { ok: false, error: "Invalid Telegram session" });
      if (!ADMIN_TELEGRAM_ID || user.id !== ADMIN_TELEGRAM_ID) {
        return sendJson(res, 403, { ok: false, error: "Admin access only" });
      }
      const meResponse = await fetch("https://api.telegram.org/bot" + BOT_TOKEN + "/getMe", { signal: AbortSignal.timeout(5000) });
      const meData = await meResponse.json().catch(() => null);
      if (!meData?.ok || !meData.result?.id) return sendJson(res, 502, { ok: false, error: "Could not identify the bot" });
      const chatResponse = await fetch("https://api.telegram.org/bot" + BOT_TOKEN + "/getChatMember", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: DROP_CHANNEL_USERNAME, user_id: meData.result.id }),
        signal: AbortSignal.timeout(6000)
      });
      const chatData = await chatResponse.json().catch(() => null);
      const status = chatData?.result?.status || "unknown";
      const isAdmin = chatData?.ok === true && (status === "administrator" || status === "creator");
      return sendJson(res, 200, {
        ok: true, channel: DROP_CHANNEL_USERNAME, botUsername: meData.result.username || "",
        botIsAdmin: isAdmin, status,
        message: isAdmin ? "Bot is an administrator. Membership verification is ready." :
          "Add the bot as a channel administrator and try again."
      });
    } catch (error) {
      return sendJson(res, 502, { ok: false, error: error.message || "Channel check failed" });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/tasks") {
    try {
      const body = JSON.parse(await readBody(req) || "{}");
      const user = verifyTelegramInitData(body.initData);
      if (!user) return sendJson(res, 401, { ok: false, error: "Invalid or expired Telegram initData" });
      const result = await withUserQueue(user.id, () => callUserBridge(body.bridgeUrl, user.id, { type: "get_tasks" }));
      return sendJson(res, 200, { ok: true, tasks: Array.isArray(result.tasks) ? result.tasks : [] });
    } catch (error) {
      return sendJson(res, 502, { ok: false, error: error.message || "Could not load tasks" });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/admin/tasks") {
    try {
      const body = JSON.parse(await readBody(req) || "{}");
      const user = verifyTelegramInitData(body.initData);
      if (!user) return sendJson(res, 401, { ok: false, error: "Invalid or expired Telegram initData" });
      if (!ADMIN_TELEGRAM_ID || user.id !== ADMIN_TELEGRAM_ID) {
        return sendJson(res, 403, { ok: false, error: "Admin access only" });
      }
      const type = body.action === "delete" ? "admin_delete_task" : "admin_add_task";
      const payload = type === "admin_delete_task"
        ? { type, task_id: String(body.taskId || "") }
        : { type, title: String(body.title || ""), description: String(body.description || ""),
            link: String(body.link || ""), reward: Number(body.reward || 0) };
      const result = await withUserQueue(user.id, () => callUserBridge(body.bridgeUrl, user.id, payload));
      return sendJson(res, 200, { ok: true, task: result.task || null, tasks: Array.isArray(result.tasks) ? result.tasks : [] });
    } catch (error) {
      return sendJson(res, 502, { ok: false, error: error.message || "Task management failed" });
    }
  }

  if (req.method === "GET" && url.pathname === "/api/config") {
    try {
      return sendJson(res, 200, { ok: true, botUsername: await getBotUsername() });
    } catch {
      return sendJson(res, 200, { ok: true, botUsername: null });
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
