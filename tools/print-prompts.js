// 打印真正发给 AI 的请求体，方便检查人设和规则
// 用法：node tools/print-prompts.js [角色id] [浓度0～10] [玩家的话] [昵称]
//   例：node tools/print-prompts.js suan 7 今天按时起床了 小雨
//   接话：node tools/print-prompts.js tie 7 考试过了 "" mo "妙哉，十年寒窗终得偿"
const { NAMES, buildPraiseRequest, buildMoodRequest } = require('../prompts');
const [bot = 'suan', level = '7', text = '今天按时起床了', name = '', rtBot, rtText] = process.argv.slice(2);
if (!NAMES[bot]) { console.error('角色 id 只能是：' + Object.keys(NAMES).join(' ')); process.exit(1); }
const replyTo = rtBot ? { bot: rtBot, text: rtText || '' } : null;
const { body, cap } = buildPraiseRequest({ bot, text, name, level: +level, replyTo });
console.log(`===== 夸奖请求：${NAMES[bot]}，浓度 ${level} 分${replyTo ? `，接 ${NAMES[rtBot]} 的话` : ''}（返回文字超过 ${cap} 字会截断）=====`);
console.log(JSON.stringify(body, null, 2));
console.log('\n===== 情绪判断请求 =====');
console.log(JSON.stringify(buildMoodRequest(text), null, 2));
