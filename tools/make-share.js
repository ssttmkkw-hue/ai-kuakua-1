// 生成分享缩略图 share.png（600×600）：node tools/make-share.js（需要已安装 Playwright）
const path = require('path');
const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 600, height: 600 }, deviceScaleFactor: 1 });
  await p.goto('file://' + path.join(__dirname, 'share-card.html'));
  await p.evaluate(() => document.fonts.ready);
  await p.waitForTimeout(800);
  await p.locator('.card').screenshot({ path: path.join(__dirname, '..', 'share.png') });
  await b.close();
  console.log('share.png 已生成');
})();
