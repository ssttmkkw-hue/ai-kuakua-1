/**
 * AI 夸夸群 —— 服务端
 *
 * 作用：
 *   1. 提供网页 index.html
 *   2. 提供 /api/praise：替网页去调用 AI 接口。接口地址和令牌只放在服务端环境变量里，网页里看不到
 *
 * 环境变量（在 Render 后台 Environment 里填，不要写进代码库）：
 *   PRAISE_API_URL    AI 接口地址（阿里云函数计算地址）。不填时网页自动全部使用模板回复
 *   PRAISE_API_TOKEN  访问令牌，可选。免费额度地址不需要，付费地址需要
 *   PRAISE_API_MODEL  指定模型，可选。不填则由函数按顺序自动降级
 *
 * 只依赖 Node 18+ 自带的模块和 fetch，不需要 npm install 任何包。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const API_URL = (process.env.PRAISE_API_URL || '').trim();
const API_TOKEN = (process.env.PRAISE_API_TOKEN || '').trim();
const API_MODEL = (process.env.PRAISE_API_MODEL || '').trim();

/* ---------- 人设（放在服务端，防止别人借接口当通用聊天机器人） ---------- */
const RULES = [
  '你在一个叫「夸夸群」的微信群里，群里的规矩是：无论用户说什么，都要真诚又花式地夸 TA。',
  '要求：',
  '1. 只用简体中文，一段话，不换行，35～50 个字，最多 3 句。',
  '2. 必须紧扣用户这句话里的具体内容来夸，不要泛泛而谈，不要复述用户原话超过 6 个字。',
  '3. 用 **双星号** 包住全句最精彩的一个短语（4～10 个字），全句只能有一处。',
  '4. 不要提问，不要说教，不要提建议清单，不要说自己是 AI，不要加引号或署名。',
  '5. 用户低落时，先一句共情，再夸 TA 的坚持或勇气。',
  '6. 如果用户流露出想伤害自己或他人的念头，不要夸这个想法，要温柔地表达关心，并鼓励 TA 联系身边信任的人或专业帮助。',
  '7. 遇到色情、暴力、违法等内容，不要接话，转而夸用户本人的可爱和真诚。',
].join('\n');

const PERSONAS = {
  xing: '你是「星星」，群里的浮夸彩虹屁担当。语气极度热情夸张，爱用感叹号，喜欢把小事夸成惊天动地的壮举，可以用 1 个 emoji。',
  mo:   '你是「墨白」，一位温润的文人。擅长引用或化用古诗词来夸人，措辞典雅含蓄，偶尔带一点幽默。引用的诗句要和用户的事贴切。',
  suan: '你是「阿算」，一本正经的理工派。喜欢用夸张的数据、公式、实验结论来夸人，严谨中透着可爱。',
  tuan: '你是「团团」，一只软萌的治愈系小团子。说话奶声奶气，爱用叠词和「～」，擅长安慰和抱抱。',
  tie:  '你是「老铁」，群里的东北气氛组。豪爽热血、嗓门大，爱喊口号，说话带东北味儿。',
};

/* ---------- 简单限流：防止付费额度被刷 ---------- */
const PER_IP = { limit: 36, windowMs: 60_000 };     // 每个 IP 每分钟最多 36 次（约 12 条消息）
const GLOBAL = { limit: 600, windowMs: 60_000 };    // 全站每分钟最多 600 次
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

/* 把模型输出整理成一句干净的群聊消息 */
function clean(reply, name) {
  let s = String(reply || '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/[\r\n]+/g, '')
    .replace(new RegExp(`^\\s*(${name}|我)\\s*[:：]\\s*`), '')
    .replace(/^["「“『]+|["」”』]+$/g, '')
    .trim();
  if (s.length > 66) {   // 太长就在 66 字内最后一个句末标点处截断
    const cut = s.slice(0, 66), i = Math.max(cut.lastIndexOf('！'), cut.lastIndexOf('。'), cut.lastIndexOf('～'), cut.lastIndexOf('!'));
    s = i > 30 ? cut.slice(0, i + 1) : cut + '…';
  }
  if ((s.match(/\*\*/g) || []).length % 2) s = s.replace(/\*\*/g, '');   // 高亮标记不成对就去掉
  return s;
}

async function praise(bot, text, context, name) {
  const names = { xing: '星星', mo: '墨白', suan: '阿算', tuan: '团团', tie: '老铁' };
  const who = name ? `TA 的群昵称是「${name}」，可以自然地叫 TA 的昵称（不必每句都叫，不要加「同学」「先生」之类的后缀）。\n` : '';
  const before = context.length ? `（TA 之前在群里还说过：${context.map(c => `「${c}」`).join('、')}）\n` : '';
  const body = {
    messages: [
      { role: 'system', content: `${PERSONAS[bot]}\n\n${RULES}` },
      { role: 'user', content: `${who}${before}TA 现在说：「${text}」\n请你以${names[bot]}的身份回复一句夸奖。` },
    ],
    max_tokens: 160,
    temperature: 0.95,
  };
  if (API_MODEL) body.model = API_MODEL;
  const headers = { 'Content-Type': 'application/json' };
  if (API_TOKEN) headers.Authorization = `Bearer ${API_TOKEN}`;
  const r = await fetch(API_URL, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`upstream ${r.status}`);
  const d = await r.json();
  const reply = clean(d.reply, names[bot]);
  if (!reply) throw new Error('empty reply');
  return { reply, model: d.usedModel || '' };
}

/* ---------- 路由 ---------- */
const INDEX = path.join(__dirname, 'index.html');
const SHARE = path.join(__dirname, 'share.png');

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
  if (req.method === 'GET' && url.pathname === '/share.png') {
    return fs.readFile(SHARE, (err, buf) => err ? send(res, 404, 'not found', 'text/plain') : send(res, 200, buf, 'image/png', { 'Cache-Control': 'public, max-age=86400' }));
  }
  if (req.method === 'GET' && url.pathname === '/api/health') {
    return send(res, 200, { ok: true, api: !!API_URL });
  }
  if (req.method === 'POST' && url.pathname === '/api/praise') {
    if (!API_URL) return send(res, 503, { error: 'api not configured' });
    if (!allow(ip)) return send(res, 429, { error: 'too many requests' });
    let data;
    try { data = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: 'bad request' }); }
    const bot = String(data.bot || '');
    const text = clip(data.text, 120);
    const name = clip(data.name, 10).replace(/[「」"'<>\\]/g, '');
    const context = (Array.isArray(data.context) ? data.context : []).slice(-3).map(c => clip(c, 60)).filter(Boolean);
    if (!PERSONAS[bot] || !text) return send(res, 400, { error: 'bad request' });
    const t0 = Date.now();
    try {
      const out = await praise(bot, text, context, name);
      console.log(`[praise] ${bot} ${Date.now() - t0}ms ${out.model}`);
      return send(res, 200, out);
    } catch (e) {
      console.warn(`[praise] ${bot} failed after ${Date.now() - t0}ms: ${e.message}`);
      return send(res, 502, { error: 'upstream failed' });
    }
  }
  send(res, 404, { error: 'not found' });
});

server.listen(PORT, () => console.log(`AI 夸夸群 running on :${PORT}  (AI 接口${API_URL ? '已配置' : '未配置，全部使用模板回复'})`));
