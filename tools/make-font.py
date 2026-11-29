"""
生成页面用的字体子集 fonts/zcool-kuaile.woff2

ZCOOL KuaiLe 完整字体有 1.5MB，这里只截取 index.html 里实际出现的字（去掉代码注释后），
再补上英文字母、数字和常用标点。页面文字改动后重新运行一次：

    pip install fonttools brotli
    python tools/make-font.py

字体协议：SIL Open Font License 1.1，见 fonts/OFL.txt
"""
import os, re
from fontTools import subset

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'tools', 'fonts', 'ZCOOLKuaiLe-Regular.ttf')
OUT = os.path.join(ROOT, 'fonts', 'zcool-kuaile.woff2')

html = open(os.path.join(ROOT, 'index.html'), encoding='utf-8').read()
html = re.sub(r'<!--.*?-->', '', html, flags=re.S)        # HTML 注释
html = re.sub(r'/\*.*?\*/', '', html, flags=re.S)         # CSS / JS 块注释
html = re.sub(r'(?m)(^|[^:\'"\\])//[^\n]*', r'\1', html)  # JS 行注释（避开 https://）

chars = {c for c in html if ord(c) > 0x7f}
chars |= {chr(c) for c in range(0x20, 0x7f)}                # 英文字母、数字、半角标点
chars |= set('，。！？、；：「」『』（）《》【】—…～·“”‘’　０１２３４５６７８９')

opts = subset.Options()
opts.flavor = 'woff2'
opts.layout_features = ['*']
opts.name_IDs = ['*']
opts.notdef_outline = True
font = subset.load_font(SRC, opts)
sub = subset.Subsetter(opts)
sub.populate(text=''.join(sorted(chars)))
sub.subset(font)
subset.save_font(font, OUT, opts)

cmap = font.getBestCmap()
missing = sorted(c for c in chars if ord(c) not in cmap and not c.isspace())
print(f'收录 {len(chars)} 个字符，字体里有 {len(chars) - len(missing)} 个，生成 {OUT}（{os.path.getsize(OUT) / 1024:.1f} KB）')
if missing: print('字体里没有、会退回系统字体的字符：', ''.join(missing))
