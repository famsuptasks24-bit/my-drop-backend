import { createHmac, timingSafeEqual } from "node:crypto";

const BB_HOST = "api.bots.business";
const BB_PREFIX = "/v1/bots/3016820/new-webhook";
const ADSGRAM_BLOCK_ID = "65741";
const ADMIN_TELEGRAM_ID = "7060197826";
const queues = new Map();

const PAYMENT_NETWORKS = {
  TON: { decimals: 6, recipient: "UQD1dMui2Stxyi4SNWCt2BJI6Wr2hDO4IrrSK5jwolNdi3Ya", contract: "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs", provider: "ton" },
  TRON: { decimals: 6, recipient: "TLYjREivPDJn68bPyzYc8o13SCSXboFtiU", contract: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", provider: "tron" },
  ETHEREUM: { decimals: 6, recipient: "0x86B6641796Fe031E0e1135b37a6BB271786b07Fe", contract: "0xdAC17F958D2ee523a2206206994597C13D831ec7", provider: "evm", chainId: 1 },
  BSC: { decimals: 18, recipient: "0x86B6641796Fe031E0e1135b37a6BB271786b07Fe", contract: "0x55d398326f99059fF775485246999027B3197955", provider: "evm", chainId: 56 }
};
function tonAddressKey(value) {\n  const s=String(value||"").trim();\n  const raw=s.match(/^(-?\\d+):([a-f0-9]{64})$/i);\n  if(raw)return raw[1]+":"+raw[2].toLowerCase();\n  try {\n    const b64=s.replace(/-/g,"+").replace(/_/g,"/");\n    const bytes=Uint8Array.from(atob(b64+"=".repeat((4-b64.length%4)%4)),c=>c.charCodeAt(0));\n    if(bytes.length!==36)return "";\n    const wc=bytes[1]>127?bytes[1]-256:bytes[1];\n    return wc+":"+Array.from(bytes.slice(2,34)).map(x=>x.toString(16).padStart(2,"0")).join("");\n  } catch { return ""; }\n}\nfunction decimalAmount(units, decimals) {
  const s=String(units).padStart(decimals+1,"0");
  return s.slice(0,-decimals)+"."+s.slice(-decimals);
}
function amountUnits(network, seq) {
  const d=PAYMENT_NETWORKS[network].decimals;
  const base=BigInt("3")*10n**BigInt(d-2); // 0.03
  const step=network==="BSC"?10n**12n:1n;
  return (base+BigInt(seq)*step).toString();
}
async function createInvoice(env, user, body) {
  if (env.PAYMENTS_ENABLED !== "true") throw new Error("Payment activation is paused while blockchain verification is being tested");
  if (!env.PAYMENTS_DB) throw new Error("Payment database is not connected yet");
  const network=String(body.network||"").toUpperCase();
  const cfg=PAYMENT_NETWORKS[network];
  if (!cfg) throw new Error("Choose one of the supported payment networks");
  const bridgeUrl=safeBridge(body.bridgeUrl);
  if (!bridgeUrl) throw new Error("Reconnect My Drop from its Telegram bot link");
  const state=await bridge(bridgeUrl,user.id,{type:"get_state"});
  if (!Number.isFinite(Number(state.balance))) throw new Error("Could not verify your My Drop account");
  const now=Math.floor(Date.now()/1000);
  const active=await env.PAYMENTS_DB.prepare("SELECT invoice_id,network,amount_display,recipient,expires_at FROM payment_invoices WHERE telegram_id=? AND status='pending' AND expires_at>? ORDER BY created_at DESC LIMIT 1").bind(user.id,now).first();
  if (active) {
    const cfgActive=PAYMENT_NETWORKS[active.network];
    return {ok:true,invoice:{...active,token_contract:cfgActive.contract,decimals:cfgActive.decimals,chain_id:cfgActive.chainId||null},existing:true};
  }
  const recent=await env.PAYMENTS_DB.prepare("SELECT amount_units FROM payment_invoices WHERE network=?").bind(network).all();
  const used=new Set((recent.results||[]).map(x=>String(x.amount_units)));
  let seq=1, units;
  do { units=amountUnits(network,seq++); } while (used.has(units) && seq<10000);
  if (seq>=10000) throw new Error("Could not allocate a unique invoice amount. Try again later.");
  const id=crypto.randomUUID();
  const amount=decimalAmount(units,cfg.decimals);
  const expires=now+1800;
  const url=network==="TON"
    ? "https://app.tonkeeper.com/transfer/"+encodeURIComponent(cfg.recipient)+"?amount="+encodeURIComponent(units)+"&jetton="+encodeURIComponent(cfg.contract)
    : "";
  await env.PAYMENTS_DB.prepare("INSERT INTO payment_invoices (invoice_id,telegram_id,network,amount_units,amount_display,recipient,bridge_url,status,created_at,expires_at) VALUES (?,?,?,?,?,?,?,'pending',?,?)")
    .bind(id,user.id,network,units,amount,cfg.recipient,bridgeUrl,now,expires).run();
  return {ok:true,invoice:{invoice_id:id,network,amount_display:amount,recipient:cfg.recipient,token_contract:cfg.contract,decimals:cfg.decimals,expires_at:expires,bridge_url:url,chain_id:cfg.chainId||null},existing:false};
}
async function paymentStatus(env,user,id) {
  if (!env.PAYMENTS_DB) throw new Error("Payment database is not connected");
  const row=await env.PAYMENTS_DB.prepare("SELECT invoice_id,network,amount_display,recipient,status,tx_hash,created_at,expires_at,paid_at,credited_at FROM payment_invoices WHERE invoice_id=? AND telegram_id=?").bind(id,user.id).first();
  if (!row) throw new Error("Invoice not found");
  return row;
}
async function scanPaymentTransfers(env, invoices) {
  const found=[];
  const byNetwork=Object.groupBy ? Object.groupBy(invoices,x=>x.network) : invoices.reduce((a,x)=>(a[x.network]??=[]).push(x),{});
  for (const [network, rows] of Object.entries(byNetwork)) {
    const cfg=PAYMENT_NETWORKS[network]; if (!cfg) continue;
    const oldest=Math.min(...rows.map(x=>Number(x.created_at)))-60;
    try {
      if (network==="TON") {
        const u=new URL("https://toncenter.com/api/v3/jetton/transfers");
        u.searchParams.set("owner_address",cfg.recipient);u.searchParams.set("direction","in");
        u.searchParams.set("jetton_master",cfg.contract);u.searchParams.set("limit","100");u.searchParams.set("sort","desc");u.searchParams.set("start_utime",String(oldest));
        const r=await fetch(u,{headers:env.TONCENTER_API_KEY?{"X-API-Key":env.TONCENTER_API_KEY}:{},signal:AbortSignal.timeout(10000)});
        const d=await r.json(); if(!r.ok) throw new Error("TON provider error");
        for(const t of d.jetton_transfers||[]) if(!t.transaction_aborted && tonAddressKey(t.jetton_master)===tonAddressKey(cfg.contract) && tonAddressKey(t.destination)===tonAddressKey(cfg.recipient)) found.push({network,hash:t.transaction_hash,units:String(t.amount),time:Number(t.transaction_now||0),to:t.destination});
      } else if (network==="TRON") {
        const u=new URL("https://api.trongrid.io/v1/accounts/"+cfg.recipient+"/transactions/trc20");
        u.searchParams.set("only_confirmed","true");u.searchParams.set("only_to","true");u.searchParams.set("contract_address",cfg.contract);u.searchParams.set("limit","200");u.searchParams.set("order_by","block_timestamp,desc");u.searchParams.set("min_timestamp",String(oldest*1000));
        const r=await fetch(u,{headers:{"TRON-PRO-API-KEY":env.TRONGRID_API_KEY},signal:AbortSignal.timeout(10000)});
        const d=await r.json();if(!r.ok)throw new Error("TRON provider error");
        for(const t of d.data||[]) if(t.type==="Transfer" && String(t.token_info?.address||"").toLowerCase()===cfg.contract.toLowerCase() && t.to===cfg.recipient) found.push({network,hash:t.transaction_id,units:String(t.value),time:Math.floor(Number(t.block_timestamp)/1000),to:t.to});
      } else {
        const u=new URL("https://api.etherscan.io/v2/api");
        for(const [k,v] of Object.entries({chainid:String(cfg.chainId),module:"account",action:"tokentx",contractaddress:cfg.contract,address:cfg.recipient,page:"1",offset:"200",sort:"desc",apikey:env.ETHERSCAN_API_KEY}))u.searchParams.set(k,v);
        const [r,br]=await Promise.all([
          fetch(u,{signal:AbortSignal.timeout(10000)}),
          fetch("https://api.etherscan.io/v2/api?chainid="+cfg.chainId+"&module=proxy&action=eth_blockNumber&apikey="+encodeURIComponent(env.ETHERSCAN_API_KEY),{signal:AbortSignal.timeout(10000)})
        ]);
        const d=await r.json(), bd=await br.json();const noEvmTransactions=d.status==="0" && /no transactions found/i.test(String(d.message||""));
        if(!r.ok || (d.status!=="1" && !noEvmTransactions) || (d.status==="1" && !Array.isArray(d.result)))throw new Error("EVM explorer error");
        const latest=Number(BigInt(bd.result||"0x0"));
        const minConf=network==="ETHEREUM"?12:15;
        for(const t of (Array.isArray(d.result)?d.result:[])) {
          const block=Number(t.blockNumber), conf=Number(t.confirmations||Math.max(0,latest-block+1));
          if(String(t.contractAddress).toLowerCase()===cfg.contract.toLowerCase() && String(t.to).toLowerCase()===cfg.recipient.toLowerCase() && conf>=minConf)
            found.push({network,hash:t.hash,units:String(t.value),time:Number(t.timeStamp),to:t.to});
        }
      }
    } catch(e) { console.error("Payment scan provider failed",network,e?.message||e); }
  }
  return found;
}
async function creditPaidInvoice(env,row) {
  try {
    await bridge(row.bridge_url,row.telegram_id,{type:"credit_ads_upgrade",invoice_id:row.invoice_id});
    await env.PAYMENTS_DB.prepare("UPDATE payment_invoices SET credited_at=?,status='credited' WHERE invoice_id=? AND credited_at IS NULL")
      .bind(Math.floor(Date.now()/1000),row.invoice_id).run();
  } catch(e) { console.error("Payment credit retry needed",row.invoice_id,e?.message||e); }
}
async function scanPayments(env) {
  if(env.PAYMENTS_ENABLED !== "true" || !env.PAYMENTS_DB) return;
  const now=Math.floor(Date.now()/1000);
  const rows=(await env.PAYMENTS_DB.prepare("SELECT * FROM payment_invoices WHERE status IN ('pending','paid') AND created_at>? ORDER BY created_at LIMIT 500").bind(now-86400).all()).results||[];
  const paidRows=rows.filter(x=>x.status==="paid"&&!x.credited_at);
  for(const row of paidRows) await creditPaidInvoice(env,row);
  const pending=rows.filter(x=>x.status==="pending");
  if(!pending.length)return;
  const transfers=await scanPaymentTransfers(env,pending);
  for(const tx of transfers) {
    const row=pending.find(x=>x.network===tx.network && String(x.amount_units)===String(tx.units) && String(x.recipient).toLowerCase()===String(tx.to).toLowerCase() && tx.time>=Number(x.created_at)-60 && tx.time<=Number(x.expires_at)+300);
    if(!row || !tx.hash)continue;
    const stamp=Math.floor(Date.now()/1000);
    const result=await env.PAYMENTS_DB.batch([
      env.PAYMENTS_DB.prepare("INSERT OR IGNORE INTO payment_transactions (network,tx_hash,invoice_id,amount_units,confirmed_at) VALUES (?,?,?,?,?)").bind(tx.network,tx.hash,row.invoice_id,tx.units,stamp),
      env.PAYMENTS_DB.prepare("UPDATE payment_invoices SET status='paid',tx_hash=?,paid_at=? WHERE invoice_id=? AND status='pending' AND tx_hash IS NULL AND EXISTS (SELECT 1 FROM payment_transactions WHERE invoice_id=? AND tx_hash=?)").bind(tx.hash,stamp,row.invoice_id,row.invoice_id,tx.hash)
    ]);
    const updated=Number(result?.[1]?.meta?.changes||0);
    if(updated>0) await creditPaidInvoice(env,{...row,status:"paid",tx_hash:tx.hash,paid_at:stamp});
  }
  await env.PAYMENTS_DB.prepare("UPDATE payment_invoices SET status='expired' WHERE status='pending' AND expires_at<?").bind(now-600).run();
}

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

  if (method==="POST" && path==="/api/payments/create") {
    try {
      const b=await bodyJson(request), user=await verifyInitData(b.initData,env.TELEGRAM_BOT_TOKEN);
      if(!user)return json({ok:false,error:"Invalid or expired Telegram initData"},401);
      const invoice=await createInvoice(env,user,b);
      return json(invoice);
    } catch(e) { return json({ok:false,error:e.message||"Could not create payment invoice"},400); }
  }
  if (method==="POST" && path==="/api/payments/status") {
    try {
      const b=await bodyJson(request), user=await verifyInitData(b.initData,env.TELEGRAM_BOT_TOKEN);
      if(!user)return json({ok:false,error:"Invalid or expired Telegram initData"},401);
      const invoice=await paymentStatus(env,user,String(b.invoiceId||""));
      return json({ok:true,invoice});
    } catch(e) { return json({ok:false,error:e.message||"Could not read payment status"},404); }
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
        new_referral_reward:Number(s.new_referral_reward||0),ads_count:Number(s.ads_count||0),ads_cycle_started:Number(s.ads_cycle_started||0),ads_limit:Number(s.ads_limit||5),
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
      if (user.id !== ADMIN_TELEGRAM_ID) return json({ok:false,error:"Admin access only"},403);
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
  async scheduled(event, env, ctx) { ctx.waitUntil(scanPayments(env)); },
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
