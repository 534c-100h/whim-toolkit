#!/usr/bin/env python3
"""拼贴匿名信素材构建：网页截图 → 裁片；全部裁片 → 图集数据文件。

  python scripts/ransom_build.py crops <工作目录>                 cap/ 里的截图与词元 → clips/web/*.png + clips/web.jsonl
  python scripts/ransom_build.py pack  <工作目录> [--out-dir js]  clips/*.jsonl → 图集数据文件（默认写到 js/ 下）

数据文件沿用 js/fonts.js 的做法，把图集以 base64 内嵌在脚本里：双击 file:// 打开页面时
<img> 会污染画布导致无法导出，而 data: 图片不会。pack 会写出两个文件：
  ransom-data.js      核心素材（常用字词、字母、标点），进入工具页即加载
  ransom-data-ext.js  扩展素材（较生僻的汉字），输入里用到时才加载
图集的编码固定为「墨量量化成 16 级（生僻字 8 级）+ WebP 无损」：文字类图像用有损压缩几乎不省，无损 WebP 又比 PNG 小两成。
依赖：numpy、scipy、Pillow。
"""
import argparse
import base64
import collections
import io
import json
import math
import re
import struct
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))   # 供 python -I 模式找到同目录的 ransom_clips
import numpy as np
from PIL import Image

from ransom_clips import cut, readable_pair, sane

REPO = Path(__file__).resolve().parents[1]
HAN = '\u4e00-\u9fff'
KIND_ID = {'hc': 0, 'hw': 1, 'ew': 2, 'l': 3, 'p': 4, 'd': 5, 'n': 6, 'f': 7, 'fw': 8}
EXTRA_MAX = 2              # 较常用的词另收的附加变体（粗体、彩色等）上限
EXT_CAP = 2                # 汉字名额不超过这个数的归入扩展包（较生僻，用到才加载）
# 各类裁片统一到的字号上限（px）与墨量级数：越常用的越清晰。截图本身更小的保持原样，不放大
SPEC = [   # (匹配函数, 字号上限, 级数)
    (lambda k, cap: k == 'hc' and cap >= 6, 36, 16),
    (lambda k, cap: k == 'hc' and cap >= 3, 30, 12),
    (lambda k, cap: k == 'hc', 26, 8),
    (lambda k, cap: k in ('hw', 'fw'), 30, 12),
    (lambda k, cap: k in ('ew', 'f'), 28, 12),
    (lambda k, cap: k == 'l', 32, 12),
    (lambda k, cap: True, 30, 12),          # 标点、数字、多位数
]
PAD = 1
# 站点内部字体名的规整：去掉控制字符、合并空格，再换成可读的名字（与 ransom_capture.mjs 的 fontAlias 对应）
FONT_ALIAS = {
    'Guardian Text Egyp Reg': 'Guardian Egyptian',
    'GH Guardian Headline Medium': 'Guardian Headline',
    'GH Guardian Headline Light': 'Guardian Headline',
    'GuardianTextSans': 'Guardian Sans',
    'Copyright Klim Type Foundry': 'Tiempos Text',
    'Brut Grotesque WEBL Book': 'Brut Grotesque',
    'Brut Grotesque WEBL': 'Brut Grotesque',
    'Feature Headline Web': 'Feature Headline',
    'Harriet Text Regular': 'Harriet Text',
    'Harriet Text Bold': 'Harriet Text',
    'Inter Variable': 'Inter',
    'CenturyExpanded': 'Century Expanded',
}
DOT_FONT_BY_SRC = {'en-bbc': 'BBC Reith', 'en-aeon': 'Aeon Serif'}
# 不收进素材库的词：语料里偶发的粗口与歧视性称呼，缺了它们会自动按字母拼
BLOCKLIST = set()


def log(msg):
    print(msg, flush=True)


def is_han(t):
    return any('\u4e00' <= ch <= '\u9fff' for ch in t)


# ======================= crops：网页截图 → 裁片 =======================
class Tiles:
    """截图块的 LRU 缓存。"""

    def __init__(self, size=6):
        self.size, self.cache, self.order = size, {}, []

    def get(self, path):
        path = str(path)
        if path in self.cache:
            self.order.remove(path)
            self.order.append(path)
            return self.cache[path]
        arr = np.asarray(Image.open(path).convert('RGB'))
        self.cache[path] = arr
        self.order.append(path)
        while len(self.order) > self.size:
            self.cache.pop(self.order.pop(0), None)
        return arr


def crop_from_tile(arr, rect, tile_y, dpr, fs_css, ascent_css, han, word):
    """按词元方框从截图块里裁出规范化裁片。

    rect 是文档坐标（CSS px）的 (x, y, w, h)；tile_y 是该截图块顶部对应的文档 y；ascent_css 是行内框顶到基线的距离；
    word 表示是不是西文整词（两侧留宽一点：p、f 这类字母的笔画离词框边缘不到 1 像素）。
    """
    x, y, w, h = rect
    pad = 1.6 if word else 0.8
    x0, x1 = math.floor((x - pad) * dpr), math.ceil((x + w + pad) * dpr)
    y0, y1 = math.floor((y - 1.0 - tile_y) * dpr), math.ceil((y + h + 1.0 - tile_y) * dpr)
    th, tw = arr.shape[:2]
    if x0 < 0 or y0 < 0 or x1 > tw or y1 > th or x1 - x0 < 4 or y1 - y0 < 4:
        return None
    base = (y + ascent_css - tile_y) * dpr - y0
    inner = (math.floor(x * dpr) - x0, math.ceil((x + w) * dpr) - x0)
    return cut(arr[y0:y1, x0:x1], base, fs_css * dpr, han, trim='lrtb', inner=inner)


def cmd_crops(work):
    cap_dir, out_dir = work.sub('cap'), work.sub('clips/web')
    out_dir.mkdir(parents=True, exist_ok=True)
    for old in out_dir.glob('*.png'):
        old.unlink()
    tiles = Tiles()
    records, stats = [], collections.Counter()
    caps = sorted(cap_dir.glob('*/*/cap.json'))
    for n, cap_path in enumerate(caps, 1):
        cap = json.loads(cap_path.read_text(encoding='utf-8'))
        dpr = cap['dpr']
        parents = cap['parents']
        for tok in cap['tokens']:
            parent = parents[tok['p']]
            flags = int(tok['s'].rsplit('|', 1)[1])
            common = {
                'src': cap['source'], 'url': cap['finalUrl'], 'page': cap['title'], 'kind': 'web',
                'font': tok['s'].rsplit('|', 1)[0], 'bold': flags & 1, 'italic': (flags >> 1) & 1, 'colored': (flags >> 2) & 1,
            }
            metrics = {m: round(parent[m] * dpr, 2) for m in ('cap', 'xh', 'hAsc', 'hDesc')}
            tile = tok['tile']          # 该词元所在的截图块 {file, y}
            arr = tiles.get(cap_path.parent / tile['file'])

            def emit(text, rect, kind):
                res = crop_from_tile(arr, rect, tile['y'], dpr, parent['fs'], parent['A'], is_han(text), kind in ('ew', 'f', 'n'))
                if res is not None and not sane(res[0], res[1], text, parent['fs'] * dpr, kind):
                    stats['shape-' + ('han' if is_han(text) else kind)] += 1      # 截到的不是这个字：多半是错位的碎片或旁边的线条
                    res = None
                if res is None:
                    stats['reject'] += 1
                    return
                img, meta = res
                idx = len(records)
                Image.fromarray(img, 'L').save(work.sub(f'clips/web/{idx}.png'), optimize=True)
                records.append({
                    't': text, 'k': kind, **common, 'img': f'web/{idx}.png',
                    'cap': None if is_han(text) else metrics['cap'], 'xh': None if is_han(text) else metrics['xh'],
                    'hAsc': metrics['hAsc'] if is_han(text) else None, 'hDesc': metrics['hDesc'] if is_han(text) else None, **meta,
                })
                stats[kind] += 1

            if tok.get('whole'):
                emit(tok['t'], (tok['x'], tok['y'], tok['w'], tok['h']), tok['k'])
            for want in tok.get('want') or []:       # 从词里单独裁出来的字 / 字母
                chars = tok['chars']
                src = (tok.get('o') or tok['t']).lower()      # 页面上的原样文字；老数据没有时用小写后的词文本
                pos = next((i for i, c in enumerate(chars) if c and i < len(src) and src[i] == want.lower()), None)
                if pos is None:
                    continue
                c = chars[pos]
                # 与相邻字母共用一个字形（连字 fi、fl 等）：方框大面积重叠，这个位置裁不出单独的字母
                if any((o := chars[j]) and min(c[0] + c[2], o[0] + o[2]) - max(c[0], o[0]) > 0.25 * min(c[2], o[2])
                       for j in (pos - 1, pos + 1) if 0 <= j < len(chars)):
                    stats['ligature'] += 1
                    continue
                emit(want, tuple(c), 'hc' if is_han(want) else 'l')
        if n % 20 == 0 or n == len(caps):
            log(f'[crops] {n}/{len(caps)} 页，裁片 {len(records)}')
    jsonl = work.sub('clips/web.jsonl')
    jsonl.write_text(''.join(json.dumps(r, ensure_ascii=False) + '\n' for r in records), encoding='utf-8')
    log(f'[crops] 完成：{dict(stats)} → {jsonl}')


# ======================= pack：裁片 → 图集数据 =======================
class Work:
    """工作目录；sub() 返回其下的路径，相对路径里不许出现 ..、盘符或绝对路径，规范化后须仍在工作目录内。"""

    def __init__(self, root):
        self.root = Path(root).resolve()

    def sub(self, rel):
        parts = Path(rel).parts
        if '..' in parts or Path(rel).is_absolute() or ':' in rel:
            raise ValueError('非法的相对路径：' + rel)
        path = self.root.joinpath(*parts).resolve()
        if self.root not in path.parents:
            raise ValueError('路径越出工作目录：' + rel)
        return path


def load_clips(work):
    """读入 clips/*.jsonl（印刷在前，网页在后），剔除不可读配色后，同一个「文字 × 类别 × 样式」只留第一个。"""
    recs, seen, dropped = [], set(), collections.Counter()
    for name in ('print.jsonl', 'print-en.jsonl', 'web.jsonl'):
        path = work.sub('clips/' + name)
        if not path.exists():
            continue
        for line in path.read_text(encoding='utf-8').splitlines():
            r = json.loads(line)
            k = r['k']
            if k == 'f':
                if is_han(r['t']):
                    r['t'], k = r['t'].replace(' ', ''), 'fw'
                else:
                    r['t'] = r['t'].lower()
            if not readable_pair(r['bg'], r['ink'], letter=(k == 'l')):
                dropped['unreadable'] += 1
                continue
            cleaned = re.sub(r'\s+', ' ', re.sub(r'[\x00-\x1f\x7f]', '', r['font'])).strip()
            if cleaned == '.':
                r['font'] = DOT_FONT_BY_SRC.get(r['src'], 'BBC Reith')
            else:
                r['font'] = FONT_ALIAS.get(cleaned, cleaned)
            if r['t'].lower() in BLOCKLIST:
                dropped['blocklist'] += 1
                continue
            key = (r['t'], k, r['font'], r['bold'], r['italic'], r['colored'])
            if key in seen:
                dropped['dup'] += 1
                continue
            seen.add(key)
            r['k'] = k
            recs.append(r)
    return recs, dropped


def style_key(r):
    return r['font'] + '|' + str(r['bold'] + (r['italic'] << 1) + (r['colored'] << 2))


def word_slot(text, n):
    """把英文词稳定映射到字体表的起始下标：低配额词也能均匀分散到各家真实字体，而不是全挤在排第一的字体上。"""
    return sum(ord(ch) * (i + 1) for i, ch in enumerate(text)) % n if n else 0


def prune(recs, vocab, order):
    """印刷版与网页各自采集时都按名额收过，这里再按同一张字体优先表合起来裁一遍：
    汉字沿用固定优先顺序，英文整词按词哈希轮转优先顺序让各来源字体均衡出场；附加变体只给较常用的词。
    返回 (留下的裁片, 裁片 → 名额, 被裁掉的个数)。"""
    caps = {'hc': dict(vocab['han']), 'hw': dict(vocab['zhWords']), 'ew': dict(vocab['enWords'])}
    rank_of = {'han': {s: i for i, s in enumerate(order['han'])}, 'lat': {s: i for i, s in enumerate(order['lat'])}}
    n_lat = len(order['lat'])

    def rank(r):
        return rank_of['lat' if r['k'] in ('ew', 'f') else 'han'].get(style_key(r), -1)

    groups = collections.defaultdict(list)
    for r in recs:
        groups[(r['k'], r['t'])].append(r)
    keep, cap_of, dropped = [], {}, 0
    for (k, t), lst in groups.items():
        if k == 'f':
            off = word_slot(t, n_lat)
            regular = sorted((r for r in lst if rank(r) >= 0), key=lambda r: (rank(r) - off) % n_lat)
            kept = regular[:2] or lst[:1]
            dropped += len(lst) - len(kept)
            keep += kept
            continue
        if k not in caps:
            keep += lst
            continue
        cap = caps[k].get(t, 0)
        if cap == 0:               # 不在词表名额内的（采集时词表版本不同才可能出现）：不收
            dropped += len(lst)
            continue
        if k == 'ew':
            off = word_slot(t, n_lat)
            regular = sorted((r for r in lst if rank(r) >= 0), key=lambda r: (rank(r) - off) % n_lat)
            extra = [r for r in lst if rank(r) < 0]
            kept = regular[:cap] or extra[:1]
            if cap >= 3:
                kept += extra[:EXTRA_MAX]
            elif cap == 2 and extra:
                kept += extra[:1]
        else:
            regular = sorted((r for r in lst if rank(r) >= 0), key=rank)
            extra = [r for r in lst if rank(r) < 0]
            kept = [r for r in regular if rank(r) < cap] or regular[:1]
            if cap >= 3:
                kept += extra[:EXTRA_MAX]
        dropped += len(lst) - len(kept)
        keep += kept
        for r in kept:
            cap_of[id(r)] = cap
    return keep, cap_of, dropped


def build_palette(recs):
    """按出现频次选出 16 个彼此拉开距离的代表色（4 位量化空间），避免被十几个几乎相同的深灰占满槽位。"""
    freq = collections.Counter()
    for r in recs:
        for c in (r['bg'], r['ink']):
            freq[tuple(v >> 4 for v in c)] += 1
    pal = [(15, 15, 15), (1, 1, 1)]
    for min_d2 in (4, 2, 1):
        for q, _ in freq.most_common():
            if len(pal) >= 16:
                break
            if all(sum((a - b) ** 2 for a, b in zip(q, p)) >= min_d2 for p in pal):
                pal.append(q)
    return pal


def prepare(img, r, target):
    """按字号上限缩小、只留墨迹范围；返回 (图, 紧凑图的各度量)。度量一律相对「完整纸片框」：基线从框顶量起。"""
    s = min(1.0, target / r['fs']) if r['fs'] > target else 1.0
    if s < 1.0:
        img = np.asarray(Image.fromarray(img).resize((max(1, round(img.shape[1] * s)), max(1, round(img.shape[0] * s))), Image.LANCZOS))
    ys, xs = np.nonzero(img > 10)
    if not len(ys):
        return None
    y0, y1 = max(0, ys.min() - PAD), min(img.shape[0], ys.max() + 1 + PAD)
    x0, x1 = max(0, xs.min() - PAD), min(img.shape[1], xs.max() + 1 + PAD)
    if img.shape[1] > 65535 or img.shape[0] > 255 or x1 - x0 < 2 or y1 - y0 < 2:
        return None
    num = lambda v: round(v * s, 2)
    return img[y0:y1, x0:x1], {
        'bw': img.shape[1], 'bh': img.shape[0], 'ox': x0, 'oy': y0, 'fs': num(r['fs']), 'base': num(r['base']),
        'cap': num(r['cap']) if r.get('cap') is not None else None, 'xh': num(r['xh']) if r.get('xh') is not None else None,
    }


def spec_of(k, cap):
    return next((target, levels) for match, target, levels in SPEC if match(k, cap))


def shelf_pack(sizes, max_side):
    """按高度降序逐行摆放；返回 [(图集序号, x, y)] 与各图集尺寸。"""
    order = sorted(range(len(sizes)), key=lambda i: (-sizes[i][1], -sizes[i][0]))
    pos, atlases = [None] * len(sizes), []
    a = x = y = shelf = -1
    for i in order:
        w, h = sizes[i]
        if a < 0 or y + h > max_side:
            a, x, y, shelf = a + 1, 0, 0, 0
            atlases.append([0, 0])
        if x + w > max_side:
            x, y, shelf = 0, y + shelf + PAD, 0
        pos[i] = (a, x, y)
        x += w + PAD
        shelf = max(shelf, h)
        atlases[a][0] = max(atlases[a][0], x - PAD)     # 末尾那个间隔不算在图集里
        atlases[a][1] = max(atlases[a][1], y + shelf)
    return pos, atlases


def b64(fmt, values):
    return base64.b64encode(struct.pack('<' + fmt * len(values), *values)).decode('ascii')


def write_pack(name, items):
    """一组裁片 → 图集 + 列数据；返回 (数据字典, 图集总字节数)。

    每个裁片在图集里只存墨迹范围的紧凑图，另记它在完整纸片框里的偏移（OX / OY）与框的大小（BW / BH）。
    其余各列：文字序号、类别、样式、所在图集与位置、字号、基线、大写字高 / em 框上沿、x 字高 / em 框下沿、配色、来源。"""
    texts, text_idx, ti = [], {}, []
    for it in items:
        t = it['r']['t']
        if t not in text_idx:
            text_idx[t] = len(texts)
            texts.append(t)
        ti.append(text_idx[t])
    images = [it['img'] for it in items]
    pos, atlases = shelf_pack([(im.shape[1], im.shape[0]) for im in images], 4096)
    atlas_js, total = [], 0
    for a, (aw, ah) in enumerate(atlases):
        canvas = np.zeros((ah, aw), np.uint8)
        for i, im in enumerate(images):
            if pos[i][0] != a:
                continue
            n = items[i]['levels'] - 1                    # 墨量量化成 levels 级：级数少的（生僻字）文件更小
            q = np.minimum((im.astype(np.int32) * n + 127) // 255, n).astype(np.uint8) * (255 // n)
            canvas[pos[i][2]:pos[i][2] + q.shape[0], pos[i][1]:pos[i][1] + q.shape[1]] = q
        buf = io.BytesIO()
        Image.fromarray(canvas, 'L').save(buf, format='WEBP', lossless=True, method=6)
        data = buf.getvalue()
        total += len(data)
        atlas_js.append({'w': aw, 'h': ah, 'data': base64.b64encode(data).decode('ascii')})
        log(f'[pack] {name} 图集 {a + 1}/{len(atlases)} {aw}x{ah} → {len(data) // 1024} KB')
    col = lambda key: [it['m'][key] for it in items]
    u8 = lambda vals: b64('B', [min(255, max(0, round(v))) for v in vals])
    cols = {
        'T': b64('I', ti),
        'K': b64('B', [KIND_ID[it['r']['k']] for it in items]),
        'S': b64('B', [it['si'] for it in items]),
        'A': b64('B', [p[0] for p in pos]),
        'X': b64('H', [p[1] for p in pos]),
        'Y': b64('H', [p[2] for p in pos]),
        'W': b64('H', [im.shape[1] for im in images]),
        'H': b64('B', [im.shape[0] for im in images]),
        'BW': b64('H', col('bw')),
        'BH': u8(col('bh')),
        'OX': u8(col('ox')),
        'OY': u8(col('oy')),
        'F': u8(col('fs')),
        'B': u8(col('base')),
        'C': u8([it['m']['cap'] if it['m']['cap'] is not None else it['r'].get('hAsc') or 0 for it in items]),
        'Z': u8([it['m']['xh'] if it['m']['xh'] is not None else it['r'].get('hDesc') or 0 for it in items]),
        'O': b64('B', [it['color'] for it in items]),
        'R': b64('B', [it['src'] for it in items]),
    }
    return {'n': len(items), 'texts': '\n'.join(texts), 'cols': cols, 'atlases': atlas_js}, total


def cmd_pack(work, out_dir):
    vocab = json.loads(work.sub('vocab.json').read_text(encoding='utf-8'))
    titles = source_titles(work)
    recs, dropped0 = load_clips(work)
    if not recs:
        raise SystemExit('clips/ 下没有裁片，先运行 ransom_print.py 与 ransom_build.py crops')
    recs, cap_of, dropped1 = prune(recs, vocab, vocab['order'])
    clips_dir = work.sub('clips')

    # ---- 样式、来源、配色表（两个包共用） ----
    palette = build_palette(recs)
    pal_rgb = [[v * 17 for v in c] for c in palette]
    styles, style_idx, sources, src_idx = [], {}, [], {}
    for r in recs:
        key = (r['font'], r['bold'], r['italic'], r['colored'], r['kind'])
        if key not in style_idx:
            style_idx[key] = len(styles)
            styles.append({'font': r['font'], 'bold': r['bold'], 'italic': r['italic'], 'colored': r['colored'], 'kind': r['kind']})
        if r['src'] not in src_idx:
            src_idx[r['src']] = len(sources)
            sources.append({'id': r['src'], 'kind': r['kind'], 'title': titles.get(r['src'], r['src']), 'urls': []})
    url_seen = set()
    for r in recs:
        u = (src_idx[r['src']], r['url'])
        if u not in url_seen:
            url_seen.add(u)
            sources[u[0]]['urls'].append(r['url'])

    def near(c):
        q = tuple(v >> 4 for v in c)
        return min(range(len(palette)), key=lambda i: sum((a - b) ** 2 for a, b in zip(palette[i], q)))

    # ---- 逐个裁片：定字号与级数、缩小、裁到墨迹范围 ----
    items, skipped = [], 0
    for r in recs:
        ink_i, bg_i = near(r['ink']), near(r['bg'])
        if not readable_pair(pal_rgb[bg_i], pal_rgb[ink_i], letter=(r['k'] == 'l')):
            skipped += 1
            continue
        cap = cap_of.get(id(r), 0)
        target, levels = spec_of(r['k'], cap)
        img = np.asarray(Image.open(clips_dir / r['img']).convert('L'))
        prep = prepare(img, r, target)
        if prep is None:
            skipped += 1
            continue
        img, m = prep
        items.append({'r': r, 'img': img, 'm': m, 'levels': levels, 'cap': cap,
                      'si': style_idx[(r['font'], r['bold'], r['italic'], r['colored'], r['kind'])],
                      'src': src_idx[r['src']], 'color': (ink_i << 4) | bg_i})
    is_ext = lambda it: (it['r']['k'] == 'hc' and it['cap'] <= EXT_CAP) or (it['r']['k'] == 'ew' and it['cap'] <= 1)
    core = [it for it in items if not is_ext(it)]
    ext = [it for it in items if is_ext(it)]
    log(f'[pack] 裁片 {len(items)}（去重 {dropped0["dup"]}，配色过滤 {dropped0["unreadable"]}，按名额裁掉 {dropped1}，无法处理 {skipped}）→ 核心 {len(core)}，扩展 {len(ext)}')

    # ---- 两个包各自成图集、写成 JS ----
    out_dir.mkdir(parents=True, exist_ok=True)
    note = '/* 自动生成：scripts/ransom_build.py pack —— 请勿手改。素材均为真实报纸版面与网页上的词 / 字截图，来源见 sources。 */\n'
    sizes = {}
    t0 = time.time()
    pack, _ = write_pack('core', core)
    js = note + 'window.RANSOM_DATA = ' + json.dumps({**pack, 'v': 1, 'styles': styles, 'palette': pal_rgb,
                                                     'sources': sources, 'ext': len(ext)}, ensure_ascii=False, separators=(',', ':')) + ';\n'
    path = out_dir / 'ransom-data.js'
    path.write_text(js, encoding='utf-8', newline='\n')
    sizes['ransom-data.js'] = path.stat().st_size
    if ext:
        pack, _ = write_pack('ext', ext)
        js = note + 'window.RANSOM_DATA_EXT = ' + json.dumps(pack, ensure_ascii=False, separators=(',', ':')) + ';\n'
        path = out_dir / 'ransom-data-ext.js'
        path.write_text(js, encoding='utf-8', newline='\n')
        sizes['ransom-data-ext.js'] = path.stat().st_size
    elif (out_dir / 'ransom-data-ext.js').exists():
        (out_dir / 'ransom-data-ext.js').unlink()
    log(f'[pack] 编码 {time.time() - t0:.1f}s')
    for name, n in sizes.items():
        log(f'[pack] {name} {n // 1024} KB')
    report(items, styles, work.sub('report.txt'))


def source_titles(work):
    """来源 id → 标题：采集脚本在工作目录里留了一份 sources.json；纸质来源的标题写在这里。"""
    titles = {
        'rmrb': '人民日报（电子版印刷版面）',
        'scotus': 'U.S. Supreme Court Slip Opinions（印刷版面）',
        'print': '印刷版面',
    }
    path = work.sub('sources.json')
    if path.exists():
        titles.update({k: v['title'] for k, v in json.loads(path.read_text(encoding='utf-8')).items()})
    return titles


def report(items, styles, path):
    """统计各类别数量、每套字体的裁片数，以及常用词的多样式覆盖情况。"""
    by_kind, by_style = collections.Counter(it['r']['k'] for it in items), collections.Counter()
    for it in items:
        by_style[(it['r']['font'], it['r']['bold'], it['r']['colored'], it['r']['kind'])] += 1
    words = collections.defaultdict(set)
    for it in items:
        if it['r']['k'] in ('hc', 'hw', 'ew', 'fw', 'f'):
            words[(it['r']['k'], it['r']['t'].lower())].add((it['r']['font'], it['r']['bold'], it['r']['italic'], it['r']['colored']))
    cover = collections.defaultdict(collections.Counter)
    for (k, _), sts in words.items():
        cover[k][min(len(sts), 6)] += 1
    lines = [f'裁片总数 {len(items)}', '按类别：' + ', '.join(f'{k} {n}' for k, n in sorted(by_kind.items())), '', '按字体：']
    for (font, bold, colored, kind), n in sorted(by_style.items(), key=lambda kv: -kv[1]):
        lines.append(f'  {font}{" 粗" if bold else ""}{" 彩" if colored else ""} [{kind}] {n}')
    lines += ['', '同一样式数的词数（≥6 记 6）：']
    for k in sorted(cover):
        lines.append(f'  {k}：' + '，'.join(f'{n} 种 {c}' for n, c in sorted(cover[k].items())))
    path.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    log('[pack] 统计 → ' + str(path))


def main():
    ap = argparse.ArgumentParser(description='拼贴匿名信素材构建')
    ap.add_argument('cmd', choices=['crops', 'pack'])
    ap.add_argument('work')
    ap.add_argument('--out-dir', default=str(REPO / 'js'))
    args = ap.parse_args()
    if '..' in Path(args.work).parts:
        ap.error('工作目录不能包含 ..')
    work = Work(args.work)
    if args.cmd == 'crops':
        cmd_crops(work)
    else:
        cmd_pack(work, Path(args.out_dir))


if __name__ == '__main__':
    main()
