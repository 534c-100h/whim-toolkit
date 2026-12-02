# Whim Toolkit

小工具集合网站：纯静态、无框架、无构建步骤。`index.html` 只放页面骨架与各视图 HTML，每个工具的逻辑独立放在 `js/` 下的一个文件里。

| 工具 | 介绍 |
| --- | --- |
| 摩斯电码圆环 | 把一段文字的摩斯电码按时间比例铺满整个圆周，可调参数并导出 PNG |
| 猪圈密码字体 | Pigpen Cipher TTF：在线试用、字符映射表、字体文件下载 |
| ASCII 二进制字体 | Vertical ASCII（方角 / 圆角两版）：在线试用，TTF / WOFF 下载 |
| 时钟指针角度 | 输入时分秒，给出三针在钟面（12 点 = 0° 顺时针）与数学（3 点 = 0° 逆时针）两种约定下的角度，附钟面示意 |
| 日期间隔与中点 | 输入两个只有月日的日期：算相隔天数（结束更早按次年）与闭区间中点（1 或 2 天），可选是否考虑闰年 |
| 拼贴匿名信 | 输入一段中英文，用真实报纸版面与网页上剪下来的词和字拼成一封信；可换素材、点选更换，调字号、歪斜、词间距与行间距，导出 PNG / PDF / HTML |

## 使用

用浏览器访问站点即可；本地使用时也可以直接双击 `index.html`，无需服务器。页面通过 hash 路由切换视图：`#/` 主页、`#/morse`、`#/pigpen`、`#/ascii`、`#/clock`、`#/dategap`、`#/ransom`，顶栏导航仅在工具页显示。拼贴匿名信的素材库只在进入 `#/ransom` 时才加载：核心包 `js/ransom-data.js`（约 4.2 MB）进入即加载，扩展包 `js/ransom-data-ext.js`（约 1.1 MB，较生僻的汉字与低频英文词）在后台加载。

## 部署

纯静态站点，没有构建步骤，发布目录就是仓库根目录，可部署到 Netlify、GitHub Pages 等任意静态托管。仓库已带 `netlify.toml`，Netlify 导入后零配置；hash 路由不产生服务器端路径，无需重定向规则，无效路径由 `404.html` 引回首页。

## 目录结构

```text
index.html            页面骨架：顶栏与全部视图的 HTML，按顺序引入样式与脚本
css/
  base.css            共用样式：变量、顶栏、首页、面板与控件、工具页展示区
  morse.css           摩斯圆环专属样式
  clock.css           时钟页专属样式
  dategap.css         日期间隔与中点页专属样式
  ransom.css          拼贴匿名信专属样式
js/
  fonts.js            FONT_B64 字体内嵌数据与 @font-face 注入
  common.js           共用函数：escHtml、downloadFont、bindSize、bindBg
  router.js           hash 路由（自动识别 view-<名称> 的视图区块）
  morse.js            摩斯电码圆环
  pigpen.js           猪圈密码字体
  ascii.js            ASCII 二进制字体
  clock.js            时钟指针角度
  dategap.js          日期间隔与中点
  ransom.js           拼贴匿名信：挑裁片、排版、预览与导出
  ransom-data.js      自动生成：拼贴素材库核心包（进入工具页时加载）
  ransom-data-ext.js  自动生成：拼贴素材库扩展包（较生僻的汉字，用到才加载）
404.html              无效路径跳回首页
netlify.toml          Netlify 发布配置（根目录发布、无构建）
fonts/                js/fonts.js 内嵌字体的源文件，两者内容一致
scripts/
  embed_fonts.py      把 fonts/ 重新写入 js/fonts.js 的 FONT_B64
  ransom_sources.mjs  拼贴素材的真实网页来源清单
  ransom_capture.mjs  网页素材采集：打开真实网页，逐词 / 字取框截图并查出实际字体
  ransom_print.py     纸质素材：从人民日报电子版印刷 PDF 逐字裁取
  ransom_clips.py     裁片公共处理：截图块 + 方框 → 规范化的墨量图
  ransom_build.py     素材构建：截图 → 裁片；裁片 → 图集数据文件
```

## 字体的内嵌方式

两款字体共 5 个文件（TTF / WOFF）以 base64 形式写在 `js/fonts.js` 的 `FONT_B64` 常量中，首页卡片图标、在线试用与下载都直接使用内嵌数据。字体更新后，替换 `fonts/` 中的对应文件，然后执行：

```sh
python scripts/embed_fonts.py
```

脚本按 `FONT_B64` 的键名定位替换，需要 Python 3，无第三方依赖。

## 拼贴匿名信的素材库

拼贴匿名信里的每一个词、每一个字，都是从**真实页面**上原样剪下来的截图，不是用字体现排的。素材有两类来源，都记录在 `js/ransom-data.js` 的 `sources` 里（工具页的「素材来源」里也能看到全部页面地址）：

- **印刷版面**：《人民日报》电子版印刷用 PDF（内嵌方正报宋、黑体、楷体、大黑等报纸印刷字体）与美国最高法院公开判决书 PDF（U.S. Supreme Court Slip Opinions，内嵌经典美式印刷衬线体 Century Expanded），渲染后逐词 / 逐字裁取。
- **真实网页**：`scripts/ransom_sources.mjs` 列出的公开页面——中文的维基百科、维基文库、中国政府网、新华网、央视新闻、中国新闻网、澎湃新闻，以及英文的 Wikipedia、Wikisource、Standard Ebooks、BBC News、The Guardian、Paul Graham、arXiv、RFC Editor、CDC、MedlinePlus、NPR、Aeon、ProPublica、The Conversation、Vox、Literary Hub、MDN Web Docs、Stanford Encyclopedia of Philosophy 等。字体由各站点自己的 CSS 决定，在本机实际渲染出什么字体就按什么字体归类（宋体、微软雅黑、Noto Sans / Serif SC、Georgia、Libre Baskerville、Tiempos Text、Guardian Egyptian、Inter、Harriet Text、Academica Book、NPR Serif、Adobe Caslon Pro、Brut Grotesque、JetBrains Mono、Verdana、Arial 等）。

素材库的构成：常用字（按语料词频）收 6 种字体，依次递减到生僻字 1 种；英文常用词按词频收 2–6 种不同字体样式（覆盖约 2,000 个独立英文词），素材库里没有的英文单词会用真实单个字母裁片拼出来；另有多字词、词组、标点和数字。同一段文字里重复出现的词会尽量换着用不同的字体。裁片与调色板构建阶段都会过滤掉红底黑字及低对比度配色，确保字母混排拼词时依然清晰易读。

当前仓库里这份素材库共 14,557 个裁片，取自 27 个站点的 450 余个真实页面（人民日报 79 版、美国最高法院判决书 16 份、真实网页 350 余页）。按类别：汉字单字 7,058、英文整词 4,956（1,989 个独立英文词，其中 1,121 个常用词拥有 2–6 种字体样式）、中文多字词 736、单个字母 668（覆盖全部 52 个大小写字母，取自 19 个来源）、英文词组 452（216 个常用词组拥有 2 种字体样式）、标点 358、数字 329。网页一侧的字体取决于重建时机器上装了哪些字体——同一张来源清单在别的机器上重建，得到的字体可能不同。

### 重建素材库

需要一个工作目录（下载的 PDF、截图、裁片都放在这里，不进仓库；`.gitignore` 已忽略 `.ransom-cache/`），以及 Node ≥ 22、本机的 Chrome 或 Edge、Python 3（numpy、scipy、Pillow、PyMuPDF）：

```sh
node scripts/ransom_capture.mjs survey  .ransom-cache --jobs 3      # 逐页统计文字与字体用量 → survey.json
node scripts/ransom_capture.mjs vocab   .ransom-cache               # 按词频划分常用度层级与字体优先表 → vocab.json
python scripts/ransom_print.py          .ransom-cache --source all  # 人民日报 + 美国最高法院印刷 PDF → clips/print*.jsonl
node scripts/ransom_capture.mjs capture .ransom-cache --jobs 3      # 真实网页逐词截图 → cap/
python scripts/ransom_build.py crops    .ransom-cache               # 截图 → 裁片 → clips/web.jsonl
python scripts/ransom_build.py pack     .ransom-cache               # 全部裁片 → js/ransom-data.js、js/ransom-data-ext.js
```

几点说明：

- 采集脚本不依赖任何 npm 包，直接用 Node 内置的 WebSocket 驱动本机浏览器的 DevTools 协议；`CHROME_PATH` 可指定浏览器路径。采集按「词 × 字体」去重，同一个词的同一种字体只截一次，所以后面的页面大多很快。`capture` 支持断点续跑：中断后原命令再执行一次即可，已完成的页面会跳过。
- 采集会先等页面版面稳定再扫描，并在截图后核对取词位置没有变化；页面自己的脚本在加载后继续改版时（维基百科的目录折叠、延迟图片等），那一页会自动重来一次。
- 配额集中在 `ransom_capture.mjs` 顶部的 `CAPS` 与 `ORDER`（每类词最多几种字体、字体的优先顺序）和 `ransom_build.py` 的 `SPEC`（各类裁片的字号上限与墨量级数），调小即可得到更小的素材库。每次重建都会改写两个数据文件，在 git 历史里各新增约 3 MB。
- 印刷版的排版对标点做了挤压（逗号句号只占半格，相邻标点合排在同一格，前引号悬挂进前一个字的格子），`ransom_print.py` 按标点在字格里的墨迹位置逐类处理，裁片才不会带上邻字。
- 网页会变：隔一段时间重建，得到的裁片和现在仓库里的不会完全一样。采集对每个站点都是串行访问、翻页有间隔，并在 UA 里带上了工具标识。
- 数据文件沿用字体内嵌的做法，把图集以 base64 写在脚本里——双击 `file://` 打开时 `<img>` 会污染画布导致无法导出。图集用「墨量量化 + WebP 无损」编码：文字类图像用有损压缩几乎不省，无损 WebP 又比 PNG 小两成。

## 添加新工具

以新增工具 `xxx` 为例，按以下四步：

1. **视图区块**：在 `index.html` 中新增。路由会自动识别 `view-` 前缀的区块，无需登记：

   ```html
   <section id="view-xxx" class="view">
     <div class="tool">
       <aside class="panel">…控制面板…</aside>
       <main class="tmain">…展示区…</main>
     </div>
   </section>
   ```

2. **工具逻辑**：新建 `js/xxx.js`，沿用现有工具的 IIFE 写法，直接绑定视图内元素；需要时可用 `common.js` 的共用函数（`escHtml`、`downloadFont`、`bindSize`、`bindBg`）。最小骨架：

   ```js
   "use strict";

   (function xxxLab(){
     const $ = id => document.getElementById(id);
     // …绑定 #view-xxx 内的控件并渲染…
   })();
   ```

   写好后在 `index.html` 底部现有脚本之后追加一行：

   ```html
   <script src="js/xxx.js"></script>
   ```

3. **入口**：在顶栏 `<nav>` 与首页 `.cards` 中各加一个，链接指向 `#/xxx`：

   ```html
   <a href="#/xxx" data-nav="xxx">工具名</a>
   ```

4. **样式**：优先复用现有类——`panel`（左侧控制面板）、`seg`（分段按钮）、`btn` / `btn ghost`（按钮）、`row`（滑块 + 数字框）、`sample`（展示底板）、`hint` / `tip`（说明文字）等；确有专属样式时新建 `css/xxx.css`，并在 `index.html` 中排在 `css/base.css` 之后引入。

