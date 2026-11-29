/**
 * AI 夸夸群 —— 服务端
 *
 * 作用：
 *   1. 提供网页 index.html
 *   2. 提供 /api/praise：替网页去调用 AI 接口。接口地址和令牌只放在服务端环境变量里，网页里看不到
 *
 * 环境变量（在 Render 后台 Environment 里填，不要写进代码库）：
 *   PRAISE_API_URL    默认 AI 接口地址（阿里云函数计算地址）。都不填时网页只有兜底话
 *   PRAISE_API_TOKEN  默认访问令牌，可选。免费额度地址不需要，付费地址需要
 *   PRAISE_API_MODEL  默认模型，可选。不填则由函数按顺序自动降级
 *
 *   分组（9 位夸夸师分两组，每组可以用不同的模型；分组名单见下方 GROUP_OF）：
 *   PRAISE_API_URL_1 / PRAISE_API_TOKEN_1 / PRAISE_API_MODEL_1   第 1 组
 *   PRAISE_API_URL_2 / PRAISE_API_TOKEN_2 / PRAISE_API_MODEL_2   第 2 组
 *   每一项都可以不填：不填就沿用上面的默认值。某组请求失败时，自动改用默认接口再试一次。
 *
 * 只依赖 Node 18+ 自带的模块和 fetch，不需要 npm install 任何包。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { NAMES, PERSONAS, buildPraiseRequest, buildClosingRequest, clean, buildMoodRequest, parseMood } = require('./prompts');   // 发给 AI 的全部内容

const PORT = Number(process.env.PORT) || 3000;
const env = k => (process.env[k] || '').trim();
const DEFAULT_API = { url: env('PRAISE_API_URL'), token: env('PRAISE_API_TOKEN'), model: env('PRAISE_API_MODEL') };

/* 分组：两组风格互相错开，这样每轮抽到的人大概率来自不同模型 */
const GROUP_OF = { xing: 1, mo: 1, rin: 1, suan: 1, xixi: 1, tuan: 2, tie: 2, lu: 2, lang: 2 };
function apiFor(g) {
  const url = env(`PRAISE_API_URL_${g}`), token = env(`PRAISE_API_TOKEN_${g}`), model = env(`PRAISE_API_MODEL_${g}`);
  if (url) return { url, token, model };                       // 这组有自己的地址：只用这组的令牌和模型
  return { url: DEFAULT_API.url, token: token || DEFAULT_API.token, model: model || DEFAULT_API.model };
}
const GROUP_API = { 1: apiFor(1), 2: apiFor(2) };
const API_ON = Object.values(GROUP_API).some(a => a.url);
const sameApi = (a, b) => a.url === b.url && a.token === b.token && a.model === b.model;

/* ---------- 简单限流：防止付费额度被刷 ---------- */
const PER_IP = { limit: 60, windowMs: 60_000 };     // 每个 IP 每分钟最多 60 次（每条消息 4～6 次请求，约 10 条消息）
const GLOBAL = { limit: 2000, windowMs: 60_000 };   // 全站每分钟最多 2000 次
const hits = new Map();
let globalHits = { n: 0, reset: Date.now() + GLOBAL.windowMs };
function allow(ip) {
  const now = Date.now();
  if (now > globalHits.reset) globalHits = { n: 0, reset: now + GLOBAL.windowMs };
  if (++globalHits.n > GLOBAL.limit) return false;
  let h = hits.get(ip);
  if (!h || now > h.reset) { h = { n: 0, reset: now + PER_IP.windowMs }; hits.set(ip, h); }
  return ++h.n <= PER_IP.limit;
}
setInterval(() => { const now = Date.now(); for (const [ip, h] of hits) if (now > h.reset) hits.delete(ip); }, 5 * 60_000).unref();

/* ---------- 工具 ---------- */
function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req, max = 8 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > max) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);


async function praise(bot, text, context, name, level, replyTo, closing, mega, angle) {
  const { body, cap } = closing
    ? buildClosingRequest({ bot, text, name, history: closing.history, replies: closing.replies })   // 难过时的认真总结
    : buildPraiseRequest({ bot, text, context, name, level, replyTo, mega, angle });
  const group = GROUP_OF[bot] || 1, api = GROUP_API[group];
  try {
    return { ...(await callApi(api, body, NAMES[bot], cap)), group };
  } catch (e) {
    // 这组的模型或地址出问题（比如额度到期）时，用默认接口再试一次
    if (!DEFAULT_API.url || sameApi(api, DEFAULT_API)) throw e;
    console.warn(`[praise] 第 ${group} 组失败（${e.message}），改用默认接口`);
    return { ...(await callApi(DEFAULT_API, body, NAMES[bot], cap)), group: 0 };
  }
}

/* 情绪判断：请求内容见 prompts.js */
async function moodOf(text) {
  const body = buildMoodRequest(text);
  const api = GROUP_API[2].url ? GROUP_API[2] : DEFAULT_API;
  let out;
  try { out = await callApi(api, body, '', 20); }
  catch (e) { if (!DEFAULT_API.url || sameApi(api, DEFAULT_API)) throw e; out = await callApi(DEFAULT_API, body, '', 20); }
  return parseMood(out.reply);
}

async function callApi(api, base, name, cap) {
  if (!api.url) throw new Error('no url');
  const body = { ...base };
  if (api.model) body.model = api.model;
  const headers = { 'Content-Type': 'application/json' };
  if (api.token) headers.Authorization = `Bearer ${api.token}`;
  const r = await fetch(api.url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`upstream ${r.status}`);
  const d = await r.json();
  const reply = clean(d.reply, name, cap);
  if (!reply) throw new Error('empty reply');
  return { reply, model: d.usedModel || api.model || '' };
}

/* ---------- 路由 ---------- */
const INDEX = path.join(__dirname, 'index.html');
const SHARE = path.join(__dirname, 'share.png');
const FONT = path.join(__dirname, 'fonts', 'zcool-kuaile.woff2');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    return fs.readFile(INDEX, 'utf8', (err, html) => {
      if (err) return send(res, 500, 'error', 'text/plain');
      // 分享卡片的图片必须是完整网址，按访问的域名替换占位符
      const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0];
      const origin = `${proto}://${req.headers.host || 'localhost'}`.replace(/[^\w:/.\-]/g, '');
      send(res, 200, html.replace(/__ORIGIN__/g, origin), 'text/html; charset=utf-8', { 'Cache-Control': 'no-cache' });
    });
  }
  if (req.method === 'GET' && url.pathname === '/fonts/zcool-kuaile.woff2') {   // 自带的标题字体子集
    return fs.readFile(FONT, (err, buf) => err ? send(res, 404, 'not found', 'text/plain') : send(res, 200, buf, 'font/woff2', { 'Cache-Control': 'public, max-age=604800' }));
  }
  if (req.method === 'GET' && url.pathname === '/share.png') {
    return fs.readFile(SHARE, (err, buf) => err ? send(res, 404, 'not found', 'text/plain') : send(res, 200, buf, 'image/png', { 'Cache-Control': 'public, max-age=86400' }));
  }
  if (req.method === 'GET' && url.pathname === '/api/health') {
    return send(res, 200, { ok: true, api: API_ON });
  }
  if (req.method === 'POST' && url.pathname === '/api/mood') {
    if (!API_ON) return send(res, 503, { error: 'api not configured' });
    if (!allow(ip)) return send(res, 429, { error: 'too many requests' });
    let data;
    try { data = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad request' }); }
    const text = clip(data.text, 120);
    if (!text) return send(res, 400, { error: 'bad request' });
    const t0 = Date.now();
    try { const mood = await moodOf(text); console.log(`[mood] ${mood} ${Date.now() - t0}ms`); return send(res, 200, { mood }); }
    catch (e) { console.warn(`[mood] failed: ${e.message}`); return send(res, 502, { error: 'upstream failed' }); }
  }
  if (req.method === 'POST' && url.pathname === '/api/praise') {
    if (!API_ON) return send(res, 503, { error: 'api not configured' });
    if (!allow(ip)) return send(res, 429, { error: 'too many requests' });
    let data;
    try { data = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad request' }); }
    const bot = String(data.bot || '');
    const text = clip(data.text, 120);
    const name = clip(data.name, 10).replace(/[「」"'<>\\]/g, '');
    const rt = data.replyTo && typeof data.replyTo === 'object' ? data.replyTo : null;
    const replyTo = rt && PERSONAS[String(rt.bot)] && String(rt.bot) !== bot ? { bot: String(rt.bot), text: clip(String(rt.text || '').replace(/\*\*/g, ''), 90) } : null;
    const cl = data.closing && typeof data.closing === 'object' ? data.closing : null;
    const closing = cl ? {
      history: (Array.isArray(cl.history) ? cl.history : []).slice(-6).map(c => clip(c, 60)).filter(Boolean),
      replies: (Array.isArray(cl.replies) ? cl.replies : []).slice(0, 9).filter(r => r && PERSONAS[String(r.bot)]).map(r => ({ bot: String(r.bot), text: clip(String(r.text || '').replace(/\*\*/g, ''), 90) })),
    } : null;
    const level = Number.isFinite(+data.level) ? Math.max(0, Math.min(10, Math.round(+data.level))) : 7;
    const mega = data.mega === true;
    const angle = Number.isInteger(data.angle) && data.angle >= 0 && data.angle < 20 ? data.angle : -1;
    const context = (Array.isArray(data.context) ? data.context : []).slice(mega ? -5 : -3).map(c => clip(c, 60)).filter(Boolean);
    if (!PERSONAS[bot] || !text) return send(res, 400, { error: 'bad request' });
    const t0 = Date.now();
    try {
      const out = await praise(bot, text, context, name, level, replyTo, closing, mega, angle);
      console.log(`[praise] ${bot}${replyTo ? '→' + replyTo.bot : ''}${closing ? '（认真总结）' : ''}${mega ? '（全员爆夸）' : ''}${angle >= 0 ? ' A' + angle : ''} L${level} G${out.group} ${Date.now() - t0}ms ${out.model}`);
      return send(res, 200, out);
    } catch (e) {
      console.warn(`[praise] ${bot} failed after ${Date.now() - t0}ms: ${e.message}`);
      return send(res, 502, { error: 'upstream failed' });
    }
  }
  send(res, 404, { error: 'not found' });
});

server.listen(PORT, () => {
  console.log(`AI 夸夸群 running on :${PORT}  (AI 接口${API_ON ? '已配置' : '未配置，只有兜底话'})`);
  for (const g of [1, 2]) {   // 只打印是否独立配置和模型名，不打印地址和令牌
    const a = GROUP_API[g], who = Object.keys(GROUP_OF).filter(k => GROUP_OF[k] === g).map(k => NAMES[k]).join('、');
    console.log(`  第 ${g} 组（${who}）：${env('PRAISE_API_URL_' + g) ? '独立地址' : '默认地址'}，模型 ${a.model || '自动'}`);
  }
});
