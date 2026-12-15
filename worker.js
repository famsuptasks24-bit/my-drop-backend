import { createHmac, timingSafeEqual } from "node:crypto";

const BB_HOST = "api.bots.business";
const BB_PREFIX = "/v1/bots/3016820/new-webhook";
const ADSGRAM_BLOCK_ID = "65656";
const queues = new Map();
let botUsernameCache = null;

function json(data, status=200) {
  return new Response(JSON.stringify(data), {status, headers: {
    "content-type":"application/json; charset=utf-8",
    "cache-control":"no-store"
  }});
}
async function bodyJson(request) {
  const raw = await request.text();
  if (raw.length > 32768) throw new Error("Request body too large");
  return JSON.parse(raw || "{}");
}
function safeBridge(value) {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" || u.hostname !== BB_HOST || u.port ||
        !u.pathname.startsWith(BB_PREFIX) || u.username || u.password) return null;
    return u.toString();
  } catch { return null; }
}
async function queued(id, fn) {
  const previous = queues.get(id) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  const tail = previous.catch(()=>{}).then(()=>current);
  queues.set(id, tail);
  await previous.catch(()=>{});
  try { return await fn(); }
  finally { release(); if (queues.get(id) === tail) queues.delete(id); }
}
async function verifyInitData(initData, token) {
  if (!token || typeof initData !== "string" || !initData) return null;
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) return null;
  params.delete("hash");
  const entries = [...params.entries()].sort(([a],[b])=>a.localeCompare(b));
  const check = entries.map(([k,v])=>k+"="+v).join("\n");
  const secret = createHmac("sha256","WebAppData").update(token).digest();
  const calculated = createHmac("sha256",secret).update(check).digest();
  const received = Buffer.from(receivedHash,"hex");
  if (received.length !== calculated.length || !timingSafeEqual(received,calculated)) return null;
  const authDate = Number(params.get("auth_date"));
  const now = Math.floor(Date.now()/1000);
  if (!Number.isFinite(authDate) || authDate > now+60 || now-authDate > 86400) return null;
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch { return null; }
  if (!user || !Number.isSafeInteger(Number(user.id))) return null;
  return {id:String(user.id), first_name:user.first_name||"", username:user.username||""};
}
async function bridge(url, id, payload) {
  const target = safeBridge(url);
  if (!target) throw new Error("Open My Drop from the Telegram bot's personalized link to connect your account");
  const response = await fetch(target,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(8000)});
  const data = await response.json().catch(()=>null);
  if (!response.ok || !data || data.ok !== true || String(data.telegram_id||"") !== String(id))
    throw new Error(data?.error || "Bots.Business did not confirm this account action");
  return data;
}
async function botUsername(env) {
  if (botUsernameCache) return botUsernameCache;
  if (!env.TELEGRAM_BOT_TOKEN) return null;
  const r=await fetch("https://api.telegram.org/bot"+env.TELEGRAM_BOT_TOKEN+"/getMe",{signal:AbortSignal.timeout(5000)});
  const d=await r.json().catch(()=>null);
  if (!r.ok || !d?.ok || !d.result?.username) return null;
  botUsernameCache=d.result.username;
  return botUsernameCache;
}
function channelName(env) {
  return String(env.DROP_CHANNEL_USERNAME || "@mydropfarm").replace(/^https?:\/\/(www\.)?t\.me\//,"@").replace(/^@?/,"@");
}
async function telegram(env, method, payload) {
  return fetch("https://api.telegram.org/bot"+env.TELEGRAM_BOT_TOKEN+"/"+method,{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(6000)
  });
}
async function handleApi(request, env, url) {
  const method=request.method, path=url.pathname;
  if (method==="GET" && path==="/health") return json({ok:true,service:"my-drop-backend"});
  if (method==="GET" && path==="/api/config") {
    try { return json({ok:true,botUsername:await botUsername(env)}); }
    catch { return json({ok:true,botUsername:null}); }
  }
  if (method==="GET" && path==="/api/adsgram/reward") {
    try {
      if (!env.ADSGRAM_REWARD_SECRET || !env.BB_ADSGRAM_BRIDGE_URL)
        return json({ok:false,error:"Adsgram reward callback is not configured"},503);
      const supplied=String(url.searchParams.get("key")||"");
      const expected=String(env.ADSGRAM_REWARD_SECRET);
      const a=new TextEncoder().encode(supplied), b=new TextEncoder().encode(expected);
      if (a.length!==b.length || !timingSafeEqual(Buffer.from(a),Buffer.from(b)))
        return json({ok:false,error:"Invalid callback key"},403);
      const id=String(url.searchParams.get("userid")||url.searchParams.get("userId")||url.searchParams.get("telegramId")||"");
      const block=String(url.searchParams.get("blockid")||url.searchParams.get("blockId")||ADSGRAM_BLOCK_ID);
      if (!/^\d{5,20}$/.test(id) || block!==ADSGRAM_BLOCK_ID)
        return json({ok:false,error:"Invalid Adsgram callback parameters"},400);
      const target=safeBridge(env.BB_ADSGRAM_BRIDGE_URL);
      if (!target) return json({ok:false,error:"Adsgram bridge URL is not configured correctly"},503);
      const r=await fetch(target,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({telegram_id:id,block_id:ADSGRAM_BLOCK_ID}),signal:AbortSignal.timeout(8000)});
      const d=await r.json().catch(()=>null);
      if (!r.ok || !d?.ok) return json({ok:false,error:d?.error||"Bots.Business did not accept the Adsgram callback"},502);
      return json({ok:true,accepted:true});
    } catch(e) { return json({ok:false,error:e.message||"Adsgram callback failed"},502); }
  }
  if (method==="POST" && path==="/api/auth") {
    try {
      const b=await bodyJson(request), user=await verifyInitData(b.initData,env.TELEGRAM_BOT_TOKEN);
      if (!user) return json({ok:false,error:"Invalid or expired Telegram initData"},401);
      return json({ok:true,user});
    } catch { return json({ok:false,error:"Invalid request"},400); }
  }
  if (method==="POST" && path==="/api/balance") {
    try {
      const b=await bodyJson(request), user=await verifyInitData(b.initData,env.TELEGRAM_BOT_TOKEN);
      if (!user) return json({ok:false,error:"Invalid or expired Telegram initData"},401);
      const s=await queued(user.id,()=>bridge(b.bridgeUrl,user.id,{type:"get_state"}));
      if (!Number.isFinite(Number(s.balance))) return json({ok:false,error:"Balance service returned an invalid balance"},502);
      return json({ok:true,balance:Number(s.balance),last_farm_at:Number(s.last_farm_at||0),last_daily_at:Number(s.last_daily_at||0),
        referrals:Number(s.referrals||0),referral_earned:Number(s.referral_earned||0),new_referrals:Number(s.new_referrals||0),
        new_referral_reward:Number(s.new_referral_reward||0),ads_count:Number(s.ads_count||0),ads_cycle_started:Number(s.ads_cycle_started||0),
        wallet_address:String(s.wallet_address||""),mining_active:s.mining_active===true,mining_started_at:Number(s.mining_started_at||0)});
    } catch(e) { return json({ok:false,error:e.message||"Could not reach the secure balance service"},502); }
  }
  if (method==="POST" && path==="/api/action") {
    try {
      const b=await bodyJson(request), user=await verifyInitData(b.initData,env.TELEGRAM_BOT_TOKEN);
      if (!user) return json({ok:false,error:"Invalid or expired Telegram initData"},401);
      const allowed=new Set(["claim_farm","claim_daily","claim_channel","save_wallet","start_mining","stop_mining"]);
      if (!allowed.has(b.action)) return json({ok:false,error:"Unsupported account action"},400);
      if (b.action==="claim_channel") {
        const mr=await telegram(env,"getChatMember",{chat_id:channelName(env),user_id:Number(user.id)});
        const md=await mr.json().catch(()=>null), m=md?.result;
        const member=md?.ok===true && (m?.status==="creator"||m?.status==="administrator"||m?.status==="member"||(m?.status==="restricted"&&m?.is_member===true));
        if (!member) return json({ok:false,error:"Join "+channelName(env)+" first, then tap Verify membership."},403);
      }
      const payload={type:b.action};
      if (b.action==="save_wallet") payload.wallet_address=String(b.walletAddress||"");
      const result=await queued(user.id,()=>bridge(b.bridgeUrl,user.id,payload));
      return json({ok:true,success:result.success!==false,code:result.code||null,retry_after:Number(result.retry_after||0),
        reward:Number(result.reward||0),balance:Number(result.balance||0),wallet_address:String(result.wallet_address||""),
        mining_active:result.mining_active===true,mining_started_at:Number(result.mining_started_at||0)});
    } catch(e) { return json({ok:false,error:e.message||"Account action failed"},502); }
  }
  if (method==="POST" && path==="/api/admin/channel-check") {
    try {
      const b=await bodyJson(request), user=await verifyInitData(b.initData,env.TELEGRAM_BOT_TOKEN);
      if (!user) return json({ok:false,error:"Invalid Telegram session"},401);
      if (!env.ADMIN_TELEGRAM_ID || user.id!==String(env.ADMIN_TELEGRAM_ID)) return json({ok:false,error:"Admin access only"},403);
      const meR=await fetch("https://api.telegram.org/bot"+env.TELEGRAM_BOT_TOKEN+"/getMe",{signal:AbortSignal.timeout(5000)});
      const me=await meR.json().catch(()=>null);
      if (!me?.ok || !me.result?.id) return json({ok:false,error:"Could not identify the bot"},502);
      const cr=await telegram(env,"getChatMember",{chat_id:channelName(env),user_id:me.result.id});
      const cd=await cr.json().catch(()=>null), status=cd?.result?.status||"unknown";
      const admin=cd?.ok===true&&(status==="administrator"||status==="creator");
      return json({ok:true,channel:channelName(env),botUsername:me.result.username||"",botIsAdmin:admin,status,
        message:admin?"Bot is an administrator. Membership verification is ready.":"Add the bot as a channel administrator and try again."});
    } catch(e) { return json({ok:false,error:e.message||"Channel check failed"},502); }
  }
  if (method==="POST" && path==="/api/tasks") {
    try {
      const b=await bodyJson(request), user=await verifyInitData(b.initData,env.TELEGRAM_BOT_TOKEN);
      if (!user) return json({ok:false,error:"Invalid or expired Telegram initData"},401);
      const r=await queued(user.id,()=>bridge(b.bridgeUrl,user.id,{type:"get_tasks"}));
      return json({ok:true,tasks:Array.isArray(r.tasks)?r.tasks:[]});
    } catch(e) { return json({ok:false,error:e.message||"Could not load tasks"},502); }
  }
  if (method==="POST" && path==="/api/admin/tasks") {
    try {
      const b=await bodyJson(request), user=await verifyInitData(b.initData,env.TELEGRAM_BOT_TOKEN);
      if (!user) return json({ok:false,error:"Invalid or expired Telegram initData"},401);
      if (!env.ADMIN_TELEGRAM_ID || user.id!==String(env.ADMIN_TELEGRAM_ID)) return json({ok:false,error:"Admin access only"},403);
      const type=b.action==="delete"?"admin_delete_task":"admin_add_task";
      const payload=type==="admin_delete_task"?{type,task_id:String(b.taskId||"")}:
        {type,title:String(b.title||""),description:String(b.description||""),link:String(b.link||""),reward:Number(b.reward||0)};
      const r=await queued(user.id,()=>bridge(b.bridgeUrl,user.id,payload));
      return json({ok:true,task:r.task||null,tasks:Array.isArray(r.tasks)?r.tasks:[]});
    } catch(e) { return json({ok:false,error:e.message||"Task management failed"},502); }
  }
  return json({ok:false,error:"Not found"},404);
}
export default {
  async fetch(request, env) {
    const url=new URL(request.url);
    if (url.pathname.startsWith("/api/") || url.pathname==="/health") {
      if (request.method==="OPTIONS") return new Response(null,{status:204,headers:{
        "access-control-allow-origin":url.origin,"access-control-allow-methods":"GET,POST,OPTIONS",
        "access-control-allow-headers":"content-type","access-control-max-age":"86400"
      }});
      const response=await handleApi(request,env,url);
      const headers=new Headers(response.headers);
      headers.set("access-control-allow-origin",url.origin);
      return new Response(response.body,{status:response.status,headers});
    }
    return env.ASSETS.fetch(request);
  }
};
