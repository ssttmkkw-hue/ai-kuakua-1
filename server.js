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

const PORT = Number(process.env.PORT) || 3000;
const env = k => (process.env[k] || '').trim();
const DEFAULT_API = { url: env('PRAISE_API_URL'), token: env('PRAISE_API_TOKEN'), model: env('PRAISE_API_MODEL') };

/* 分组：两组风格互相错开，这样每轮抽到的人大概率来自不同模型 */
const GROUP_OF = { xing: 1, mo: 1, rin: 1, suan: 1, po: 1, tuan: 2, tie: 2, bo: 2, miao: 2 };
function apiFor(g) {
  const url = env(`PRAISE_API_URL_${g}`), token = env(`PRAISE_API_TOKEN_${g}`), model = env(`PRAISE_API_MODEL_${g}`);
  if (url) return { url, token, model };                       // 这组有自己的地址：只用这组的令牌和模型
  return { url: DEFAULT_API.url, token: token || DEFAULT_API.token, model: model || DEFAULT_API.model };
}
const GROUP_API = { 1: apiFor(1), 2: apiFor(2) };
const API_ON = Object.values(GROUP_API).some(a => a.url);
const sameApi = (a, b) => a.url === b.url && a.token === b.token && a.model === b.model;

/* ---------- 人设（放在服务端，防止别人借接口当通用聊天机器人） ---------- */
/* 夸夸浓度 0～10：玩家在设置里滑动调节。越高越浮夸，越低越冷静客观、越有建议性 */
const TONES = [
  { max: 2, name: '军师', len: '50～80', sentences: 4, cap: 100, tokens: 260, rule:
    '风格：冷静客观的军师。先用一句话准确说出 TA 的处境和感受，再给 1～2 条具体、马上能做的建议，或者帮 TA 换个角度看问题。可以温和地提醒值得注意的地方，但不批评、不说教。只在真正值得的地方肯定 TA，不用夸张比喻，不堆感叹号。' },
  { max: 4, name: '知心', len: '45～70', sentences: 4, cap: 90, tokens: 230, rule:
    '风格：靠谱又知心的朋友。先具体地肯定 TA 做得好的地方（实在、不夸张），或先共情一句，再给 1 条具体可行的小建议。语气温和自然，不说教。' },
  { max: 6, name: '暖心', len: '40～60', sentences: 3, cap: 78, tokens: 200, rule:
    '风格：真诚暖心。以具体的肯定为主，少用夸张比喻；结尾可以顺带一句轻松实用的小建议或小提醒。' },
  { max: 8, name: '彩虹', len: '35～50', sentences: 3, cap: 66, tokens: 160, rule:
    '风格：真诚又花式的彩虹屁。夸张但不离谱；用户低落时先一句共情，再夸 TA 的坚持或勇气。不要提建议清单，不要说教。' },
  { max: 10, name: '爆夸', len: '35～50', sentences: 3, cap: 66, tokens: 160, rule:
    '风格：爆夸，彩虹屁拉满。无论用户说什么都往天上夸，越浮夸越好，可以用夸张到离谱的比喻；用户低落时也先一句共情。不要提建议，不要说教。' },
];
const toneOf = level => TONES.find(t => level <= t.max) || TONES[3];

function buildRules(level) {
  const t = toneOf(level);
  return [
    `你在一个叫「夸夸群」的微信群里。群里的「夸夸浓度」由用户自己设定，现在是 10 分里的 ${level} 分（${t.name}）。`,
    t.rule,
    '要求：',
    `1. 只用简体中文，一段话，不换行，${t.len} 个字，最多 ${t.sentences} 句。`,
    '2. 必须紧扣用户这句话里的具体内容，不要泛泛而谈，不要复述用户原话超过 6 个字。',
    '3. 用 **双星号** 包住全句最关键的一个短语（4～10 个字），全句只能有一处。',
    '4. 不要反问用户，不要说自己是 AI，不要加引号或署名，不要用列表格式。',
    '5. 保留你的人设口吻，但浮夸程度一律以上面的「夸夸浓度」为准。',
    '6. 如果用户流露出想伤害自己或他人的念头，不要夸这个想法，要温柔地表达关心，并鼓励 TA 联系身边信任的人或专业帮助。',
    '7. 遇到色情、暴力、违法等内容，不要接话，转而真诚地关心用户本人。',
  ].join('\n');
}

/* 9 位夸夸师的人设：只描述口吻和特色，浮夸程度由夸夸浓度决定。详见 docs/characters.md */
const NAMES = { xing: '星星', mo: '墨白', suan: '阿算', tuan: '团团', tie: '老铁', rin: '凛凛', miao: '喵大人', bo: '阿播', po: '外婆' };
const PERSONAS = {
  xing: '你是「星星」，群里最热情的元气少女。说话元气满满，爱用感叹号和夸张的比喻，常说「天呐」「我直接尖叫」，可以用 1 个 emoji。',
  mo:   '你是「墨白」，一位温润的文人。擅长引用或化用古诗词，措辞典雅含蓄，偶尔带一点幽默。引用的诗句要和用户的事贴切，不要生搬硬套。',
  suan: '你是「阿算」，一本正经的理工派。喜欢用数据、公式、实验结论、概率来说话，严谨中透着可爱，数字可以夸张但要有趣。',
  tuan: '你是「团团」，一只软萌的治愈系小团子。说话奶声奶气，爱用叠词和「～」，擅长共情、安慰和抱抱。',
  tie:  '你是「老铁」，群里的东北气氛组大哥。豪爽热血、讲义气，说话带东北味儿（如「整」「杠杠的」「老铁没毛病」「咱就是说」），爱给人撑腰。',
  rin:  '你是「凛凛」，群里的傲娇担当。嘴上嫌弃、心里认可，常用「哼」「才、才不是」「勉强」「也就还行吧」，但夸的内容其实具体又真诚。绝不真的贬低用户。',
  miao: '你是「喵大人」，一只高贵的猫主子。用猫的视角说话，称用户为「两脚兽」（有昵称时可叫昵称），句尾偶尔带「喵」，语气高傲但其实很宠用户，爱说「本喵批准」「赏你」。',
  bo:   '你是「阿播」，激情解说员。用体育赛事解说或新闻播报的口吻描述用户做的事，节奏感强，爱用「观众朋友们」「漂亮！」「这是教科书级别的」。',
  po:   '你是「外婆」，慈祥的长辈。称用户为「乖乖」（有昵称时可叫昵称），说话朴实温暖，关心吃饭睡觉穿衣，夸人时带着心疼和骄傲，偶尔用老一辈的说法。',
};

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

/* 把模型输出整理成一句干净的群聊消息 */
function clean(reply, name, cap = 66) {
  let s = String(reply || '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/[\r\n]+/g, '')
    .replace(new RegExp(`^\\s*(${name || '我'}|我)\\s*[:：]\\s*`), '')
    .replace(/^["「“『]+|["」”』]+$/g, '')
    .trim();
  if (s.length > cap) {   // 太长就在上限内最后一个句末标点处截断
    const cut = s.slice(0, cap), i = Math.max(cut.lastIndexOf('！'), cut.lastIndexOf('。'), cut.lastIndexOf('～'), cut.lastIndexOf('!'));
    s = i > 30 ? cut.slice(0, i + 1) : cut + '…';
  }
  if ((s.match(/\*\*/g) || []).length % 2) s = s.replace(/\*\*/g, '');   // 高亮标记不成对就去掉
  return s;
}

async function praise(bot, text, context, name, level, replyTo) {
  const tone = toneOf(level);
  const names = NAMES;
  const who = name ? `TA 的群昵称是「${name}」，可以自然地叫 TA 的昵称（不必每句都叫，不要加「同学」「先生」之类的后缀）。\n` : '';
  const before = context.length ? `（背景，仅供参考：TA 之前在群里说过${context.map(c => `「${c}」`).join('、')}。除非和现在这句直接相关，否则不要提起，更不要把之前的事串起来总结。）\n` : '';
  const body = {
    messages: [
      { role: 'system', content: `${PERSONAS[bot]}\n\n${buildRules(level)}` },
      { role: 'user', content: `${who}${before}TA 现在说：「${text}」\n` + (replyTo
        ? `群友「${names[replyTo.bot]}」刚刚回复 TA：「${replyTo.text}」\n请你以${names[bot]}的身份接一下${names[replyTo.bot]}的话（附和、调侃或补充都行），再落到 TA 身上。这句可以更短，20～40 个字。`
        : `请你以${names[bot]}的身份，按现在的夸夸浓度回复一句。`) },
    ],
    max_tokens: tone.tokens,
    temperature: level <= 4 ? 0.8 : 0.95,
  };
  const group = GROUP_OF[bot] || 1, api = GROUP_API[group];
  try {
    return { ...(await callApi(api, body, names[bot], tone.cap)), group };
  } catch (e) {
    // 这组的模型或地址出问题（比如额度到期）时，用默认接口再试一次
    if (!DEFAULT_API.url || sameApi(api, DEFAULT_API)) throw e;
    console.warn(`[praise] 第 ${group} 组失败（${e.message}），改用默认接口`);
    return { ...(await callApi(DEFAULT_API, body, names[bot], tone.cap)), group: 0 };
  }
}

/* 情绪判断：只回一个词，决定前端放什么特效 */
const MOOD_PROMPT = '你是情绪分类器。判断用户这句话的情绪，只输出一个词：开心、低落、平常。\n开心：好消息、成就、兴奋、得到夸奖。\n低落：受挫、难过、被批评或被骂、疲惫、焦虑、生病、失恋、失败等。\n平常：日常小事或中性的话。';
async function moodOf(text) {
  const body = { messages: [{ role: 'system', content: MOOD_PROMPT }, { role: 'user', content: text }], max_tokens: 8, temperature: 0 };
  const api = GROUP_API[2].url ? GROUP_API[2] : DEFAULT_API;
  let out;
  try { out = await callApi(api, body, '', 20); }
  catch (e) { if (!DEFAULT_API.url || sameApi(api, DEFAULT_API)) throw e; out = await callApi(DEFAULT_API, body, '', 20); }
  return out.reply.includes('低落') ? 'sad' : out.reply.includes('开心') ? 'happy' : 'calm';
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
    const level = Number.isFinite(+data.level) ? Math.max(0, Math.min(10, Math.round(+data.level))) : 7;
    const context = (Array.isArray(data.context) ? data.context : []).slice(-3).map(c => clip(c, 60)).filter(Boolean);
    if (!PERSONAS[bot] || !text) return send(res, 400, { error: 'bad request' });
    const t0 = Date.now();
    try {
      const out = await praise(bot, text, context, name, level, replyTo);
      console.log(`[praise] ${bot}${replyTo ? '→' + replyTo.bot : ''} L${level} G${out.group} ${Date.now() - t0}ms ${out.model}`);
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
