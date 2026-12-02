#!/usr/bin/env node
/**
 * 拼贴匿名信素材采集：打开真实网页，在页面内取得每个词 / 字的精确位置，
 * 用高 DPR 截图，并经 DevTools 协议查出每个节点实际渲染所用的字体。
 *
 * 只依赖 Node ≥ 22（内置 WebSocket）与本机安装的 Chrome / Edge，无需 npm install。
 *
 *   node scripts/ransom_capture.mjs survey  <工作目录> [--only id,…] [--limit 页数] [--jobs 3]
 *   node scripts/ransom_capture.mjs vocab   <工作目录>
 *   node scripts/ransom_capture.mjs capture <工作目录> [--only id,…] [--limit 页数] [--dpr 3] [--jobs 3]
 *
 * survey   逐页统计文字与实际字体用量（不截图），写出 survey.json
 * vocab    由 survey.json 的词频划分常用度层级，写出 vocab.json
 * capture  按 vocab.json 的配额挑选词 / 字截图，写出 cap/<来源 id>/<序号>/{tile-*.png,cap.json}
 *
 * 配额思路：同一个「词 × 字体样式」只需截一次（同字体的同一词长得一样）；
 * 越常用的词允许出现在越多套字体里，生僻词只收一两种，字母 / 标点 / 数字按样式各收几份。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import SOURCES from './ransom_sources.mjs';

const VIEW_W = 1280;        // 视口宽（CSS px）
const TILE_H = 1600;        // 每块截图高（CSS px）；一个词所在的块必能把它完整装下
const MAX_Y = 10000;        // 采集时每页只取这个高度（CSS px）以内的词：长页面越往下越费截图，靠多采几页补
const MAX_SCAN = 45000;     // 每页最多做遮挡判定的候选词元数
const MAX_TOKENS = 3500;    // 每页最多选中的词元数
const DELAY_MS = 800;       // 每个浏览器线程翻页前的间隔

const UA_SUFFIX = 'WhimToolkit-ransom-corpus/1.0';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const HAN = /[\u4e00-\u9fff]/;
const PUNCT_OK = /^[.,!?;:'"“”‘’()\[\]{}\-–—…$%&#@+*\/\\=<>_|~^，。、；：？！“”‘’（）《》〈〉【】「」『』〔〕…～·]$/;

// 必收词汇：匿名信里常见、但按语料词频排不进前列的词，一律按最常用层级对待
const MUST = {
  en: ('pay money ransom cash million thousand hundred dollars dollar bring leave drop wait tonight tomorrow midnight today urgent warning danger ' +
    'tell anyone police call phone meet alone park bench safe return free hostage kidnap demand deadline hour week else never again away from help save ' +
    'life death kill dead alive blood bomb fire burn cut hand hands head eyes wife son daughter mother father child friend girl boy dear sincerely ' +
    'anonymous secret truth lies know want need must please bag box envelope note key car street corner bridge station hotel room bar bank account ' +
    'wallet gold documents files data password name address number letter midnight deliver forever goodbye hello sorry forgive trust promise obey ' +
    'warning last chance requirements immediately contact avoid followed watching surrounded hidden location instructions exchange deal agree ' +
    'sign reply answer message voice face photograph video evidence proof record release unharmed hurt harm family loved ones times minutes seconds').split(' '),
  han: ('赎金绑架人质通牒警告危险紧急午夜凌晨今晚明晚现金钱包账户密码地址电话联系见面交易交换条件价钱转账人质左轮手枪炸刀血死的活命救逃藏' +
    '撕票报案私了价钱黄金钻石珠宝飞机车票地铁票护照身份证件资料证据秘密真相失踪失窃偷盗贼匪徒徒警察局牢狱罪犯罪证审讯判决签字画押' +
    '纸条信封包裹箱子袋子背包钱包钥匙门牌楼层房间街道路口桥河湖海边山林城镇乡村店铺场馆厅室').split(''),
  zhWords: ['赎金', '绑架', '人质', '警告', '危险', '紧急', '午夜', '凌晨', '现金', '钱包', '账户', '密码', '地址', '电话', '联系', '见面', '交易',
    '交换', '条件', '价钱', '转账', '手枪', '炸弹', '警察', '报案', '失踪', '证据', '秘密', '真相', '签字', '纸条', '信封', '包裹', '钥匙', '门牌',
    '不准', '不许', '不要', '不能', '必须', '一定', '马上', '立刻', '否则', '的话', '时间', '地点', '小时', '分钟', '明天', '今天', '今晚', '昨晚',
    '之前', '以后', '不见', '不散', '告诉', '任何人', '别人', '家人', '孩子', '朋友', '先生', '女士', '您好', '最后', '通牒', '机会', '一次',
    '回来', '还给', '交给', '放在', '留在', '带走', '拿到', '收货', '收到', '看到', '听到', '发现', '找到', '记得', '认识', '保证', '答应', '同意'],
};

/* ---------- 命令行 ---------- */
function parseArgs(argv) {
  const [mode, work] = argv;
  const opt = { mode, work, only: null, limit: Infinity, dpr: 2.5, jobs: 3, start: 0 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--only') opt.only = new Set(argv[++i].split(','));
    else if (a === '--limit') opt.limit = +argv[++i];
    else if (a === '--dpr') opt.dpr = +argv[++i];
    else if (a === '--jobs') opt.jobs = +argv[++i];
    else if (a === '--start') opt.start = +argv[++i];
    else if (a === '--debug') opt.debug = true;
    else if (a === '--refill') opt.refill = true;
    else throw new Error('未知参数：' + a);
  }
  if (!mode || !work || !['survey', 'vocab', 'capture'].includes(mode)) {
    console.error('用法：ransom_capture.mjs <survey|vocab|capture> <工作目录> [--only id,…] [--limit n] [--dpr 3] [--jobs 3]');
    process.exit(2);
  }
  return opt;
}

/* ---------- Chrome 启动与 DevTools 协议 ---------- */
function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  const exe = candidates.find(p => existsSync(p));
  if (!exe) throw new Error('未找到 Chrome / Edge，可用环境变量 CHROME_PATH 指定浏览器路径');
  return exe;
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let seq = 0;
    const pending = new Map();
    const listeners = new Map();
    ws.addEventListener('open', () => resolve({
      send(method, params = {}, timeout = 60000) {
        return new Promise((res, rej) => {
          const id = ++seq;
          const t = setTimeout(() => { pending.delete(id); rej(new Error(method + ' 超时')); }, timeout);
          pending.set(id, { res: v => { clearTimeout(t); res(v); }, rej: e => { clearTimeout(t); rej(e); } });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      once(event, timeout = 30000) {
        return new Promise((res, rej) => {
          const list = listeners.get(event) || [];
          const t = setTimeout(() => { list.splice(list.indexOf(fn), 1); rej(new Error('等待 ' + event + ' 超时')); }, timeout);
          const fn = p => { clearTimeout(t); list.splice(list.indexOf(fn), 1); res(p); };
          list.push(fn); listeners.set(event, list);
        });
      },
      on(event, fn) { const list = listeners.get(event) || []; list.push(fn); listeners.set(event, list); },
      close() { try { ws.close(); } catch { /* ignore */ } },
    }));
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id); pending.delete(msg.id);
        if (msg.error) p.rej(new Error(msg.error.message)); else p.res(msg.result);
      } else if (msg.method) {
        for (const fn of listeners.get(msg.method) || []) fn(msg.params);
      }
    });
    ws.addEventListener('error', () => reject(new Error('无法连接浏览器调试端口')));
  });
}

// 每个工作线程一个独立的浏览器进程，互不干扰
async function launch(exe, dpr) {
  const profile = join(tmpdir(), 'ransom-chrome-' + process.pid + '-' + Math.random().toString(36).slice(2));
  mkdirSync(profile, { recursive: true });
  const child = spawn(exe, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync',
    '--disable-background-networking', '--disable-component-update', '--disable-breakpad', '--disable-features=Translate',
    '--mute-audio', '--hide-scrollbars', '--force-color-profile=srgb', '--font-render-hinting=none',
    `--window-size=${VIEW_W},${TILE_H}`, 'about:blank',
  ], { stdio: 'ignore' });
  const portFile = join(profile, 'DevToolsActivePort');
  let port = null;
  for (let i = 0; i < 400 && !port; i++) {
    await sleep(50);
    if (existsSync(portFile)) port = readFileSync(portFile, 'utf8').split('\n')[0].trim();
  }
  if (!port) { try { child.kill(); } catch { /* ignore */ } throw new Error('Chrome 启动失败：未写入 DevToolsActivePort'); }
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const cdp = await connect(target.webSocketDebuggerUrl);
  if (process.env.RK_TRACE) cdp.on('Runtime.consoleAPICalled', p => {
    const s = (p.args || []).map(a => a.value ?? '').join(' ');
    if (String(s).startsWith('RK ')) console.error('[page] ' + s.slice(3));
  });
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: VIEW_W, height: TILE_H, deviceScaleFactor: dpr, mobile: false });
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
  // 在浏览器自报的 UA 末尾加上工具标识，站点日志里能认出这批访问
  const { userAgent } = await cdp.send('Browser.getVersion');
  await cdp.send('Emulation.setUserAgentOverride', { userAgent: userAgent + ' ' + UA_SUFFIX });
  return {
    cdp,
    close() {
      try { cdp.close(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
      setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ } }, 3000);
    },
  };
}

// 结果一律在页面内 JSON.stringify 后以字符串传回：DevTools 协议对大对象按值序列化极慢甚至卡死
async function evaluate(cdp, fn, arg) {
  const r = await cdp.send('Runtime.evaluate', { expression: 'JSON.stringify((' + fn.toString() + ')(' + JSON.stringify(arg ?? null) + '))', returnByValue: true, awaitPromise: true }, 180000);
  if (r.exceptionDetails) throw new Error('页面脚本出错：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  const v = r.result.value;
  return v === undefined ? undefined : JSON.parse(v);
}

const CHUNK = 4000;
// fn 把大数组存进 window.__rk[name] 并返回 { count, … }；这里把数组按片取回，挂到结果的 items 上
async function evaluateChunked(cdp, fn, arg, name) {
  const head = await evaluate(cdp, fn, arg);
  const items = [];
  for (let from = 0; from < head.count; from += CHUNK) items.push(...await evaluate(cdp, pageSlice, { name, from, to: Math.min(from + CHUNK, head.count) }));
  return { ...head, items };
}

async function openPage(cdp, url, fast) {
  const loaded = cdp.once('Page.loadEventFired', 25000);
  loaded.catch(() => {});       // 导航本身可能先失败：先接住这个等待，免得它稍后超时变成没人处理的拒绝
  const nav = await cdp.send('Page.navigate', { url });
  if (nav.errorText) throw new Error('导航失败：' + nav.errorText);
  try {
    await loaded;
  } catch (e) {
    // 有些现代新闻站第三方广告 / 统计脚本一直不结束导致 load 超时：正文已解析完成即可继续
    const rs = await evaluate(cdp, () => document.readyState).catch(() => 'loading');
    if (rs === 'loading') throw e;
  }
  await evaluate(cdp, async fast => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const style = document.createElement('style');
    style.textContent = '*{animation:none!important;transition:none!important;scroll-behavior:auto!important}';
    document.head.appendChild(style);
    try { await Promise.race([document.fonts.ready, sleep(8000)]); } catch (e) { /* ignore */ }
    if (!fast) {   // 先滚一遍，触发延迟加载的正文
      const step = Math.max(400, innerHeight - 200);
      for (let y = 0; y < document.documentElement.scrollHeight + step; y += step) { scrollTo(0, y); await sleep(100); }
      await sleep(400);
    }
    scrollTo(0, 0);
    await sleep(250);
    // 悬浮 / 固定定位的元素（导航栏、弹窗、客服）会盖住正文：保留占位但不绘制，遮挡判定时也跳过
    for (const el of document.querySelectorAll('body *')) {
      const pos = getComputedStyle(el).position;
      if (pos === 'fixed' || pos === 'sticky') {
        el.setAttribute('data-rk-hide', '');
        el.style.setProperty('visibility', 'hidden', 'important');
      }
    }
  }, fast);
  if (!fast) {
    // 等版面初步稳定：不少页面在加载完成后还会继续变上几秒（目录折叠、延迟图片、脚本改版）。
    // 页高连续两轮不变、且没有还在加载的图片，才往下走；最后停掉残留慢请求避免截图途中插广告
    let last = null;
    for (let i = 0; i < 12; i++) {
      await sleep(450);
      const sig = await evaluate(cdp, () => document.documentElement.scrollHeight + '|' + [...document.images].filter(im => !im.complete).length);
      if (sig === last) break;
      last = sig;
    }
    await evaluate(cdp, () => { try { window.stop(); } catch (e) { /* ignore */ } });
  }
}

// 取词语元的宿主元素此刻在文档里的位置（与滚动位置无关）。扫描后记一次、截图后对一次：
// 中间只要版面挪了，按旧位置裁出来的就全是错位的，整页作废重来
function pageHostSignature(pi) {
  return pi.map(i => {
    const b = window.__rk.parents[i].getBoundingClientRect();
    return [b.left + scrollX, b.top + scrollY, b.width, b.height].map(v => Math.round(v)).join(':');
  }).join('|');
}

/* ---------- 页面内执行 ---------- */
// 扫描全部可见文字节点，返回逐词元的方框（文档坐标，CSS px）与宿主元素的字体度量
function pageScan(opt) {
  const SKIP_SEL = 'script,style,noscript,kbd,samp,svg,math,template,nav,footer,textarea,select,option,button,input,canvas,iframe,object,embed,title,dialog' +
    (opt.allowPre ? '' : ',code,pre');
  const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff01-\uff60]/u;
  const runRe = new RegExp(CJK.source + '+|[\\s\\S]', 'gu');
  const WORD = /[\p{L}\p{N}]+(?:['\u2019][\p{L}\p{N}]+)*/ug;
  let seg = null;
  try { seg = new Intl.Segmenter('zh', { granularity: 'word' }); } catch (e) { /* 无分词器时按单字 */ }

  // 文本 → 词元：中文按分词器切词（非词片段按单字），其余按正则取词，标点各占一词元
  function tokenize(str) {
    const toks = [];
    let buf = '', bufStart = -1;
    const single = i => { const ch = buf[i]; if (!/\s/.test(ch)) toks.push({ t: ch, s: bufStart + i, e: bufStart + i + 1 }); };
    const flush = () => {
      if (!buf) return;
      WORD.lastIndex = 0;
      let m, last = 0;
      while ((m = WORD.exec(buf))) {
        for (let i = last; i < m.index; i++) single(i);
        toks.push({ t: m[0], s: bufStart + m.index, e: bufStart + m.index + m[0].length });
        last = m.index + m[0].length;
      }
      for (let i = last; i < buf.length; i++) single(i);
      buf = ''; bufStart = -1;
    };
    runRe.lastIndex = 0;
    let m;
    while ((m = runRe.exec(str))) {
      if (m[0].length > 1 || CJK.test(m[0])) {
        flush();
        const run = m[0], base = m.index;
        if (seg) {
          for (const s of seg.segment(run)) {
            const t = s.segment;
            if (s.isWordLike) toks.push({ t, s: base + s.index, e: base + s.index + t.length });
            else for (let i = 0; i < t.length; i++) toks.push({ t: t[i], s: base + s.index + i, e: base + s.index + i + 1 });
          }
        } else {
          for (let i = 0; i < run.length; i++) toks.push({ t: run[i], s: base + i, e: base + i + 1 });
        }
      } else {
        if (!buf) bufStart = m.index;
        buf += m[0];
      }
    }
    flush();
    return toks;
  }

  const ctx = document.createElement('canvas').getContext('2d');
  const pinfo = new Map();
  const stats = {};
  const out = { title: document.title, url: location.href, parents: [], stats, cands: 0, count: 0, docH: 0 };
  if (!document.body) return out;       // 空页面 / 出错页
  function infoOf(p) {
    let i = pinfo.get(p);
    if (i) return i;
    const cs = getComputedStyle(p);
    const fs = parseFloat(cs.fontSize);
    i = { key: cs.fontFamily + '|' + cs.fontWeight + '|' + cs.fontStyle, fs, ok: true, color: cs.color, tf: cs.textTransform };
    if (cs.visibility === 'hidden' || cs.display === 'none' || cs.writingMode !== 'horizontal-tb') i.why = 'hidden';
    else if (cs.textShadow && cs.textShadow !== 'none') i.why = 'shadow';
    else if (cs.textDecorationLine && cs.textDecorationLine !== 'none') i.why = 'deco';
    else if (/small-caps/.test(cs.fontVariant)) i.why = 'smallcaps';
    else if (cs.webkitTextStrokeWidth && cs.webkitTextStrokeWidth !== '0px') i.why = 'stroke';
    else if (!(fs >= opt.minFs && fs <= opt.maxFs)) i.why = 'size';
    for (let e = p; !i.why && e; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) < 0.2) i.why = 'ancestor-hidden';
      else if (s.textDecorationLine && s.textDecorationLine !== 'none') i.why = 'ancestor-deco';   // 带下划线 / 删除线的字不取
    }
    if (i.why) { i.ok = false; stats[i.why] = (stats[i.why] || 0) + 1; }
    // 被祖先 overflow 裁切的文字不取：求出所有裁切框的交集
    let box = null;
    for (let e = p.parentElement; e; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (/^(hidden|clip|auto|scroll)$/.test(s.overflowX) || /^(hidden|clip|auto|scroll)$/.test(s.overflowY)) {
        const b = e.getBoundingClientRect();
        box = box
          ? { l: Math.max(box.l, b.left), t: Math.max(box.t, b.top), r: Math.min(box.r, b.right), b: Math.min(box.b, b.bottom) }
          : { l: b.left, t: b.top, r: b.right, b: b.bottom };
        i.clipper = e.tagName + '.' + String(e.className).slice(0, 50);
      }
    }
    i.box = box;
    if (i.ok) {
      // 字体度量：A 是基线相对行内框顶边的距离；cap / xh / hAsc / hDesc 用于统一不同字体的视觉大小
      ctx.font = cs.fontStyle + ' ' + cs.fontWeight + ' ' + fs + 'px ' + cs.fontFamily;
      const mm = ctx.measureText('国国');
      const mH = ctx.measureText('H'), mX = ctx.measureText('x'), mC = ctx.measureText('国');
      i.A = mm.fontBoundingBoxAscent;
      i.cap = mH.actualBoundingBoxAscent;
      i.xh = mX.actualBoundingBoxAscent;
      i.hAsc = mC.actualBoundingBoxAscent;
      i.hDesc = mC.actualBoundingBoxDescent;
    }
    pinfo.set(p, i);
    return i;
  }

  const cands = [], texts = [], parents = [], parentIdx = new Map();
  const range = document.createRange();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      const p = n.parentElement;
      if (!p || p.closest(SKIP_SEL) || !n.data.trim()) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let node;
  while ((node = walker.nextNode())) {
    const p = node.parentElement;
    const info = infoOf(p);
    if (!info.ok) continue;
    const toks = tokenize(node.data);
    if (!toks.length) continue;
    // 宿主元素只登记一次（一个段落里夹着链接时会有多个文本节点共用同一个宿主）
    let pi = parentIdx.get(p);
    if (pi === undefined) {
      pi = parents.length; parentIdx.set(p, pi); parents.push(p);
      out.parents.push({ k: info.key, fs: +info.fs.toFixed(2), A: +info.A.toFixed(2), cap: +info.cap.toFixed(2),
        xh: +info.xh.toFixed(2), hAsc: +info.hAsc.toFixed(2), hDesc: +info.hDesc.toFixed(2), color: info.color });
    }
    const ni = texts.push(node) - 1;
    const emit = (t, s, e, r) => {
      const x = r.left + scrollX, y = r.top + scrollY, w = r.width, h = r.height;
      if (!(w > 0.5 && h > 0.5 && h < 500 && w < 3000)) { stats.rect = (stats.rect || 0) + 1; return; }
      if (info.box && (x < info.box.l - 0.6 || y < info.box.t - 0.6 || x + w > info.box.r + 0.6 || y + h > info.box.b + 0.6)) {
        stats.clipped = (stats.clipped || 0) + 1;
        if (!stats.clipBy) stats.clipBy = info.clipper;
        return;
      }
      if (info.tf === 'uppercase') t = t.toUpperCase(); else if (info.tf === 'lowercase') t = t.toLowerCase();
      else if (info.tf === 'capitalize') t = t.replace(/[\p{L}\p{N}]/u, m => m.toUpperCase());
      cands.push({ t, s, e, x, y, w, h, p: pi, n: ni, el: p });
    };
    for (const tk of toks) {
      range.setStart(node, tk.s); range.setEnd(node, tk.e);
      const rs = range.getClientRects();
      if (!rs.length) continue;
      if (rs.length === 1 || tk.e - tk.s === 1) emit(tk.t, tk.s, tk.e, rs[0]);
      else for (let i = tk.s; i < tk.e; i++) {       // 跨行的词：按单字拆开
        range.setStart(node, i); range.setEnd(node, i + 1);
        const rc = range.getClientRects();
        if (rc.length === 1) emit(node.data[i], i, i + 1, rc[0]);
      }
    }
  }

  out.cands = cands.length;
  out.docH = document.documentElement.scrollHeight;
  out.count = out.parents.length;          // evaluateChunked 按它分片取回 parents
  window.__rk = { texts, parents, cands, parentsOut: out.parents };
  delete out.parents;
  return out;
}

// 分片取回：单条协议消息过大会收不到，大数组先存在页面里，再按片取
function pageSlice(o) { return window.__rk[o.name].slice(o.from, o.to); }

// 遮挡判定：elementsFromPoint 只对视口内的点有效，所以按词元中心所在的截图块逐块滚动后再查。
// 方框中心最上层的可见元素须是宿主元素本身或其亲属，否则说明被别的东西盖住了
function pageOcclude(opt) {
  const { cands } = window.__rk;
  const keep = [], stats = {};
  const groups = new Map();
  const max = Math.min(cands.length, opt.maxScan);
  for (let i = 0; i < max; i++) {
    const c = cands[i];
    if (c.y > opt.maxY) break;
    const k = Math.floor((c.y + c.h / 2) / opt.tileH);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
  }
  const t0 = performance.now();
  let tests = 0;
  const tiles = [];
  const say = opt.trace ? m => console.log('RK ' + m) : () => {};
  for (const [k, idxs] of groups) {
    const ts = performance.now();
    say('tile ' + k + ' scroll→ ' + idxs.length + ' cands, docH ' + document.documentElement.scrollHeight);
    scrollTo(0, k * opt.tileH);
    const tScroll = performance.now();
    const sy = scrollY;
    say('tile ' + k + ' scrolled ' + Math.round(tScroll - ts) + 'ms sy=' + sy);
    for (const i of idxs) {
      const c = cands[i];
      tests++;
      const top = document.elementsFromPoint(c.x + c.w / 2 - scrollX, c.y + c.h / 2 - sy).find(el => !el.closest('[data-rk-hide]'));
      if (top === c.el || c.el.contains(top) || (top && top.contains(c.el))) keep.push({ t: c.t, s: c.s, e: c.e, x: c.x, y: c.y, w: c.w, h: c.h, p: c.p, n: c.n, oi: i });
      else {
        stats.covered = (stats.covered || 0) + 1;
        if (!stats.coveredBy) stats.coveredBy = top ? top.tagName + '.' + String(top.className).slice(0, 60) : 'null';
      }
    }
    tiles.push([k, Math.round(tScroll - ts), Math.round(performance.now() - tScroll)]);
    say('tile ' + k + ' done ' + tiles[tiles.length - 1].join('/'));
  }
  scrollTo(0, 0);
  stats.tests = tests;
  stats.ms = Math.round(performance.now() - t0);
  stats.tiles = tiles;
  window.__rk.tokens = keep;
  return { count: keep.length, stats };
}

// 给留用词元的宿主元素编号，返回文档顺序的编号表（配合 CSS.getPlatformFontsForNode）；
// 页面下方没取词的部分不用查字体，省下大量查询
function pageMark() {
  for (const el of document.querySelectorAll('[data-rk-i]')) el.removeAttribute('data-rk-i');
  const used = new Set(window.__rk.tokens.map(t => t.p));
  used.forEach(i => window.__rk.parents[i].setAttribute('data-rk-i', String(i)));
  return Array.from(document.querySelectorAll('[data-rk-i]'), el => +el.getAttribute('data-rk-i'));
}

// 选中的词元 → 逐字方框
// 选中的词元 → 逐字方框（存在页面里，分片取回）
function pageChars(idxList) {
  const { texts, tokens } = window.__rk;
  const range = document.createRange();
  window.__rk.chars = idxList.map(i => {
    const tk = tokens[i], node = texts[tk.n], chars = [];
    for (let c = tk.s; c < tk.e; c++) {
      range.setStart(node, c); range.setEnd(node, c + 1);
      const r = range.getClientRects()[0];
      chars.push(r ? [+(r.left + scrollX).toFixed(1), +(r.top + scrollY).toFixed(1), +r.width.toFixed(1), +r.height.toFixed(1)] : null);
    }
    return chars;
  });
  return { count: window.__rk.chars.length };
}

function pageLinks(pattern) {
  const re = new RegExp(pattern);
  const seen = new Set(), out = [];
  for (const a of document.querySelectorAll('a[href]')) {
    let href;
    try { href = new URL(a.getAttribute('href'), location.href).href; } catch (e) { continue; }
    if (/^https?:/.test(href) && re.test(href) && !seen.has(href)) { seen.add(href); out.push(href); }
  }
  return out;
}

/* ---------- 样式判定 ---------- */
const CJK_FONT = /SimSun|YaHei|SimHei|KaiTi|FangSong|DengXian|JhengHei|MingLi|Noto (Sans|Serif) (SC|TC|CJK)|Source Han|FZ|方正|ST[A-Z]|Song|Hei|Kai|PingFang|Hiragino|Yu Gothic|MS Gothic|Malgun|Dotum|Gulim/i;

// DevTools 报告的是节点（含后代）用到的全部字体：先按节点自身的粗细 / 斜体筛一遍，
// 再对照节点里的汉字 / 西文字数，推断汉字和西文各自用的是哪一款
function splitFonts(fonts, han, lat, bold, italic) {
  let list = fonts || [];
  const isBold = f => /bold|black|heavy|semibold|demibold|extrabold/i.test(f.postScriptName + ' ' + f.familyName);
  const isItalic = f => /italic|oblique|slant/i.test(f.postScriptName + ' ' + f.familyName);
  const same = (arr, fn, want) => { const r = arr.filter(f => fn(f) === want); return r.length ? r : arr; };
  list = same(list, isBold, bold);
  list = same(list, isItalic, italic);
  if (!list.length) return { hanFont: null, latFont: null };
  const pick = (cands, n) => (cands.length ? cands : list).slice().sort((a, b) => Math.abs(a.glyphCount - n) - Math.abs(b.glyphCount - n))[0].familyName;
  if (list.length === 1) return { hanFont: list[0].familyName, latFont: list[0].familyName };
  const cjk = list.filter(f => CJK_FONT.test(f.familyName)), latin = list.filter(f => !CJK_FONT.test(f.familyName));
  return { hanFont: pick(cjk, han), latFont: pick(latin, lat) };
}

function colorClass(color) {
  const m = /rgba?\(([^)]+)\)/.exec(color || '');
  if (!m) return 0;
  const [r, g, b] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
  return (Math.max(r, g, b) - Math.min(r, g, b) > 70 && Math.max(r, g, b) > 90) ? 1 : 0;
}

// 样式 = 实际字体 + 粗 / 斜 / 彩色字。同一样式的同一个词只需截一次；alias 把站点的内部字体名换成可读的名字。
// 有的站点字体名里带着控制字符或连续空格（BBC 的 Reith 报成「.\x7f」），比对前先规整
function styleOf(parent, fonts, text, alias) {
  const [ff, fw, fsi] = parent.k.split('|');
  const han = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const bold = +fw >= 600, italic = fsi !== 'normal';
  const { hanFont, latFont } = splitFonts(fonts, han, text.length - han, bold, italic);
  const font = han ? hanFont : latFont;
  if (!font) return null;
  const clean = s => s.replace(/[\x00-\x1f\x7f]/g, '').replace(/\s+/g, ' ').trim();
  const named = Object.keys(alias).find(k => clean(k) === clean(font));
  const name = named ? alias[named] : clean(font);
  const flags = (bold ? 1 : 0) + (italic ? 2 : 0) + (colorClass(parent.color) ? 4 : 0);
  return { key: name + '|' + flags, font: name, bold, italic, color: colorClass(parent.color), css: parent.k };
}

async function fetchFonts(cdp, scanTrace) {
  // 页面自己的脚本可能在标记与查询之间改动 DOM：数量对不上就退回逐个读取属性，保证序号不串位
  let { order, nodeIds } = await markAndQuery(cdp);
  if (nodeIds.length !== order.length) {
    order = [];
    for (const nodeId of nodeIds) {
      const { attributes } = await cdp.send('DOM.getAttributes', { nodeId });
      const at = attributes.indexOf('data-rk-i');
      order.push(at >= 0 ? +attributes[at + 1] : -1);
    }
  }
  const res = new Array(Math.max(0, ...order) + 1);
  for (let i = 0; i < nodeIds.length; i++) {
    if (order[i] < 0) continue;
    try { res[order[i]] = (await cdp.send('CSS.getPlatformFontsForNode', { nodeId: nodeIds[i] }, 15000)).fonts; }
    catch (e) { res[order[i]] = null; if (!res.err) res.err = []; if (res.err.length < 3) res.err.push(String(e.message)); }
    if (process.env.RK_TRACE && i % 2000 === 0) console.error(`[fonts] ${i}/${nodeIds.length}`);
  }
  if (res.err) console.error('[fonts] 查询失败示例：' + res.err.join(' | '));
  if (scanTrace) scanTrace();
  return res;
}

async function markAndQuery(cdp) {
  const order = await evaluate(cdp, pageMark);
  if (!order.length) return { order, nodeIds: [] };
  const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
  const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '[data-rk-i]' });
  return { order, nodeIds };
}

// 扫描一页：先取全部候选词元，再做遮挡判定；maxY 以下的内容才要（Infinity 表示不限）
async function scanPage(cdp, allowPre, maxY) {
  const trace = process.env.RK_TRACE ? (m, t) => console.error(`[trace] ${m} ${Date.now() - t}ms`) : () => {};
  let t = Date.now();
  const scanned = await evaluateChunked(cdp, pageScan, { minFs: 9, maxFs: 140, allowPre }, 'parentsOut');
  const scan = { ...scanned, parents: scanned.items };
  delete scan.items;
  trace('扫描 ' + scan.cands + ' 候选 / ' + scan.parents.length + ' 宿主', t); t = Date.now();
  const occ = await evaluateChunked(cdp, pageOcclude, { tileH: TILE_H, maxScan: MAX_SCAN, maxY: Number.isFinite(maxY) ? maxY : 1e9, trace: !!process.env.RK_TRACE }, 'tokens');
  if (process.env.RK_TRACE) console.error('[trace] 各块 [序号, 滚动ms, 判定ms] ' + JSON.stringify(occ.stats.tiles));
  scan.tokens = occ.items;
  Object.assign(scan.stats, occ.stats);
  trace('遮挡判定 ' + occ.stats.tests + ' 次', t); t = Date.now();
  scan.traceFonts = () => trace('字体查询 ' + scan.parents.length + ' 宿主', t);
  return scan;
}

// 给每个词元标上所属样式（记下它在扫描结果里的原始序号 oi）；返回去掉没能判定样式者后的数组
function annotate(scan, fonts, alias = {}) {
  const styleCache = new Map();
  const toks = [];
  scan.stats.parents = fonts.length;
  scan.stats.noFont = fonts.filter(f => !f || !f.length).length;
  scan.stats.tok = scan.tokens.length;
  scan.stats.cands2 = scan.cands;
  scan.tokens.forEach((tk, oi) => {
    const cacheKey = tk.p + '|' + (HAN.test(tk.t) ? 'h' : 'l');
    let st = styleCache.get(cacheKey);
    if (st === undefined) { st = styleOf(scan.parents[tk.p], fonts[tk.p], tk.t, alias); styleCache.set(cacheKey, st); }
    if (st) { tk.style = st; tk.oi = oi; toks.push(tk); }
  });
  scan.stats.noStyle = scan.tokens.length - toks.length;
  return toks;
}

/* ---------- survey ---------- */
async function runSurvey(browsers, opt) {
  const pages = await expandSources(browsers, opt);
  const out = [];
  const queue = pages.map((pg, i) => ({ ...pg, i }));
  let done = 0;
  await Promise.all(browsers.map(async browser => {
    for (let job; (job = queue.shift());) {
      const t0 = Date.now();
      const rec = { source: job.src.id, lang: job.src.lang, url: job.url };
      try {
        await openPage(browser.cdp, job.url, true);
        const scan = await scanPage(browser.cdp, job.src.allow === 'pre', Infinity);
        if (scan.tokens.length > 60000) scan.tokens.length = 60000;
        const toks = annotate(scan, await fetchFonts(browser.cdp, scan.traceFonts), job.src.fontAlias);
        const styles = {};
        const lines = [];
        let last = null, line = '';
        for (const tk of toks) {
          const s = styles[tk.style.key] || (styles[tk.style.key] = { ...tk.style, han: 0, lat: 0, sample: [] });
          if (HAN.test(tk.t)) s.han += tk.t.length; else s.lat += tk.t.length;
          if (s.sample.length < 8) s.sample.push(tk.t);
          if (last && last.p === tk.p) line += tk.s === last.e ? '' : ' '; else { if (line) lines.push(line); line = ''; }
          line += tk.t; last = tk;
        }
        if (line) lines.push(line);
        Object.assign(rec, { finalUrl: scan.url, title: scan.title, tokens: toks.length, styles, lines, stats: scan.stats });
        console.log(`[survey ${job.i + 1}/${pages.length}] ${job.src.id} ${String(toks.length).padStart(6)} 词元 ${Object.keys(styles).length} 样式 ${Date.now() - t0}ms ` +
          (opt.debug ? JSON.stringify(scan.stats) : ''));
      } catch (e) {
        rec.error = String(e.message || e);
        console.log(`[survey ${job.i + 1}/${pages.length}] ${job.src.id} 失败：${rec.error}`);
      }
      out[job.i] = rec; done++;
      await sleep(DELAY_MS);
    }
  }));
  return out;
}

/* ---------- 来源展开：直接 URL + 栏目页自动发现 ---------- */
async function expandSources(browsers, opt) {
  const sources = SOURCES.filter(s => !opt.only || opt.only.has(s.id));
  const lists = [];
  sources.forEach((src, si) => (src.lists || []).forEach(l => lists.push({ src, si, l })));
  const found = new Map();
  const queue = lists.slice();
  await Promise.all(browsers.map(async browser => {
    for (let job; (job = queue.shift());) {
      try {
        await openPage(browser.cdp, job.l.url, true);
        const links = await evaluate(browser.cdp, pageLinks, job.l.pattern.source);
        found.set(job.l, links.slice(0, job.l.max));
        console.log(`[list] ${job.src.id} ${job.l.url} → ${Math.min(links.length, job.l.max)} 链接`);
      } catch (e) {
        found.set(job.l, []);
        console.log(`[list] ${job.src.id} ${job.l.url} 失败：${e.message}`);
      }
      await sleep(DELAY_MS);
    }
  }));
  const pages = [];
  sources.forEach(src => {
    for (const url of src.urls || []) pages.push({ src, url });
    for (const l of src.lists || []) for (const url of found.get(l) || []) pages.push({ src, url });
  });
  // 来源清单留一份在工作目录里，打包时写进数据文件备查（局部 --only 采集时与已有清单合并，避免冲掉其他来源）
  const srcPath = join(opt.work, 'sources.json');
  const prevSrc = existsSync(srcPath) ? JSON.parse(readFileSync(srcPath, 'utf8')) : {};
  const mergedSrc = { ...prevSrc, ...Object.fromEntries(SOURCES.map(s => [s.id, { title: s.title, lang: s.lang }])) };
  writeFileSync(srcPath, JSON.stringify(mergedSrc));
  return pages.slice(opt.start, opt.limit === Infinity ? undefined : opt.limit);
}

/* ---------- vocab ---------- */
function buildVocab(survey) {
  const han = new Map(), zhWords = new Map(), enWords = new Map(), numbers = new Map(), phrases = new Map(), zhPhrases = new Map();
  const phraseWhere = new Map();                               // 词组 → 出现过它的站点集合
  const note = (where, p, src) => { if (!where.has(p)) where.set(p, new Set()); where.get(p).add(src); };
  const bump = (m, k, n = 1) => m.set(k, (m.get(k) || 0) + n);
  const seg = new Intl.Segmenter('zh', { granularity: 'word' });
  const WORD = /[\p{L}\p{N}]+(?:['\u2019][\p{L}\p{N}]+)*/ug;
  const sorted = m => [...m].sort((a, b) => b[1] - a[1]).map(e => e[0]);
  for (const page of survey) {
    if (!page.lines) continue;
    const zh = page.lang === 'zh';
    for (const line of page.lines) {
      for (const ch of line) if (HAN.test(ch)) bump(han, ch);
      const words = [];
      for (const m of line.matchAll(WORD)) {
        const w = m[0];
        if (HAN.test(w)) {
          for (const s of seg.segment(w)) if (s.isWordLike) {
            const t = s.segment;
            if (HAN.test(t) && t.length > 1) bump(zhWords, t);
            words.push(t);
          } else for (const ch of s.segment) words.push(ch);
        } else {
          if (zh) continue;
          const k = w.toLowerCase();
          if (k.length > 1 || k === 'i' || k === 'a' || k === '0') bump(enWords, k);
          if (/^[0-9]{2,6}$/.test(k)) bump(numbers, k);
          words.push(k);
        }
      }
      for (let i = 0; i < words.length; i++) {
        if (zh) {
          if (i + 1 < words.length && HAN.test(words[i]) && HAN.test(words[i + 1])) {
            bump(zhPhrases, words[i] + ' ' + words[i + 1]);
            note(phraseWhere, words[i] + ' ' + words[i + 1], page.source);
          }
        } else {
          const w = words[i];
          if (!/^[a-z]+$/.test(w)) continue;
          if (i + 1 < words.length && /^[a-z]+$/.test(words[i + 1])) { bump(phrases, w + ' ' + words[i + 1]); note(phraseWhere, w + ' ' + words[i + 1], page.source); }
          if (i + 2 < words.length && /^[a-z]+$/.test(words[i + 1]) && /^[a-z]+$/.test(words[i + 2])) {
            bump(phrases, w + ' ' + words[i + 1] + ' ' + words[i + 2]); note(phraseWhere, w + ' ' + words[i + 1] + ' ' + words[i + 2], page.source);
          }
        }
      }
    }
  }
  // 必收词汇若在语料里出现过，直接排到最前
  const promote = (m, must) => { for (const w of must) if (m.has(w)) m.set(w, 1e9 + m.get(w)); };
  promote(enWords, MUST.en); promote(han, MUST.han); promote(zhWords, MUST.zhWords);
  // 词组只留通用的：只在单一站点出现的多半是页面模板文字（「存档 于」「the original」之类）
  const common = (m, where) => sorted(m).filter(p => m.get(p) >= 4 && where.get(p).size >= 2).slice(0, 500);
  // 每个词带上「允许出现在几套字体里」，供采集与纸质素材脚本共用
  const withCaps = (m, caps) => sorted(m).map((w, i) => [w, capOf(caps, i)]).filter(e => e[1] > 0);
  return {
    han: withCaps(han, CAPS.hc), zhWords: withCaps(zhWords, CAPS.hw), enWords: withCaps(enWords, CAPS.ew),
    numbers: sorted(numbers).slice(0, 400), phrases: common(phrases, phraseWhere), zhPhrases: common(zhPhrases, phraseWhere),
    order: ORDER,                 // 打包脚本最后按名额裁剪时要沿用同一张字体优先表
  };
}
function capOf(caps, rank) {
  for (const [limit, n] of caps) if (rank < limit) return n;
  return 0;
}

/* ---------- capture ---------- */
// 每类词按常用度名次限制「最多出现在几套字体里」。汉字以单字为基本单位，英文主要靠单字母裁片拼词，
// 所以整词裁片只收常用的——素材库体积主要取决于这些数字
const CAPS = {
  hc: [[500, 6], [1400, 3], [2200, 2], [4500, 1]],            // 单字：[名次上限, 最多几种字体]
  hw: [[200, 2], [600, 1]],
  ew: [[500, 4], [1300, 2], [2400, 1]],
};
// 字体优先表：常用字 / 常用词的名额分给字形各异的常规体，与采集顺序无关；
// 粗体、彩色、斜体等变体和表外字体只作附加点缀。印刷字体与 ransom_print.py 的 PRINT_ORDER 对应
const ORDER = {
  han: ['方正报宋|0', 'Noto Sans SC|0', '方正楷体|0', 'SimSun|0', '方正黑体|0', 'Microsoft YaHei|0',
    'Noto Serif SC|0', 'KaiTi|0', 'SimHei|0', 'FangSong|0', 'DengXian|0', 'STKaiti|0'],
  lat: [
    'Century Expanded|0', 'Georgia|0', 'Alegreya|0', 'Academica Book|0', 'Tiempos Text|0',
    'Merriweather|0', 'Adobe Caslon Pro|0', 'Libre Baskerville|0', 'Harriet Text|0',
    'Guardian Egyptian|0', 'Verdana|0', 'Brut Grotesque|0', 'Inter|0', 'Roboto|0',
    'NPR Serif|0', 'BBC Reith|0', 'Arial|0', 'Times New Roman|0', 'Rival Sans|0',
    'Nunito ExtraLight|0', 'Noto Sans SC|0', 'NSimSun|0', 'IBM Plex Mono|0',
    'Aeon Serif|0', 'Open Sans|0', 'Source Sans Pro|0', 'Feature Headline|0',
    'Pangram|0', 'Montserrat|0', 'JetBrains Mono|0', 'Roboto Condensed|0',
  ],
};
const LETTER_QUOTA = 2, PUNCT_QUOTA = 2, DIGIT_QUOTA = 3, EXTRA_MAX = 2;
const PHRASE_KEEP = { f: 250, fw: 200 };       // 词组只留最常见的若干个；英文词组允许收多套字体样式

class Need {
  constructor(vocab) {
    this.cap = {
      hc: new Map(vocab.han),
      hw: new Map(vocab.zhWords),
      ew: new Map(vocab.enWords),
    };
    this.numbers = new Set(vocab.numbers.slice(0, 200));
    this.phrases = new Set(vocab.phrases.slice(0, PHRASE_KEEP.f));
    this.zhPhrases = new Set(vocab.zhPhrases.slice(0, PHRASE_KEEP.fw));
    this.have = new Set();        // "类别|文字|样式"
    this.styles = new Map();      // "类别|文字" → 已收常规体数
    this.extras = new Map();      // "类别|文字" → 已收附加变体数
    this.cnt = new Map();         // "类别|文字|样式" → 字母 / 标点 / 数字已收份数
    this.journal = null;          // 撤销日志（采一页期间打开）
  }
  regular(kind, style) {          // 是不是优先表里的常规体；是则返回名次
    return ORDER[kind === 'ew' ? 'lat' : 'han'].indexOf(style);
  }
  // 把纸质素材已经收到的「词 × 样式」记进来：网页采集接着补，常用字的几种字体就在报纸印刷体与网页字体之间分摊
  seed(records) {
    for (const r of records) {
      if (r.k !== 'hc' && r.k !== 'hw' && r.k !== 'ew') continue;
      const k = r.k + '|' + r.t;
      const style = r.font + '|' + (r.bold ? 1 : 0) + (r.italic ? 2 : 0) + (r.colored ? 4 : 0);
      const m = this.regular(r.k, style) >= 0 ? this.styles : this.extras;
      m.set(k, (m.get(k) || 0) + 1);
      this.have.add(k + '|' + style);
    }
  }
  // 某类别的某个词在某种样式下是否还缺；要就登记
  take(kind, text, style) {
    const k = kind + '|' + text;
    if (this.have.has(k + '|' + style)) return false;
    const limit = this.cap[kind].get(text) || 0;
    if (limit === 0) return false;
    const rank = this.regular(kind, style);
    if (rank >= 0) {
      if (kind === 'ew') {
        // 英文整词：任一常规体都收，多留两份余量给打包阶段按词哈希均衡挑字体
        if ((this.styles.get(k) || 0) >= limit + 2) return false;
      } else {
        // 汉字：排进前 limit 名才要；但只要这个字一种都还没有，先到先得保底
        if (rank >= limit && (this.styles.get(k) || 0) > 0) return false;
      }
      this.styles.set(k, (this.styles.get(k) || 0) + 1);
    } else {
      // 附加变体：只给较常用的词作点缀
      const extraLimit = kind === 'ew' ? (limit >= 3 ? EXTRA_MAX : limit >= 2 ? 1 : 0) : (limit >= 3 ? EXTRA_MAX : 0);
      if (extraLimit === 0 || (this.extras.get(k) || 0) >= extraLimit) return false;
      this.extras.set(k, (this.extras.get(k) || 0) + 1);
    }
    this.have.add(k + '|' + style);
    this.note(() => {
      this.have.delete(k + '|' + style);
      const m = rank >= 0 ? this.styles : this.extras;
      m.set(k, m.get(k) - 1);
    });
    return true;
  }
  // 撤销日志：一页截图失败时，把这一页挑走的「词 × 样式」放回配额
  begin() { this.journal = []; }
  commit() { this.journal = null; }
  rollback() { for (const undo of (this.journal || []).reverse()) undo(); this.journal = null; }
  note(undo) { if (this.journal) this.journal.push(undo); }
  fixed(key, quota, style, kind) {   // 字母 / 标点 / 数字：每种常规体各收 quota 份（key 里含着样式）
    if (this.regular(kind, style) < 0) return false;
    if ((this.cnt.get(key) || 0) >= quota) return false;
    this.cnt.set(key, (this.cnt.get(key) || 0) + 1);
    this.note(() => this.cnt.set(key, this.cnt.get(key) - 1));
    return true;
  }
  oneOf(key, style, kind) {          // 多位数字与中文词组：只在排最前的常规体里各收一份
    if (this.regular(kind, style) !== 0 || this.have.has(key)) return false;
    this.have.add(key);
    this.note(() => this.have.delete(key));
    return true;
  }
  phraseOf(phrase, style, kind, maxStyles) {  // 英文词组：允许在多套不同常规体里各收一份
    if (this.regular(kind, style) < 0) return false;
    const full = 'f|' + phrase + '|' + style;
    const base = 'f|' + phrase;
    if (this.have.has(full) || (this.cnt.get(base) || 0) >= maxStyles) return false;
    this.have.add(full);
    this.cnt.set(base, (this.cnt.get(base) || 0) + 1);
    this.note(() => { this.have.delete(full); this.cnt.set(base, this.cnt.get(base) - 1); });
    return true;
  }
}

function classify(t) {
  if (HAN.test(t)) return t.length > 1 ? 'hw' : 'hc';
  if (/^[A-Za-z]+(?:['\u2019][A-Za-z]+)*$/.test(t)) return 'ew';
  if (/^[0-9]$/.test(t)) return 'd';
  if (/^[0-9]{2,6}$/.test(t)) return 'n';
  return 'p';
}

// 按配额从一页的词元里挑出要截的；同步执行，多线程之间不会重复收同一个「词 × 样式」
function selectTokens(toks, need) {
  const sorted = toks.slice().sort((a, b) => a.y - b.y || a.x - b.x);
  const picked = [];
  // whole：整个词截一份；want：还要从这个词里单独裁出来的字 / 字母（chars 是它们的逐字方框）；o：页面上的原样文字
  const push = (tk, k, text, whole, want) => picked.push({ t: text, o: tk.t, k, whole, want: want || null, x: tk.x, y: tk.y, w: tk.w, h: tk.h, p: tk.p, s: tk.style.key, oi: tk.oi });
  for (let i = 0; i < sorted.length && picked.length < MAX_TOKENS; i++) {
    const tk = sorted[i];
    if (tk.y > MAX_Y) break;
    const kind = classify(tk.t), st = tk.style.key, hanKind = HAN.test(tk.t);
    if (kind === 'hc' || kind === 'hw' || kind === 'ew') {
      const text = kind === 'ew' ? tk.t.toLowerCase() : tk.t;
      const whole = kind !== 'hc' && need.take(kind, text, st);
      const chars = [];
      if (kind !== 'hc') for (const ch of tk.t) {
        if (kind === 'ew') { if (/[A-Za-z]/.test(ch) && need.fixed('l|' + ch + '|' + st, LETTER_QUOTA, st, 'ew')) chars.push(ch); }
        else if (need.take('hc', ch, st)) chars.push(ch);
      }
      if (whole || chars.length) push(tk, kind, text, whole, chars.length ? chars : null);
    } else if (kind === 'd') { if (need.fixed('d|' + tk.t + '|' + st, DIGIT_QUOTA, st, hanKind ? 'hc' : 'ew')) push(tk, 'd', tk.t, true); }
    else if (kind === 'n') { if (need.numbers.has(tk.t) && need.oneOf('n|' + tk.t + '|' + st, st, 'ew')) push(tk, 'n', tk.t, true); }
    else if (kind === 'p') { if (PUNCT_OK.test(tk.t) && need.fixed('p|' + tk.t + '|' + st, PUNCT_QUOTA, st, hanKind ? 'hc' : 'ew')) push(tk, 'p', tk.t, true); }
    else continue;

    // 词组：相邻两 / 三个词在同一行、同一样式，中间只隔一个空格（中文词则须紧贴）
    if (kind !== 'ew' && kind !== 'hw') continue;
    const a = tk, b = sorted[i + 1], c = sorted[i + 2];
    const adj = (u, v) => v && v.p === u.p && v.style.key === st && classify(v.t) === kind && Math.abs(v.y - u.y) < 0.6 &&
      (kind === 'ew' ? v.s === u.e + 1 : v.s === u.e && Math.abs(v.x - (u.x + u.w)) < 0.8);
    if (!adj(a, b)) continue;
    const lower = t => (kind === 'ew' ? t.toLowerCase() : t);
    const two = lower(a.t) + ' ' + lower(b.t);
    const table = kind === 'ew' ? need.phrases : need.zhPhrases;
    const span = (u, v) => ({ ...u, w: v.x + v.w - u.x });
    if (table.has(two) && (kind === 'ew' ? need.phraseOf(two, st, kind, 3) : need.oneOf('f|' + two + '|' + st, st, kind))) push(span(a, b), 'f', two, true);
    if (kind === 'ew' && adj(b, c) && table.has(two + ' ' + lower(c.t)) && need.phraseOf(two + ' ' + lower(c.t), st, kind, 3)) {
      push(span(a, c), 'f', two + ' ' + lower(c.t), true);
    }
  }
  return picked;
}

// 词元所在的截图块：块 k 覆盖 [k·TILE_H, (k+1)·TILE_H)，从 y 向下取整块必然把它完整装下
const tileIndex = y => Math.floor(y / TILE_H);

// 整页视口截图。存成高质量 JPEG：编码比 PNG 快好几倍，而裁片最终的墨量只量化成十几级，这点压缩误差看不出来
async function screenshot(cdp) {
  for (let attempt = 0; ; attempt++) {
    try { return (await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 93 }, 150000)).data; }
    catch (e) { if (attempt) throw e; await sleep(2000); }
  }
}

// 已完成页面的记录（cap/<来源>/<序号>/done.json），用于断点续跑
function doneRecords(work) {
  const root = join(work, 'cap'), out = [];
  if (!existsSync(root)) return out;
  for (const src of readdirSync(root)) {
    const dir = join(root, src);
    if (!statSync(dir).isDirectory()) continue;
    for (const n of readdirSync(dir)) {
      const f = join(dir, n, 'done.json');
      if (existsSync(f)) out.push(JSON.parse(readFileSync(f, 'utf8')));
    }
  }
  return out.sort((a, b) => a.i - b.i);
}

// 采一页：等版面稳定 → 扫描 → 挑词 → 只截取有选中词的横条 → 取逐字方框 → 核对版面没变。
// 截图期间版面若有变化（滚动又触发了延迟加载），挑过的词先从配额里撤销，然后整页重来一次
async function capturePage(browser, job, opt, need, dir, rec) {
  for (let attempt = 0; ; attempt++) {
    need.begin();
    try {
      await openPage(browser.cdp, job.url, false);
      const scan = await scanPage(browser.cdp, job.src.allow === 'pre', MAX_Y);
      const all = annotate(scan, await fetchFonts(browser.cdp, scan.traceFonts), job.src.fontAlias);
      const picked = selectTokens(all, need);
      if (picked.length) {
        // 在留用的宿主元素里均匀抽 24 个，记下它们此刻的位置
        const hosts = [...new Set(all.filter((t, i) => i % Math.max(1, Math.floor(all.length / 24)) === 0).map(t => t.p))];
        const sig0 = await evaluate(browser.cdp, pageHostSignature, hosts);
        const tiles = new Map();
        for (const t of picked) tiles.set(tileIndex(t.y), -1);
        mkdirSync(dir, { recursive: true });
        for (const ti of tiles.keys()) {
          await evaluate(browser.cdp, async y => { scrollTo(0, y); await new Promise(r => setTimeout(r, 150)); }, ti * TILE_H);
          const y = await evaluate(browser.cdp, () => scrollY);
          writeFileSync(join(dir, `tile-${ti}.jpg`), Buffer.from(await screenshot(browser.cdp), 'base64'));
          tiles.set(ti, { file: `tile-${ti}.jpg`, y });
        }
        for (const t of picked) t.tile = tiles.get(tileIndex(t.y));
        // 需要拆字的词：取逐字方框（页面仍在原处，按原始序号查）
        const withChars = picked.filter(t => t.want);
        const chars = withChars.length ? (await evaluateChunked(browser.cdp, pageChars, withChars.map(t => t.oi), 'chars')).items : [];
        withChars.forEach((t, k) => { t.chars = chars[k]; });
        const sig1 = await evaluate(browser.cdp, pageHostSignature, hosts);
        if (sig1 !== sig0) throw new Error('截图期间版面有变化');
        const parents = scan.parents.map(p => ({ fs: p.fs, A: p.A, cap: p.cap, xh: p.xh, hAsc: p.hAsc, hDesc: p.hDesc }));
        writeFileSync(join(dir, 'cap.json'), JSON.stringify({ ...rec, finalUrl: scan.url, title: scan.title, dpr: opt.dpr, tiles: [...tiles.values()], parents, tokens: picked }));
      }
      need.commit();
      return { finalUrl: scan.url, title: scan.title, picked: picked.length, total: all.length, attempts: attempt + 1 };
    } catch (e) {
      need.rollback();
      if (attempt || !/版面有变化/.test(String(e.message))) throw e;
      await sleep(1500);
    }
  }
}

async function runCapture(browsers, opt, work) {
  const vocab = JSON.parse(readFileSync(join(work, 'vocab.json'), 'utf8'));
  const need = new Need(vocab);
  for (const name of ['print.jsonl', 'print-en.jsonl']) {  // 纸质素材先跑过了：把已收到的记进来，网页字体只补缺的样式
    const printed = join(work, 'clips', name);
    if (existsSync(printed)) need.seed(readFileSync(printed, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)));
  }
  const done = new Map(doneRecords(work).map(r => [r.url, r]));
  const allPages = await expandSources(browsers, opt);
  // 默认只采没完成的页面；--refill 则全部重访（配合下面的配额回填，只补此前缺下的字母、标点等）
  const pages = opt.refill ? allPages : allPages.filter(pg => !done.has(pg.url));
  if (done.size) {     // 已采过的页面收过的「词 × 样式」记回配额里，免得重复收
    let n = 0;
    const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
    for (const rec of done.values()) {
      const f = join(work, 'cap', rec.source, String(rec.i), 'cap.json');
      if (!existsSync(f)) continue;
      for (const t of JSON.parse(readFileSync(f, 'utf8')).tokens) {
        n++;
        const whole = t.k + '|' + t.t + '|' + t.s;
        if (t.k === 'l' || t.k === 'p' || t.k === 'd') { bump(need.cnt, whole); continue; }
        if (t.k === 'n') { need.have.add(whole); continue; }
        if (t.k === 'f') { need.have.add(whole); bump(need.cnt, 'f|' + t.t); continue; }
        if (t.whole) { need.have.add(whole); bump(need.regular(t.k, t.s) >= 0 ? need.styles : need.extras, t.k + '|' + t.t); }
        for (const ch of t.want || []) {          // 从整词里另裁出来的单字 / 字母
          const kind = t.k === 'ew' ? 'l' : 'hc';
          const k2 = kind + '|' + ch + '|' + t.s;
          if (kind === 'l') bump(need.cnt, k2);
          else { need.have.add(k2); bump(need.regular('hc', t.s) >= 0 ? need.styles : need.extras, 'hc|' + ch); }
        }
      }
    }
    console.log(`[capture] 已采 ${done.size} 页（记回 ${n} 个词元）${opt.refill ? '，补采模式：全部重访' : `，续采 ${pages.length} 页`}`);
  }
  let seq = Math.max(-1, ...[...done.values()].map(r => r.i)) + 1;     // 新页面的序号接着已有的往后编
  const queue = pages.map(pg => ({ ...pg, i: seq++ }));
  const total = done.size + pages.length;
  await Promise.all(browsers.map(async browser => {
    for (let job; (job = queue.shift());) {
      const t0 = Date.now();
      const rec = { i: job.i, source: job.src.id, url: job.url };
      const dir = join(work, 'cap', job.src.id, String(job.i));
      try {
        Object.assign(rec, await capturePage(browser, job, opt, need, dir, rec));
        console.log(`[capture ${done.size + pages.length - queue.length}/${total}] ${job.src.id} 选出 ${rec.picked} / ${rec.total} ${Date.now() - t0}ms  ${job.url}`);
      } catch (e) {
        rec.error = String(e.message || e);
        console.log(`[capture ${done.size + pages.length - queue.length}/${total}] ${job.src.id} 失败：${rec.error}`);
        // 版面始终稳不下来的页面记为已处理，续跑时不再反复折腾；别的失败（网络、超时）留待下次重试
        if (/版面有变化/.test(rec.error)) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'done.json'), JSON.stringify(rec)); }
      }
      if (!rec.error) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'done.json'), JSON.stringify(rec)); }
      await sleep(DELAY_MS);
    }
  }));
  return doneRecords(work);
}

/* ---------- 主流程 ---------- */
const opt = parseArgs(process.argv.slice(2));
mkdirSync(opt.work, { recursive: true });
if (opt.mode === 'vocab') {
  const vocab = buildVocab(JSON.parse(readFileSync(join(opt.work, 'survey.json'), 'utf8')));
  writeFileSync(join(opt.work, 'vocab.json'), JSON.stringify(vocab));
  console.log(`已写出 vocab.json：单字 ${vocab.han.length}，中文词 ${vocab.zhWords.length}，英文词 ${vocab.enWords.length}，词组 ${vocab.phrases.length} / ${vocab.zhPhrases.length}`);
  process.exit(0);
}
const exe = findChrome();
const browsers = [];
try {
  for (let i = 0; i < opt.jobs; i++) browsers.push(await launch(exe, opt.mode === 'survey' ? 1 : opt.dpr));
  if (opt.mode === 'survey') {
    let out = await runSurvey(browsers, opt);
    const surveyPath = join(opt.work, 'survey.json');
    if (opt.only && existsSync(surveyPath)) {
      const prev = JSON.parse(readFileSync(surveyPath, 'utf8')).filter(r => !opt.only.has(r.source));
      out = [...prev, ...out];
    }
    writeFileSync(surveyPath, JSON.stringify(out));
  } else {
    const index = await runCapture(browsers, opt, opt.work);
    writeFileSync(join(opt.work, 'cap', 'index.json'), JSON.stringify(index));
  }
} finally {
  for (const b of browsers) b.close();
}
process.exit(0);
