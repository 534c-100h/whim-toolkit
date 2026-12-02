"use strict";

/* ===== 拼贴匿名信 =====
   素材库 js/ransom-data.js 由 scripts/ 下的采集与构建脚本生成：每个裁片都是真实报纸版面或网页上的词 / 字
   原样截图（规范化成「纸色 → 墨色」的墨量图），这里负责按输入的文字挑裁片、排版、预览与导出。 */
(function ransomNote(){
  const $ = id => document.getElementById(id);
  const view = $('view-ransom');
  const canvas = $('rnCanvas');
  const ctx = canvas.getContext('2d');
  const textEl = $('rnText'), sizeEl = $('rnSize'), sizeNum = $('rnSizeNum'), tiltEl = $('rnTilt'), tiltNum = $('rnTiltNum');
  const wordEl = $('rnWord'), wordNum = $('rnWordNum'), lineEl = $('rnLine'), lineNum = $('rnLineNum');
  const tapeEl = $('rnTape'), fitEl = $('rnFit'), statusEl = $('rnStatus'), missingEl = $('rnMissing'), loadingEl = $('rnLoading');

  const HAN = /[\u4e00-\u9fff]/;
  const HAN_PUNCT = /[，。、；：？！“”‘’（）《》〈〉【】「」『』〔〕…～·]/;
  const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff01-\uff60]/u;
  const runRe = new RegExp(CJK.source + '+|[\\s\\S]', 'gu');
  const WORD = /[\p{L}\p{N}]+(?:['\u2019][\p{L}\p{N}]+)*/ug;
  const K_HAN_CHAR = 0, K_HAN_WORD = 1, K_LATIN = 2, K_LETTER = 3, K_PUNCT = 4, K_DIGIT = 5, K_NUMBER = 6, K_PHRASE = 7, K_HAN_PHRASE = 8;
  const QUOTE_ALT = { '"': '”', "'": '’', '“': '”', '‘': '’' };
  const PAPERS = {   // 底色与颗粒强度
    white: { base: '#f8f6f0', grain: 0.32 }, cream: { base: '#f1e4c4', grain: 0.42 },
    kraft: { base: '#c9a87c', grain: 0.5 }, dark: { base: '#24252a', grain: 0.28 },
  };
  const SHEETS = { a4: [1240, 1754], a4l: [1754, 1240], sq: [1400, 1400] };   // 150 dpi 下的像素尺寸
  let seg = null;
  try { seg = new Intl.Segmenter('zh', { granularity: 'word' }); } catch (e) { seg = null; }

  // ---------- 素材库 ----------
  let data = null, clips = [], atlases = [], palette = [], byText = new Map(), letters = new Map(), tileCache = new Map();
  let loading = null, ready = false, extReady = false, extLoading = false, extNote = '';
  let paper = 'white', sheet = 'a4', seed = 1, fit = true, tape = true, hover = -1;
  const pins = new Map();      // "单元序号:裁片序号" → 指定的裁片（点击预览里的词时逐个轮换）
  const bumps = new Map();     // 单元序号 → 重新抽样的次数
  let placed = [], missing = [], used = 0;

  function col(b64, Type) {
    const s = atob(b64), buf = new ArrayBuffer(s.length), u8 = new Uint8Array(buf);
    for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
    return new Type(buf);
  }

  function ensureData() {
    if (data) return Promise.resolve();
    if (!loading) loading = loadScript('js/ransom-data.js', 'RANSOM_DATA').then(prepare);
    return loading;
  }

  async function prepare() {
    data = window.RANSOM_DATA;
    await decode(data);
    if (data.ext > 0) {        // 较生僻的字词放在扩展包里，后台加载
      loadScript('js/ransom-data-ext.js', 'RANSOM_DATA_EXT').then(pack => {
        extLoading = false;
        return decode(pack);
      }).then(() => { extReady = true; tileCache.clear(); fillSources(); if (ready) update(); }).catch(e => {
        extLoading = false;
        extNote = `；扩展素材（生僻字）加载失败：${e.message}`;
        if (ready) update();
      });
    } else {
      extReady = true;
    }
    fillSources();
  }

  // 把一个素材包解码成裁片数组与索引：图集只留一个通道的墨量，用完即丢，免得占着几百 MB 的像素
  async function decode(pack) {
    palette = window.RANSOM_DATA.palette;
    const c = pack.cols;
    const T = col(c.T, Uint32Array), K = col(c.K, Uint8Array), S = col(c.S, Uint8Array), A = col(c.A, Uint8Array);
    const X = col(c.X, Uint16Array), Y = col(c.Y, Uint16Array), W = col(c.W, Uint16Array), H = col(c.H, Uint8Array);
    const BW = col(c.BW, Uint16Array), BH = col(c.BH, Uint8Array), OX = col(c.OX, Uint8Array), OY = col(c.OY, Uint8Array);
    const F = col(c.F, Uint8Array), B = col(c.B, Uint8Array), C = col(c.C, Uint8Array), Z = col(c.Z, Uint8Array);
    const O = col(c.O, Uint8Array), R = col(c.R, Uint8Array);
    const texts = pack.texts.split('\n'), atlasBase = atlases.length;
    for (const a of pack.atlases) {
      const img = new Image();
      img.src = `data:image/webp;base64,${a.data}`;
      await img.decode();
      const cv = document.createElement('canvas');
      cv.width = a.w; cv.height = a.h;
      const g = cv.getContext('2d', { willReadFrequently: true });
      g.drawImage(img, 0, 0);
      const px = g.getImageData(0, 0, a.w, a.h).data;
      const lv = new Uint8Array(a.w * a.h);
      for (let i = 0, j = 0; i < lv.length; i++, j += 4) lv[i] = px[j];
      atlases.push({ w: a.w, h: a.h, lv });
      cv.width = cv.height = 1;
    }
    for (let i = 0; i < pack.n; i++) {
      const t = texts[T[i]], han = HAN.test(t);
      clips.push({ t, k: K[i], st: S[i], a: atlasBase + A[i], x: X[i], y: Y[i], w: W[i], h: H[i],
        bw: BW[i], bh: BH[i], ox: OX[i], oy: OY[i], fs: F[i], base: B[i], cap: C[i], xh: Z[i], col: O[i], src: R[i] });
      const key = han ? t : t.toLowerCase();
      if (K[i] === K_LETTER) { if (!letters.has(t)) letters.set(t, []); letters.get(t).push(clips.length - 1); }
      else { if (!byText.has(key)) byText.set(key, []); byText.get(key).push(clips.length - 1); }
    }
  }
  function loadScript(src, global) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => (window[global] ? resolve(window[global]) : reject(new Error('素材数据文件内容不对')));
      s.onerror = () => reject(new Error('加载 ' + src + ' 失败'));
      document.head.appendChild(s);
    });
  }

  // 把裁片还原成一张带纸色的小画布（按「纸色 → 墨色」上色，大小是完整的纸片框），用到哪个才做哪个
  function tileOf(ci) {
    let cv = tileCache.get(ci);
    if (cv) return cv;
    const q = clips[ci], at = atlases[q.a], ink = palette[q.col >> 4], bg = palette[q.col & 15];
    const img = ctx.createImageData(q.bw, q.bh), d = img.data;
    for (let y = 0; y < q.bh; y++) {
      for (let x = 0; x < q.bw; x++) {
        const inside = x >= q.ox && x < q.ox + q.w && y >= q.oy && y < q.oy + q.h;
        const lv = inside ? at.lv[(q.y + y - q.oy) * at.w + q.x + x - q.ox] / 255 : 0, o = (y * q.bw + x) * 4;
        d[o] = bg[0] + (ink[0] - bg[0]) * lv; d[o + 1] = bg[1] + (ink[1] - bg[1]) * lv;
        d[o + 2] = bg[2] + (ink[2] - bg[2]) * lv; d[o + 3] = 255;
      }
    }
    cv = document.createElement('canvas');
    cv.width = q.bw; cv.height = q.bh;
    cv.getContext('2d').putImageData(img, 0, 0);
    tileCache.set(ci, cv);
    return cv;
  }
  const bgOf = p => palette[clips[p.ci].col & 15];

  // ---------- 随机数：每个单元各用各的序列，改动字号、歪斜或别处的文字不会牵动已选好的裁片 ----------
  function rngFor(s, i, salt) {
    let a = ((s * 2654435761) ^ (i * 40503) ^ (salt * 97)) >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ---------- 文字 → 单元 ----------
  // 一行文字 → 词元：中文按分词器切词（不成词的按单字），其余按正则取词，标点各占一词元，空白记为空格
  function tokenizeLine(str) {
    const toks = [];
    let buf = '';
    const flush = () => {
      if (!buf) return;
      let last = 0;
      const single = i => { const ch = buf[i]; toks.push(/\s/.test(ch) ? { kind: 'sp' } : { kind: 'p', t: ch }); };
      for (const m of buf.matchAll(WORD)) {
        for (let i = last; i < m.index; i++) single(i);
        toks.push({ kind: 'lat', t: m[0] });
        last = m.index + m[0].length;
      }
      for (let i = last; i < buf.length; i++) single(i);
      buf = '';
    };
    for (const m of str.matchAll(runRe)) {
      if (m[0].length > 1 || CJK.test(m[0])) {
        flush();
        const run = m[0];
        if (seg) {
          for (const s of seg.segment(run)) {
            const t = s.segment;
            if (s.isWordLike) toks.push({ kind: 'han', t, word: true });
            else for (const ch of t) toks.push(HAN.test(ch) ? { kind: 'han', t: ch, word: false } : { kind: 'p', t: ch });
          }
        } else {
          for (const ch of run) toks.push(HAN.test(ch) ? { kind: 'han', t: ch, word: false } : { kind: 'p', t: ch });
        }
      } else buf += m[0];
    }
    flush();
    return toks;
  }

  // 全部文字 → 排版单元：han / lat / p / sp（西文词间空格）/ br（换行即分段）
  function buildUnits(text) {
    const units = [];
    text.split('\n').forEach((line, li) => {
      if (!line.trim()) { units.push({ type: 'br', blank: true }); return; }
      const toks = tokenizeLine(line), r = rngFor(seed, li, 5);
      for (let i = 0; i < toks.length; i++) {
        const a = toks[i];
        if (a.kind === 'sp') {
          if (units.length && units[units.length - 1].type !== 'sp' && units[units.length - 1].type !== 'br' && i + 1 < toks.length) units.push({ type: 'sp' });
        } else if (a.kind === 'p') units.push({ type: 'p', text: a.t });
        else if (a.kind === 'han') {
          const b = toks[i + 1];     // 相邻两个汉字词元若正好有现成的词组裁片，有时整个用上
          if (b && b.kind === 'han' && byText.has(a.t + b.t) && r() < 0.3) { units.push({ type: 'han', text: a.t + b.t, word: true }); i++; }
          else units.push({ type: 'han', text: a.t, word: !!a.word });
        } else {
          // 西文：看看后面隔一个空格的一两个词能否拼成现成的词组
          let text = a.t, j = i, phrase = false;
          const join = n => {
            const seq = [a.t];
            let k = i;
            for (let s = 0; s < n; s++) {
              if (!(toks[k + 1] && toks[k + 1].kind === 'sp' && toks[k + 2] && toks[k + 2].kind === 'lat')) return false;
              seq.push(toks[k + 2].t); k += 2;
            }
            if (!byText.has(seq.join(' ').toLowerCase())) return false;
            text = seq.join(' '); j = k; phrase = true;
            return true;
          };
          if (r() < 0.25 && join(2)) { /* 三个词 */ } else if (r() < 0.4 && join(1)) { /* 两个词 */ }
          units.push({ type: 'lat', text, lower: text.toLowerCase(), phrase });
          i = j;
        }
      }
      units.push({ type: 'br' });
    });
    while (units.length && units[units.length - 1].type === 'br') units.pop();
    units.forEach((u, i) => { u.index = i; });
    return units;
  }

  // ---------- 单元 → 裁片 ----------
  function candsFor(u) {
    if (u.type === 'han') return byText.get(u.text) || [];
    if (u.type === 'lat') return byText.get(u.lower) || [];
    return byText.get(u.text) || byText.get(QUOTE_ALT[u.text] || '') || [];
  }
  const lastStyle = new Map();      // 文字 → 上一次用的样式：同一个词再次出现时换一种
  function pickFrom(c, r, pinKey) {
    if (!c.length) return -1;
    if (pinKey !== undefined && pins.has(pinKey) && c.includes(pins.get(pinKey))) return pins.get(pinKey);
    let pool = c;
    if (c.length > 1) {
      const f = c.filter(i => clips[i].st !== lastStyle.get(c.key));
      if (f.length) pool = f;
    }
    const ci = pool[(r() * pool.length) | 0];
    lastStyle.set(c.key, clips[ci].st);
    return ci;
  }
  function withKey(c, key) { c.key = key; return c; }

  function resolveUnit(u, r, ui) {
    const pk = j => `${ui}:${j}`;
    if (u.type === 'p') return [{ ci: pickFrom(withKey(candsFor(u), u.text), r, pk(0)), text: u.text, kind: 'p' }];
    if (u.type === 'han') {
      const whole = u.word ? withKey(candsFor(u), u.text) : [];
      if (whole.length && (u.text.length === 1 || r() < 0.72)) return [{ ci: pickFrom(whole, r, pk(0)), text: u.text, kind: 'han' }];
      return [...u.text].map((ch, j) => ({ ci: pickFrom(withKey(byText.get(ch) || [], ch), r, pk(j)), text: ch, kind: 'han' }));
    }
    const whole = withKey(candsFor(u), u.lower);
    if (whole.length) return [{ ci: pickFrom(whole, r, pk(0)), text: u.lower, kind: 'lat' }];
    // 素材库里没有这个词：用真实的单个字母裁片拼出来，尽量整套用同一种字体
    const seq = [...u.text];
    const per = seq.map(ch => letters.get(ch) || letters.get(ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()) || byText.get(ch.toLowerCase()) || []);
    let style = null;
    if (per.every(c => c.length)) {
      const count = new Map();
      per.forEach(c => { const seen = new Set(c.map(i => clips[i].st)); seen.forEach(st => count.set(st, (count.get(st) || 0) + 1)); });
      const full = [...count].filter(([, n]) => n === per.length).map(([st]) => st);
      if (full.length) style = full[(r() * full.length) | 0];
    }
    return seq.map((ch, j) => {
      const c = style === null ? per[j] : per[j].filter(i => clips[i].st === style);
      return { ci: c.length ? c[(r() * c.length) | 0] : -1, text: ch, kind: 'lat', letter: true };
    });
  }

  // 裁片放到信纸上的缩放：西文按视觉高度（大写、数字按大写字高，否则按 x 字高），汉字与标点按字号
  function scaleOf(pc, F, j) {
    if (pc.ci < 0) return 1;
    const c = clips[pc.ci];
    if (c.k === K_LATIN || c.k === K_LETTER || c.k === K_PHRASE) {
      const upper = /[A-Z0-9]/.test(pc.text);
      const vis = (upper ? c.cap : c.xh) || c.fs * (upper ? 0.7 : 0.5);
      return (upper ? 0.7 : 0.5) * F * j / vis;
    }
    if (c.k === K_DIGIT || c.k === K_NUMBER) return 0.7 * F * j / (c.cap || 0.7 * c.fs);
    return F * j / c.fs;
  }
  // 大小抖动：多数在 ±12% 以内，偶尔来个特别大的强调，或特别小的
  function jitter(r) {
    const u = r();
    if (u < 0.07) return 1.22 + 0.26 * r();
    if (u < 0.1) return 0.78 + 0.08 * r();
    return 0.9 + 0.24 * r();
  }

  // ---------- 排版 ----------
  function layout(units, F) {
    placed = []; missing = []; used = 0; lastStyle.clear();
    const [W, H] = SHEETS[sheet], M = Math.round(W * 0.085), tilt = +tiltEl.value * Math.PI / 180;
    const Wd = +wordEl.value / 100, Ln = +lineEl.value / 100;     // 词间距、行间距：1 为适中，0 紧贴，越大越稀疏
    const items = [];
    let prevUnit = null;
    units.forEach((u, ui) => {
      if (u.type === 'sp') { prevUnit = u; return; }
      if (u.type === 'br') { items.push({ brk: 'para', blank: u.blank }); prevUnit = u; return; }
      const r = rngFor(seed + (bumps.get(ui) || 0), ui, 11);
      const pieces = resolveUnit(u, r, ui);
      const wordJ = jitter(rngFor(seed, ui, 23));
      pieces.forEach((pc, j) => {
        const rr = rngFor(seed + (bumps.get(ui) || 0), ui * 131 + j + 1, 37);
        const jz = pc.letter || (pc.kind === 'han' && pieces.length > 1) ? wordJ * (0.96 + 0.08 * rr()) : jitter(rr);
        const s = scaleOf(pc, F, jz);
        const c = pc.ci >= 0 ? clips[pc.ci] : null;
        const w = c ? c.bw * s : F * (pc.kind === 'han' ? 1 : 0.62) * (pc.letter ? 1 : pc.text.length);
        const h = c ? c.bh * s : F * (pc.kind === 'han' ? 1.0 : 0.78);
        const first = j === 0, hanPunct = pc.kind === 'p' && HAN_PUNCT.test(pc.text);
        items.push({
          ci: pc.ci, text: pc.text, kind: pc.ci < 0 ? 'miss' : pc.kind, s, w, h,
          asc: c ? c.base * s : h * 0.82, desc: c ? (c.bh - c.base) * s : h * 0.18,
          ml: c ? c.ox * s : F * 0.08, mr: c ? (c.bw - c.ox - c.w) * s : F * 0.08,     // 纸片边缘到墨迹的留白（左、右）
          rot: (rr() * 2 - 1) * tilt, dy: (rr() * 2 - 1) * F * 0.035,
          poly: roughPoly(w, h, rngFor(seed, ui * 131 + j + 1, 53)),
          tape: tapeEl.checked && w > F * 0.8 && h > F * 0.5 && rr() < 0.2 ? makeTape(w, h, F, rr) : null,
          // 词与词之间才能断行；按字母拼的词内部不断；汉字标点断不行时宁可悬到页边里
          space: first && !!prevUnit && prevUnit.type === 'sp',
          inner: !first,
          brk: !first ? !pc.letter : hanPunct || pc.kind !== 'p',
          hang: hanPunct,
          unit: ui, pin: `${ui}:${j}`, r: rr,
        });
        if (pc.ci >= 0) used++;
        else if (!missing.includes(pc.text)) missing.push(pc.text);
      });
      // 按字母拼的长词若比一行还宽，就允许在字母之间断行
      const mine = items.slice(items.length - pieces.length);
      if (mine.reduce((n, it) => n + it.w, 0) + Wd * 0.13 * F * (mine.length - 1) > W - 2 * M) mine.forEach(it => { it.brk = true; });
      prevUnit = u;
    });
    // 逐行断行：行首不留标点（宁可悬到页边里）；按字母拼的词按整组宽度判断是否需要提前换行
    items.forEach((it, i) => {
      if (i > 0 && it.brk !== 'para' && items[i - 1].brk !== 'para') {
        it.gap = it.inner ? innerGap(items[i - 1], it, F, Wd, it.r) : gapBefore(items[i - 1], it, F, Wd, it.r);
      } else it.gap = 0;
    });
    const lines = [];
    let x = M, start = 0;
    const brk = at => { lines.push([start, at]); start = at; x = M; };
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.brk === 'para') { if (i > start) brk(i); lines.push([i, i + 1]); start = i + 1; continue; }
      const gap = i > start ? it.gap : 0;
      if (i > start && it.brk) {
        let runW = it.w;
        for (let k = i + 1; k < items.length && items[k].brk === false; k++) runW += items[k].gap + items[k].w;
        if (x + gap + runW > W - M + (it.hang ? F * 0.85 : 0)) brk(i);
      }
      it.x = i > start ? x + gap : M;
      x = it.x + it.w;
    }
    if (start < items.length) lines.push([start, items.length]);
    let y = M;
    for (const [a, b] of lines) {
      if (items[a] && items[a].brk === 'para') { y += F * (items[a].blank ? 0.9 : 0.5) * (0.4 + 0.6 * Ln); continue; }
      let asc = 0, desc = 0;
      for (let i = a; i < b; i++) { asc = Math.max(asc, items[i].asc); desc = Math.max(desc, items[i].desc); }
      for (let i = a; i < b; i++) {
        const it = items[i];
        placed.push({ ...it, y: y + asc - it.asc + it.dy, base: y + asc + it.dy });
      }
      y += asc + desc + F * (0.1 + 0.16 * Ln);
    }
    return { bottom: y, overflow: y > H - M * 0.6 };
  }
  // 词间距按「墨迹之间看得见的空隙」算：各裁片边缘自带的留白宽窄不一，只在排版间距上乘系数的话，
  // 汉字之间几乎看不出变化。所以先定下墨迹之间要多宽（Wd = 1 时汉字间约 0.14 em），再扣掉两张裁片自带的留白，
  // Wd = 0 就是字贴着字。每一处的间距在整体水平上随机起伏，另留一点不随滑块缩放的小抖动，
  // 调到 0 时也不是整齐地贴成一条线
  function inkGap(prev, it, F, Wd, base, amp, r) {
    return Wd * base * F * (1 + amp * (2 * r() - 1)) - (prev.mr + it.ml) + 0.03 * F * (r() - 0.5);
  }
  function gapBefore(prev, it, F, Wd, r) {        // 词与词之间
    if (it.space) return inkGap(prev, it, F, Wd, 0.42, 0.4, r);              // 西文词间的空格
    if (it.kind === 'p' || it.kind === 'miss') {                            // 标点跟着前面的词走，间距不随词间距大变
      if (prev.kind === 'han') return F * 0.03 * (r() - 0.5);
      return F * ((0.35 + 0.65 * Wd) * 0.03 * (1 + 0.4 * (2 * r() - 1)) + 0.02 * (r() - 0.5));
    }
    if (prev.kind === 'p') return F * (Wd * 0.04 * (1 + 0.4 * (2 * r() - 1)) + 0.02 * (r() - 0.5));
    if (prev.kind === 'han' && it.kind === 'han') return inkGap(prev, it, F, Wd, 0.14, 0.45, r);
    return inkGap(prev, it, F, Wd, 0.2, 0.4, r);                             // 汉字与西文之间
  }
  function innerGap(prev, it, F, Wd, r) {         // 同一个词内部（按字母或单字拼的）
    if (it.kind === 'p') return F * 0.01;
    return inkGap(prev, it, F, Wd, 0.13, 0.5, r);
  }

  // 纸片轮廓：四条边各取几个点、沿法向抖一抖，偶尔切掉一个角——像剪刀剪出来的
  function roughPoly(w, h, r) {
    const amp = 0.5 + r() * 1.2, pts = [];
    const c = [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]];
    for (let e = 0; e < 4; e++) {
      const [x0, y0] = c[e], [x1, y1] = c[(e + 1) % 4];
      const len = Math.hypot(x1 - x0, y1 - y0), n = len > 70 ? 3 : len > 24 ? 2 : 1;
      const nx = -(y1 - y0) / len, ny = (x1 - x0) / len;
      for (let k = 0; k < n; k++) {
        const t = (k + 0.2 + r() * 0.6) / n, d = (r() * 2 - 1) * amp;
        pts.push([x0 + (x1 - x0) * t + nx * d, y0 + (y1 - y0) * t + ny * d]);
      }
      if (r() < 0.14) {      // 切角：角的两边各往里收一点
        const cut = 1.5 + r() * Math.min(6, Math.min(w, h) * 0.12);
        pts.push([x1 - Math.sign(x1 - x0) * cut, y1 - Math.sign(y1 - y0) * cut]);
        const [x2, y2] = c[(e + 2) % 4];
        pts.push([x1 + Math.sign(x2 - x1) * cut, y1 + Math.sign(y2 - y1) * cut]);
      } else pts.push([x1 + (r() * 2 - 1) * amp * 0.5, y1 + (r() * 2 - 1) * amp * 0.5]);
    }
    return pts;
  }
  function makeTape(w, h, F, r) {
    const corner = (r() * 4) | 0;
    const cx = corner & 1 ? w / 2 : -w / 2, cy = corner & 2 ? h / 2 : -h / 2;
    return { x: cx, y: cy, w: Math.min(w, h) * 0.9 + F * 0.5, h: F * (0.2 + 0.08 * r()), a: (corner & 1 ? -45 : 45) * Math.PI / 180 * (corner & 2 ? -1 : 1) + (r() * 2 - 1) * 0.4 };
  }

  // ---------- 绘制 ----------
  const noiseTiles = new Map();
  function noiseTile(key) {
    if (noiseTiles.has(key)) return noiseTiles.get(key);
    const s = 256, cv = document.createElement('canvas');
    cv.width = cv.height = s;
    const g = cv.getContext('2d'), img = g.createImageData(s, s), r = rngFor(9, key.length, 3);
    for (let i = 0; i < img.data.length; i += 4) {
      const v = 150 + (r() + r() + r() - 1.5) * 80;      // 以较亮的灰为基准：soft-light 下略提亮纸面并带上颗粒
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255;
    }
    g.putImageData(img, 0, 0);
    noiseTiles.set(key, cv);
    return cv;
  }
  function drawPaper(W, H) {
    const p = PAPERS[paper];
    ctx.fillStyle = p.base;
    ctx.fillRect(0, 0, W, H);
    // 纸面明暗不匀：几团极淡的亮斑与暗斑
    const r = rngFor(4, 21, 7);
    for (let i = 0; i < 8; i++) {
      const x = r() * W, y = r() * H, rad = (0.22 + r() * 0.35) * W;
      const g = ctx.createRadialGradient(x, y, 0, x, y, rad);
      const light = r() < 0.55;
      g.addColorStop(0, light ? 'rgba(255,255,255,.06)' : 'rgba(0,0,0,.03)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.fillRect(x - rad, y - rad, rad * 2, rad * 2);
    }
    // 颗粒
    const tile = noiseTile(paper);
    ctx.save();
    ctx.globalCompositeOperation = 'soft-light';
    ctx.globalAlpha = p.grain;
    for (let y = 0; y < H; y += 256) for (let x = 0; x < W; x += 256) ctx.drawImage(tile, x, y);
    ctx.restore();
  }
  function tracePoly(g, pts) {
    g.beginPath();
    g.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
    g.closePath();
  }
  function drawPiece(g, p, i) {
    const cx = p.x + p.w / 2, cy = p.y + p.h / 2;
    if (p.ci < 0) {     // 缺素材：虚线框标出，不伪造裁片
      g.save();
      g.translate(cx, cy); g.rotate(p.rot);
      g.fillStyle = 'rgba(255,255,255,.35)';
      g.setLineDash([5, 4]); g.lineWidth = 1.5; g.strokeStyle = 'rgba(201,79,79,.85)';
      g.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); g.strokeRect(-p.w / 2, -p.h / 2, p.w, p.h);
      g.setLineDash([]);
      g.fillStyle = 'rgba(120,60,60,.55)';
      g.font = `${Math.round(p.h * 0.78)}px system-ui,"Microsoft YaHei",sans-serif`;
      g.textAlign = 'center'; g.textBaseline = 'alphabetic';
      g.fillText(p.text, 0, p.h / 2 - p.h * 0.18);
      g.restore();
      return;
    }
    g.save();
    g.translate(cx, cy); g.rotate(p.rot);
    g.shadowColor = 'rgba(0,0,0,.5)'; g.shadowBlur = 1.8; g.shadowOffsetX = 0.5; g.shadowOffsetY = 1.2;
    g.fillStyle = `rgb(${bgOf(p).join(',')})`;
    tracePoly(g, p.poly); g.fill();
    g.shadowColor = 'transparent'; g.shadowBlur = 0; g.shadowOffsetX = 0; g.shadowOffsetY = 0;
    g.save(); tracePoly(g, p.poly); g.clip(); g.drawImage(tileOf(p.ci), -p.w / 2, -p.h / 2, p.w, p.h); g.restore();
    if (i === hover) { g.lineWidth = 1.5; g.strokeStyle = 'rgba(47,111,106,.9)'; g.setLineDash([4, 3]); tracePoly(g, p.poly); g.stroke(); g.setLineDash([]); }
    g.restore();
    if (p.tape) {       // 一小截半透明的胶带压在角上（角的位置跟着纸片一起转）
      const t = p.tape, cos = Math.cos(p.rot), sin = Math.sin(p.rot);
      g.save();
      g.translate(cx + t.x * cos - t.y * sin, cy + t.x * sin + t.y * cos); g.rotate(t.a + p.rot);
      const gr = g.createLinearGradient(0, -t.h / 2, 0, t.h / 2);
      gr.addColorStop(0, 'rgba(255,246,205,.55)'); gr.addColorStop(1, 'rgba(246,230,170,.42)');
      g.fillStyle = gr;
      g.shadowColor = 'rgba(0,0,0,.16)'; g.shadowBlur = 1; g.shadowOffsetY = 0.5;
      g.fillRect(-t.w / 2, -t.h / 2, t.w, t.h);
      g.restore();
    }
  }
  function draw() {
    const [W, H] = SHEETS[sheet];
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
    drawPaper(W, H);
    placed.forEach((p, i) => drawPiece(ctx, p, i));
  }

  // ---------- 整体刷新：排版（放不进一页就自动缩小字号）→ 绘制 → 状态 ----------
  function update() {
    if (!ready) return;
    fit = fitEl.checked;
    const units = buildUnits(textEl.value);
    let F = +sizeEl.value, res = layout(units, F), shrunk = false;
    for (let f = F - 1; fit && res.overflow && f >= 16; f--) { res = layout(units, f); F = f; shrunk = true; }
    draw();
    const nUnits = units.filter(u => u.type !== 'sp' && u.type !== 'br').length;
    statusEl.textContent = `${nUnits} 个词 / 字，用到 ${used} 个裁片` +
      (shrunk ? `；内容放不进一页，字号已自动缩到 ${F}px` : res.overflow ? '；内容超出一页，可调小字号或勾选自动缩小' : '') +
      `。素材库现有 ${clips.length.toLocaleString('zh-CN')} 个裁片` + (extLoading ? '，生僻字的扩展素材还在加载' : extNote) + '。';
    missingEl.hidden = !missing.length;
    missingEl.textContent = missing.length ? `素材库里没有：${missing.join(' ')}（已用虚线框标出，没有用字体伪造）` : '';
  }

  // ---------- 交互：悬停高亮，点击逐个更换该词的裁片 ----------
  function hitTest(e) {
    const rect = canvas.getBoundingClientRect(), [W] = SHEETS[sheet];
    const x = (e.clientX - rect.left) * W / rect.width, y = (e.clientY - rect.top) * W / rect.width;
    for (let i = placed.length - 1; i >= 0; i--) {
      const p = placed[i];
      if (x >= p.x - 2 && x <= p.x + p.w + 2 && y >= p.y - 2 && y <= p.y + p.h + 2) return i;
    }
    return -1;
  }
  canvas.addEventListener('mousemove', e => {
    const i = ready ? hitTest(e) : -1;
    canvas.style.cursor = i >= 0 ? 'pointer' : 'default';
    if (i !== hover) { hover = i; if (ready) draw(); }
  });
  canvas.addEventListener('mouseleave', () => { if (hover >= 0) { hover = -1; if (ready) draw(); } });
  canvas.addEventListener('click', e => {
    const i = hitTest(e);
    if (i < 0) return;
    const p = placed[i], c = p.kind === 'p' ? candsFor({ type: 'p', text: p.text }) : byText.get(HAN.test(p.text) ? p.text : p.text.toLowerCase()) || [];
    if (p.ci >= 0 && c.length > 1) pins.set(p.pin, c[(c.indexOf(p.ci) + 1) % c.length]);
    else bumps.set(p.unit, (bumps.get(p.unit) || 0) + 1);     // 只有一种样式或按字母拼的：换个抽法
    update();
  });

  // ---------- 导出 ----------
  function save(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  // 最简 PDF：一页，整页贴一张 JPEG（画布分辨率 150 dpi，A4 正好 595×842 pt）
  function buildPdf(jpg, w, h) {
    const wPt = +(w * 72 / 150).toFixed(2), hPt = +(h * 72 / 150).toFixed(2);
    const content = `q ${wPt} 0 0 ${hPt} 0 0 cm /Im1 Do Q`;
    const enc = new TextEncoder();
    const objs = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${wPt} ${hPt}] /Resources << /XObject << /Im1 4 0 R >> /ProcSet [/PDF /ImageC] >> /Contents 5 0 R >>`,
      `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ];
    const parts = [enc.encode('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n')], offs = [];
    let pos = parts[0].length;
    const add = bytes => { parts.push(bytes); pos += bytes.length; };
    objs.forEach((body, i) => {
      offs.push(pos);
      add(enc.encode(`${i + 1} 0 obj\n${body}`));
      if (i === 3) { add(jpg); add(enc.encode('\nendstream')); }     // 图片流的二进制内容夹在 stream 与 endstream 之间
      add(enc.encode('\nendobj\n'));
    });
    const xref = pos;
    add(enc.encode(`xref\n0 6\n0000000000 65535 f \n${offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}` +
      `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
    const out = new Uint8Array(pos);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
  // HTML：每个裁片是一张带透明边的小图，绝对定位在纸面上——可继续在网页里编辑、拖动
  function buildHtml() {
    const [W, H] = SHEETS[sheet], p = PAPERS[paper];
    const pct = (v, base) => +(v / base * 100).toFixed(3) + '%';
    const noise = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='260' height='260'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E";
    const body = placed.map(q => {
      if (q.ci < 0) return `<span class="m" style="left:${pct(q.x, W)};top:${pct(q.y, H)};width:${pct(q.w, W)};height:${pct(q.h, H)};transform:rotate(${(q.rot * 180 / Math.PI).toFixed(2)}deg);font-size:${(q.h * 0.78 / W * 100).toFixed(3)}cqw">${escHtml(q.text)}</span>`;
      const w = Math.ceil(q.w + 6), h = Math.ceil(q.h + 6), cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      const g = cv.getContext('2d');
      g.translate(3 + q.w / 2, 3 + q.h / 2); g.rotate(q.rot);
      g.fillStyle = `rgb(${bgOf(q).join(',')})`; tracePoly(g, q.poly); g.fill();
      g.save(); tracePoly(g, q.poly); g.clip(); g.drawImage(tileOf(q.ci), -q.w / 2, -q.h / 2, q.w, q.h); g.restore();
      const img = `<img class="c" src="${cv.toDataURL('image/webp', 0.9)}" style="left:${pct(q.x - 3, W)};top:${pct(q.y - 3, H)};width:${pct(w, W)}" alt="${escHtml(q.text)}">`;
      if (!q.tape) return img;
      const t = q.tape, cos = Math.cos(q.rot), sin = Math.sin(q.rot);
      const tx = q.x + q.w / 2 + t.x * cos - t.y * sin, ty = q.y + q.h / 2 + t.x * sin + t.y * cos;   // 胶带中心（跟着纸片一起转）
      return img + `<i class="t" style="left:${pct(tx - t.w / 2, W)};top:${pct(ty - t.h / 2, H)};width:${pct(t.w, W)};height:${pct(t.h, H)};transform:rotate(${((t.a + q.rot) * 180 / Math.PI).toFixed(2)}deg)"></i>`;
    }).join('\n    ');
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Whim Toolkit · 拼贴匿名信">
<title>匿名信</title>
<style>
  html,body{margin:0;background:#e6e2d8}
  body{display:flex;justify-content:center;padding:32px 16px 72px;font-family:system-ui,"Microsoft YaHei",sans-serif}
  .sheet{position:relative;width:${W}px;max-width:100%;aspect-ratio:${W}/${H};background:${p.base};box-shadow:0 14px 44px rgba(0,0,0,.28);container-type:inline-size}
  .sheet::after{content:"";position:absolute;inset:0;background:url("${noise}") repeat;mix-blend-mode:soft-light;opacity:${p.grain * 0.6};pointer-events:none}
  .c{position:absolute;height:auto;filter:drop-shadow(.5px 1.2px 1.6px rgba(0,0,0,.5))}
  .t{position:absolute;background:linear-gradient(180deg,rgba(255,246,205,.55),rgba(246,230,170,.42));box-shadow:0 .5px 1px rgba(0,0,0,.16)}
  .m{position:absolute;display:flex;align-items:center;justify-content:center;transform-origin:center;border:1.5px dashed rgba(201,79,79,.85);background:rgba(255,255,255,.35);color:rgba(120,60,60,.55)}
</style>
</head>
<body>
  <div class="sheet">
    ${body}
  </div>
</body>
</html>
`;
  }
  function withSheet(kind, quality, fn) {
    canvas.toBlob(blob => fn(blob), kind, quality);
  }
  $('rnSavePng').addEventListener('click', () => withSheet('image/png', undefined, b => save(b, 'ransom-letter.png')));
  $('rnSavePdf').addEventListener('click', () => withSheet('image/jpeg', 0.92, async b => save(new Blob([buildPdf(new Uint8Array(await b.arrayBuffer()), canvas.width, canvas.height)], { type: 'application/pdf' }), 'ransom-letter.pdf')));
  $('rnSaveHtml').addEventListener('click', () => save(new Blob([buildHtml()], { type: 'text/html;charset=utf-8' }), 'ransom-letter.html'));

  // ---------- 面板 ----------
  function bindSeg(id, cur, set) {
    const box = $(id);
    box.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b || !box.contains(b)) return;
      box.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      set(b.dataset.v);
      update();
    });
  }
  bindSeg('rnPaper', paper, v => { paper = v; });
  bindSeg('rnSheet', sheet, v => { sheet = v; });
  bindSize(sizeEl, sizeNum, update);
  bindSize(tiltEl, tiltNum, update);
  bindSize(wordEl, wordNum, update);
  bindSize(lineEl, lineNum, update);
  tapeEl.addEventListener('change', update);
  fitEl.addEventListener('change', update);
  $('rnShuffle').addEventListener('click', () => { seed = (Math.random() * 1e9) | 0; pins.clear(); bumps.clear(); update(); });
  let timer = null;
  textEl.addEventListener('input', () => { clearTimeout(timer); pins.clear(); bumps.clear(); timer = setTimeout(update, 80); });
  document.fonts && document.fonts.ready.then(() => { if (ready) update(); });

  function fillSources() {
    const kinds = { web: '网页截图', print: '印刷版面' }, ids = data.sources.map(s => s.id);
    const perSrc = new Array(data.sources.length).fill(0);
    clips.forEach(c => perSrc[c.src]++);
    $('rnSources').innerHTML = '<p>素材库共 ' + (data.n + data.ext).toLocaleString('zh-CN') + ' 个裁片、' + data.styles.length + ' 种字体样式，全部取自下面的真实页面：</p><ul class="rn-src">' +
      data.sources.map((s, i) => `<li><b>${escHtml(s.title)}</b> · ${kinds[s.kind] || s.kind} · ${perSrc[i]} 个裁片` +
        (s.urls.length ? `<details><summary>${s.urls.length} 个页面</summary><ol>${s.urls.map(u => `<li><a href="${escHtml(u)}" target="_blank" rel="noopener noreferrer">${escHtml(u.length > 90 ? u.slice(0, 90) + '…' : u)}</a></li>`).join('')}</ol></details>` : '') +
        '</li>').join('') + '</ul>' +
      `<p class="hint">用到的字体：${[...new Set(data.styles.map(s => s.font))].map(escHtml).join('、')}。</p>`;
  }

  // 首次进入本页时才加载素材库（数据较大，按需取用）
  function activate() {
    if (ready || !view.classList.contains('active')) return;
    ensureData().then(() => {
      ready = true;
      loadingEl.hidden = true;
      update();
    }).catch(e => {
      loadingEl.textContent = '素材库加载失败：' + e.message + '。可运行 scripts/ 下的采集与构建脚本重新生成 js/ransom-data.js。';
    });
  }
  window.addEventListener('hashchange', activate);
  activate();
})();
