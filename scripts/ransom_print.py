#!/usr/bin/env python3
"""纸质素材：从《人民日报》电子版的印刷版 PDF 里逐字裁取词 / 字。

电子版每版提供一个印刷用的矢量 PDF，文字带有精确的字框与基线，内嵌方正报宋 / 黑体 / 楷体 / 大黑
等报纸印刷字体——渲染出来就是报纸版面的样子，裁下的每个字都是真实印刷页面上的字。

  python scripts/ransom_print.py <工作目录> [--dates 20250107,…] [--pages 2,3,…] [--limit 版数]

流程：按日期与版号取版面页 → 找到该版 PDF 并缓存到 <工作目录>/pdf → 解析文字 → 按 vocab.json 的
常用度配额挑词 / 字 → 逐个渲染裁片写入 <工作目录>/clips/print/ 与 clips/print.jsonl。
依赖：PyMuPDF、numpy、scipy、Pillow；中文分词调用 Node 内置的 Intl.Segmenter。
"""
import argparse
import json
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))   # 供 python -I 模式找到同目录的 ransom_clips
import fitz
import numpy as np
from PIL import Image

from ransom_clips import cut, sane

HOSTS = {'paper.people.com.cn', 'www.supremecourt.gov'}
ROOT = 'https://paper.people.com.cn/rmrb/pc'
SCOTUS_INDEX = 'https://www.supremecourt.gov/opinions/slipopinion/24'
UA = 'WhimToolkit-ransom-corpus/1.0 (personal static site project; contact: github.com/SL_0x100)'
DEFAULT_DATES = ['20250107', '20250218', '20250325', '20250422', '20250527', '20250617',
                 '20250916', '20251021', '20251118', '20251216', '20260113', '20260310']
DEFAULT_PAGES = list(range(2, 21))
# 纸质字体的取舍与网页采集共用一套思路：常用字的几个名额按下面的优先顺序分给字形各异的常规体，
# 大黑标题字等只作附加变体；常用字的另外几种样式留给网页字体去补，同一个字就既有报纸印刷体也有网页字体
PRINT_ORDER = ['方正报宋', '方正楷体', '方正黑体']
PRINT_CAPS = {                                          # 每类词按常用度名次最多占几种常规体
    'hc': [[500, 3], [1400, 2], [4500, 1]],             # 单字：[名次上限, 最多几种字体]
    'hw': [[200, 2], [1500, 1]],
    'ew': [[400, 1], [1000, 1]],
}
EXTRA_MAX = 1           # 每个词另收的附加变体（不在优先表里的字体）上限
EARLY_STOP = 3          # 连续这么多版几乎收不到新词就停

HAN = re.compile(r'[\u4e00-\u9fff]')
CJK_RUN = re.compile(r'[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff01-\uff60]+')
LATIN_WORD = re.compile(r"[A-Za-z0-9]+(?:['\u2019][A-Za-z0-9]+)*")
LATIN_ONLY = re.compile(r"[A-Za-z]+(?:['\u2019][A-Za-z]+)*")
PUNCT_OK = set('.,!?;:\'"“”‘’()[]{}-–—…$%&#@+*/\\=<>_|~^，。、；：？！“”‘’（）《》〈〉【】「」『』〔〕…～·')
FONT_NAMES = [  # PDF 内嵌字体名前缀 → 样式名
    ('FZBSK', '方正报宋'), ('FZHTK', '方正黑体'), ('FZKTK', '方正楷体'), ('FZDHTK', '方正大黑'), ('FZY4K', '方正艺黑'),
    ('NEU-B3', '报版衬线'), ('NEU-F2', '报版衬线'), ('NEU-FZ', '报版衬线'), ('NEU-BZ', '报版符号'),
    ('CenturyExpanded', 'Century Expanded'), ('Century-Bold', 'Century Expanded'),
]
SEGMENT_JS = (
    "const seg=new Intl.Segmenter('zh',{granularity:'word'});let s='';"
    "process.stdin.setEncoding('utf8').on('data',d=>s+=d).on('end',()=>{"
    "const a=JSON.parse(s);process.stdout.write(JSON.stringify(a.map(t=>Array.from(seg.segment(t),x=>[x.segment,x.isWordLike]))))})"
)


def log(msg):
    print(msg, flush=True)


# ---------- 路径：所有落盘文件都必须在工作目录之内 ----------
class Work:
    """工作目录；sub() 返回其下的路径，相对路径里不许出现 ..、盘符或绝对路径，规范化后须仍在工作目录内。"""

    def __init__(self, root):
        if '..' in Path(root).parts:
            raise ValueError('工作目录不能包含 ..')
        self.root = Path(root).resolve()

    def sub(self, rel):
        parts = Path(rel).parts
        if '..' in parts or Path(rel).is_absolute() or ':' in rel:
            raise ValueError('非法的相对路径：' + rel)
        path = self.root.joinpath(*parts).resolve()
        if self.root not in path.parents:
            raise ValueError('路径越出工作目录：' + rel)
        return path


# ---------- 下载：只认白名单站点，重定向后的地址同样要过白名单 ----------
def allowed(url):
    parts = urllib.parse.urlsplit(url)
    return parts.scheme == 'https' and parts.hostname in HOSTS


class SameHostRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not allowed(newurl):
            raise urllib.error.URLError('拒绝跳转到白名单以外的地址：' + newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


OPENER = urllib.request.build_opener(SameHostRedirect)


def fetch(url, dest=None):
    """GET 一个 URL；给了 dest（工作目录内的缓存文件，Path 对象）就直接读缓存，没有才下载。"""
    if not allowed(url):
        log(f'  跳过非白名单地址 {url}')
        return None
    if dest is not None and dest.exists() and dest.stat().st_size > 512:
        return dest.read_bytes()
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    try:
        data = OPENER.open(req, timeout=60).read()
    except Exception as e:      # noqa: BLE001  网络错误一律按「这版没有」处理
        log(f'  取不到 {url}：{e}')
        return None
    time.sleep(1.0)
    if dest is not None:
        dest.write_bytes(data)
    return data


# ---------- PDF 文字解析 ----------
def cap_of(caps, rank):
    for limit, n in caps:
        if rank < limit:
            return n
    return 0


def font_style(pdf_font, flags, color):
    """PDF 字体名（去掉子集前缀）→ (样式名, 粗体, 斜体, 彩色)；不认识的字体返回 None。"""
    name = pdf_font.split('+', 1)[-1]
    if 'SC-' in name or name.endswith('SC'):    # 小型大写字母不混作常规体
        return None
    style = next((label for prefix, label in FONT_NAMES if name.startswith(prefix)), None)
    if style is None:
        return None
    r, g, b = (color >> 16) & 255, (color >> 8) & 255, color & 255
    bold = bool(flags & 16) or ('Bold' in name)
    italic = bool(flags & 2) or ('Italic' in name) or ('Oblique' in name)
    return style, bold, italic, max(r, g, b) - min(r, g, b) > 70


def page_runs(page):
    """一版里的文字 → 若干「同字体、同字号、同颜色」的连续字串（只取左到右的横排）。"""
    runs = []
    for block in page.get_text('rawdict')['blocks']:
        if block['type'] != 0:
            continue
        for line in block['lines']:
            if line['dir'][0] < 0.9:
                continue
            cur = None
            for span in line['spans']:
                st = font_style(span['font'], span['flags'], span['color'])
                key = (span['font'], round(span['size'], 1), span['flags'], span['color'])
                for ch in span['chars']:
                    if st is None:
                        cur = None
                        continue
                    if cur is None or cur['key'] != key:
                        cur = {'key': key, 'size': span['size'], 'style': st, 'chars': []}
                        runs.append(cur)
                    cur['chars'].append((ch['c'], ch['bbox'], ch['origin']))
    return [r for r in runs if r['chars']]


def segment(texts):
    """批量调用 Node 的 Intl.Segmenter 给中文分词。"""
    if not texts:
        return []
    out = subprocess.run(['node', '-e', SEGMENT_JS], input=json.dumps(texts, ensure_ascii=False).encode('utf-8'),
                         capture_output=True, check=True).stdout
    return json.loads(out.decode('utf-8'))


def tokenize(text, cjk_segments):
    """一段文字 → [(词元, 起始下标)]；中文按分词器切词（非词片段按单字），西文按正则取词，标点各占一词元。"""
    def latin(a, b):
        pos = a
        for w in LATIN_WORD.finditer(text, a, b):
            for i in range(pos, w.start()):
                if not text[i].isspace():
                    toks.append((text[i], i))
            toks.append((w.group(0), w.start()))
            pos = w.end()
        for i in range(pos, b):
            if not text[i].isspace():
                toks.append((text[i], i))

    toks, pos, si = [], 0, 0
    for m in CJK_RUN.finditer(text):
        latin(pos, m.start())
        run = m.group(0)
        for seg, word_like in cjk_segments[si]:
            base = m.start() + run.index(seg)
            if word_like:
                toks.append((seg, base))
            else:
                toks.extend((ch, base + i) for i, ch in enumerate(seg))
        si += 1
        pos = m.end()
    latin(pos, len(text))
    return toks


def classify(t):
    if HAN.search(t):
        return 'hw' if len(t) > 1 else 'hc'
    if LATIN_ONLY.fullmatch(t):
        return 'ew'
    if re.fullmatch(r'\d', t):
        return 'd'
    return 'p'


def acceptable(t):
    return all(ch in PUNCT_OK or '\u4e00' <= ch <= '\u9fff' or ch.isascii() for ch in t)


class Need:
    """与网页采集相同的配额：同一个「词 × 样式」只收一份，越常用的词允许出现在越多套字体里。"""

    def __init__(self, vocab):
        def by_rank(pairs, caps):
            return {w: cap_of(caps, rank) for rank, (w, _) in enumerate(pairs)}

        self.cap = {
            'hc': by_rank(vocab['han'], PRINT_CAPS['hc']),
            'hw': by_rank(vocab['zhWords'], PRINT_CAPS['hw']),
            'ew': by_rank(vocab['enWords'], PRINT_CAPS['ew']),
            'd': {str(i): 1 for i in range(10)},
            'p': {ch: 1 for ch in PUNCT_OK},
        }
        self.styles = {}      # (类别, 文字) → 已收常规体数
        self.extras = {}      # (类别, 文字) → 已收附加变体数
        self.seen = set()     # (类别, 文字, 样式)
        self.failed = {}      # (类别, 文字, 样式) → 裁片失败次数；同一组合连败两次后不再尝试

    def take(self, kind, text, style, font):
        """某类的某个词在这种样式下是否还缺；要就登记。style 是完整样式（含粗斜彩），font 是基础字体名。"""
        if (kind, text, style) in self.seen or self.failed.get((kind, text, style), 0) >= 2:
            return False
        key = (kind, text)
        if kind in ('hc', 'hw', 'ew'):
            limit = self.cap.get(kind, {}).get(text, 0)
            if font in PRINT_ORDER:      # 常规体：按优先顺序占名额，但至少保证每一种收得到一种
                if limit == 0 or not (PRINT_ORDER.index(font) < limit or self.styles.get(key, 0) == 0):
                    return False
                self.styles[key] = self.styles.get(key, 0) + 1
            else:                        # 附加变体（大黑标题字等）：只给较常用的词
                if limit < 2 or self.extras.get(key, 0) >= EXTRA_MAX:
                    return False
                self.extras[key] = self.extras.get(key, 0) + 1
        self.seen.add((kind, text, style))
        return True

    def untake(self, kind, text, style, font):
        """裁片失败时撤销登记，留给后面同一「词 × 样式」的机会；并记一次失败。
        有的组合怎么裁都不成（照片说明压在渐变底色上等），而大版面上渲染一次要上百毫秒，连败两次就别再试了。"""
        key = (kind, text)
        if kind in ('hc', 'hw', 'ew'):
            if font in PRINT_ORDER:
                self.styles[key] = self.styles.get(key, 0) - 1
            else:
                self.extras[key] = self.extras.get(key, 0) - 1
        self.seen.discard((kind, text, style))
        self.failed[(kind, text, style)] = self.failed.get((kind, text, style), 0) + 1


TARGET_EM = {True: 38, False: 44}     # 小字、大标题各自统一到的 em 像素
# 报纸排版对标点做了挤压：贴基线的标点（，。）只占左半格，前引号常悬挂进前一个字的格子，
# 相邻的「，"」还会合排在同一格里（原点几乎重合）。所以标点不能按字框裁，得按「墨迹在格子里的哪一块」来裁。
# 各类标点的横向墨迹范围（相对原点，单位 em）与纵向范围（相对基线，向下为正）
INK_X = {'low': (0.0, 0.5), 'high': (0.0, 0.62), 'tall': (0.0, 1.0), 'char': (0.0, 1.0)}
INK_Y = {'low': (-0.5, 0.3), 'high': (-1.05, -0.42), 'tall': (-1.0, 0.3), 'char': (-1.0, 0.3)}
LOW_PUNCT, HIGH_PUNCT, TALL_PUNCT = '，。、；：', '“”‘’', '（）《》〈〉【】「」『』〔〕！？…—·'


def ink_class(ch):
    return 'low' if ch in LOW_PUNCT else 'high' if ch in HIGH_PUNCT else 'tall' if ch in TALL_PUNCT else 'char'


def page_lines(runs):
    """全页横排字符按基线分桶：{基线 y（取到 0.1pt）: [(x, 类别, 字号)]}，供查同一行上的邻字。"""
    out = {}
    for run in runs:
        for ch, _, origin in run['chars']:
            out.setdefault(round(origin[1], 1), []).append((origin[0], ink_class(ch), run['size']))
    return out


def piece_box(line, chars, a, b, size):
    """chars[a:b] 这段文字的裁片横向范围 (x0, x1)（页面坐标），以及「清理区」[(x0, x1, y0, y1)]：
    完全落在清理区里的整块墨迹不属于本片，要抹掉。line 是同一行上的全部字符（含其他字串里的）。"""
    base = chars[a][2][1]
    cls = lambda i: ink_class(chars[i][0])
    x0, x1 = chars[a][2][0] + INK_X[cls(a)][0] * size, chars[b - 1][2][0] + INK_X[cls(b - 1)][1] * size
    zones, band = [], None
    own = cls(a) if b - a == 1 else 'char'
    if own in ('low', 'high'):               # 合排的另一半（如句号上的引号、逗头上的引号）只留本段的墨迹块
        band = (base + INK_Y[own][0] * size, base + INK_Y[own][1] * size)
    elif own == 'tall':                      # 与全高标点合排的引号落在格子右上角
        zones.append((x1 - 0.55 * size, x1 + 0.2 * size, base - 1.05 * size, base - 0.42 * size))
    for x, c, s in line.get(round(base, 1), ()):
        if c == 'char':                      # 右边最近的字从哪儿开始，本片就不能压过去
            if chars[b - 1][2][0] + 0.2 * size < x < x1:
                x1 = max(x0 + 0.15 * size, x - 0.03 * size)
            continue
        zx0, zx1 = x + INK_X[c][0] * s, x + INK_X[c][1] * s       # 伸进本片范围的标点：按它的墨迹位置划清理区
        if zx1 <= x0 - 0.1 * size or zx0 >= x1 + 0.1 * size:
            continue
        y0, y1 = INK_Y[c]
        zones.append((zx0 - 0.06 * s, zx1 + 0.06 * s, base + y0 * s, base + y1 * s))
    return x0, x1, zones, band


def render(page, line, chars, start, end, size):
    """把 chars[start:end] 渲染成 RGB 图块；返回 (rgb, 基线 y, 字号 px, 清理区域, 纵向保留范围)。
    图块比字的墨迹范围四周各宽出 6% 字号；返回的坐标都已换算到图块像素。"""
    x0, x1, zones, band = piece_box(line, chars, start, end, size)
    y0 = min(c[1][1] for c in chars[start:end]) - size * 0.06
    y1 = max(c[1][3] for c in chars[start:end]) + size * 0.06
    left, right = x0 - size * 0.06, x1 + size * 0.06
    zoom = TARGET_EM[size < 30] / size             # 小字、中字、大标题各自统一到的 em 像素
    pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), clip=fitz.Rect(left, y0, right, y1), colorspace=fitz.csRGB, alpha=False)
    rgb = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n).copy()
    fs = size * zoom
    zx = [(round((za - left) * zoom), round((zb - left) * zoom), round((yc - y0) * zoom), round((yd - y0) * zoom)) for za, zb, yc, yd in zones]
    by = None if band is None else (round((band[0] - y0) * zoom), round((band[1] - y0) * zoom))
    return rgb, (chars[start][2][1] - y0) * zoom, fs, zx, by


def process_pdf(pdf_path, need, work, source, offset=0):
    """处理一版 PDF，裁片写进 clips/print/；返回裁片记录列表。offset 是此前已写出的裁片数，图片编号接着它往下编。"""
    out_dir = work.sub('clips/print')
    page = fitz.open(str(pdf_path))[0]
    runs = page_runs(page)
    texts = [''.join(c for c, _, _ in r['chars']) for r in runs]
    # 分词以「中文连续段」为单位（一段字串里夹着数字、空格时会被切成几段），整版批量送去分词再按段对回
    cjk_runs = [[m.group(0) for m in CJK_RUN.finditer(t)] for t in texts]
    flat = segment([t for lst in cjk_runs for t in lst])
    at = 0
    seg_lists = []
    for lst in cjk_runs:
        seg_lists.append(flat[at:at + len(lst)])
        at += len(lst)
    records = []
    lines = page_lines(runs)
    for text, run_segs, run in zip(texts, seg_lists, runs):
        style_name, bold, italic, colored = run['style']
        style = style_name + (' 粗' if bold else '') + (' 斜' if italic else '') + (' 彩' if colored else '')
        for tok_text, start in tokenize(text, run_segs):
            if not acceptable(tok_text):
                continue
            kind = classify(tok_text)
            if kind == 'p' and tok_text not in PUNCT_OK:
                continue
            key = tok_text.lower() if kind == 'ew' else tok_text
            pieces = []                 # (裁片文字, 起, 止, 类别)，字框取 run['chars'][起:止]
            if kind == 'hw':            # 多字词：整个词要一份，其中还缺的单字也各裁一份
                if need.take('hw', key, style, style_name):
                    pieces.append((tok_text, start, start + len(tok_text), 'hw'))
                for i, ch in enumerate(tok_text):
                    if need.take('hc', ch, style, style_name):
                        pieces.append((ch, start + i, start + i + 1, 'hc'))
            elif kind == 'p':
                if need.take('p', tok_text, style, style_name):
                    pieces.append((tok_text, start, start + len(tok_text), 'p'))
            elif need.take(kind, key, style, style_name):
                pieces.append((tok_text, start, start + len(tok_text), kind))
            for piece_text, a, b, piece_kind in pieces:
                han = bool(HAN.search(piece_text))
                rgb, base, fs, zones, band = render(page, lines, run['chars'], a, b, run['size'])
                res = cut(rgb, base, fs, han, trim='lrtb', zones=zones, band=band)
                if res is not None and not sane(res[0], res[1], piece_text, fs, piece_kind):
                    res = None
                if res is None:
                    need.untake(piece_kind, piece_text.lower() if piece_kind == 'ew' else piece_text, style, style_name)
                    continue
                img, meta = res
                idx = offset + len(records)     # 跨页连续编号：各页的图片不能互相覆盖
                Image.fromarray(img, 'L').save(work.sub(f'clips/print/{idx}.png'), optimize=True)
                cap = meta['base'] - meta['inkbox'][1] if piece_text.isupper() or piece_text.isdigit() else None
                records.append({
                    't': piece_text, 'k': piece_kind, 'style': style, 'font': style_name,
                    'bold': int(bold), 'italic': int(italic), 'colored': int(colored),
                    'src': source['id'], 'url': source['url'], 'page': source['title'], 'kind': 'print',
                    'img': f'print/{idx}.png', 'cap': cap, **meta,
                })
    return records


def process_en_pdf(pdf_path, vocab, seen, letter_cnt, work, source, offset=0, max_pages=14):
    """从英文印刷 PDF（如最高法院判决书）逐页裁取英文整词、词组、单个字母、数字与标点。"""
    doc = fitz.open(str(pdf_path))
    ew_caps = dict(vocab['enWords'])
    phrases = set(vocab.get('phrases', [])[:250])
    numbers = set(vocab.get('numbers', [])[:200])
    records = []
    for pno in range(min(len(doc), max_pages)):
        page = doc[pno]
        runs = page_runs(page)
        # 粗估当前页 Century Expanded 常规体的大写高与 x-height（相对字号比例）
        cap_ratios, xh_ratios = [], []
        for run in runs:
            sz = run['size']
            if sz < 8 or sz > 28:
                continue
            for ch, bbox, orig in run['chars']:
                h = orig[1] - bbox[1]
                if ch in 'HMTNEBDKPR' and 0.5 * sz < h < 0.9 * sz:
                    cap_ratios.append(h / sz)
                elif ch in 'xaeonrsvwz' and 0.3 * sz < h < 0.65 * sz:
                    xh_ratios.append(h / sz)
        cap_ratio = float(np.median(cap_ratios)) if cap_ratios else 0.70
        xh_ratio = float(np.median(xh_ratios)) if xh_ratios else 0.47

        for run in runs:
            style_name, bold, italic, colored = run['style']
            if style_name != 'Century Expanded':
                continue
            size = run['size']
            if size < 8.5 or size > 32:
                continue
            chars = run['chars']
            text = ''.join(c for c, _, _ in chars)
            style = style_name + (' 粗' if bold else '') + (' 斜' if italic else '') + (' 彩' if colored else '')
            regular = not (bold or italic or colored)
            toks = []
            pos = 0
            for m in LATIN_WORD.finditer(text):
                for i in range(pos, m.start()):
                    if not text[i].isspace():
                        toks.append((text[i], i, i + 1))
                toks.append((m.group(0), m.start(), m.end()))
                pos = m.end()
            for i in range(pos, len(text)):
                if not text[i].isspace():
                    toks.append((text[i], i, i + 1))

            def emit_span(piece_text, a, b, piece_kind):
                # 校验字符连续在同一行，不跨行或异常跳转
                base_y = chars[a][2][1]
                if any(abs(chars[k][2][1] - base_y) > 0.25 * size for k in range(a, b)):
                    return False
                bx0 = min(chars[k][1][0] for k in range(a, b))
                bx1 = max(chars[k][1][2] for k in range(a, b))
                by0 = min(chars[k][1][1] for k in range(a, b))
                by1 = max(chars[k][1][3] for k in range(a, b))
                if bx1 - bx0 < 0.8 or by1 - by0 < 0.8:
                    return False
                pad_x = size * (0.14 if piece_kind in ('ew', 'f', 'n') else 0.10)
                pad_y = size * 0.12
                left, right = bx0 - pad_x, bx1 + pad_x
                y0, y1 = by0 - pad_y, by1 + pad_y
                zoom = 34.0 / size
                pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), clip=fitz.Rect(left, y0, right, y1), colorspace=fitz.csRGB, alpha=False)
                rgb = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n).copy()
                fs = size * zoom
                base = (base_y - y0) * zoom
                inner = (round((bx0 - left) * zoom), round((bx1 - left) * zoom))
                res = cut(rgb, base, fs, False, trim='lrtb', inner=inner)
                if res is not None and not sane(res[0], res[1], piece_text, fs, piece_kind):
                    res = None
                if res is None:
                    return False
                img, meta = res
                idx = offset + len(records)
                Image.fromarray(img, 'L').save(work.sub(f'clips/print-en/{idx}.png'), optimize=True)
                records.append({
                    't': piece_text, 'k': piece_kind, 'style': style, 'font': style_name,
                    'bold': int(bold), 'italic': int(italic), 'colored': int(colored),
                    'src': source['id'], 'url': source['url'], 'page': source['title'], 'kind': 'print',
                    'img': f'print-en/{idx}.png',
                    'cap': round(fs * cap_ratio, 2), 'xh': round(fs * xh_ratio, 2),
                    'hAsc': None, 'hDesc': None, **meta,
                })
                return True

            for ti, (tok_text, a, b) in enumerate(toks):
                if not acceptable(tok_text):
                    continue
                if LATIN_ONLY.fullmatch(tok_text):
                    low = tok_text.lower()
                    cap = ew_caps.get(low, 0)
                    # 常规体收所有在词表里的英文词；斜体 / 粗体只给较常用的词作附加样式
                    want_word = cap > 0 and (regular or cap >= 3)
                    wkey = ('ew', low, style)
                    if want_word and wkey not in seen:
                        if emit_span(low, a, b, 'ew'):
                            seen.add(wkey)
                    # 单个字母裁片：在常规体里各收 2 份（A-Z, a-z）
                    if regular:
                        for i in range(a, b):
                            ch = chars[i][0]
                            if ch.isascii() and ch.isalpha() and letter_cnt.get(ch, 0) < 2:
                                # 跳过可能和邻字母紧贴连字（fi/fl/ff）的位置
                                if ch in 'fil' and ((i > a and chars[i - 1][0] == 'f') or (i + 1 < b and chars[i + 1][0] in 'fil')):
                                    continue
                                if emit_span(ch, i, i + 1, 'l'):
                                    letter_cnt[ch] = letter_cnt.get(ch, 0) + 1
                    # 英文 2–3 词词组（同一字串内用单个空格隔开）
                    if regular and ti + 1 < len(toks):
                        t2, a2, b2 = toks[ti + 1]
                        if LATIN_ONLY.fullmatch(t2) and text[b:a2] == ' ':
                            two = low + ' ' + t2.lower()
                            if two in phrases and ('f', two, style) not in seen:
                                if emit_span(two, a, b2, 'f'):
                                    seen.add(('f', two, style))
                            if ti + 2 < len(toks):
                                t3, a3, b3 = toks[ti + 2]
                                if LATIN_ONLY.fullmatch(t3) and text[b2:a3] == ' ':
                                    three = two + ' ' + t3.lower()
                                    if three in phrases and ('f', three, style) not in seen:
                                        if emit_span(three, a, b3, 'f'):
                                            seen.add(('f', three, style))
                elif regular and re.fullmatch(r'\d', tok_text):
                    dkey = ('d', tok_text, style)
                    if dkey not in seen and emit_span(tok_text, a, b, 'd'):
                        seen.add(dkey)
                elif regular and re.fullmatch(r'\d{2,6}', tok_text) and tok_text in numbers:
                    nkey = ('n', tok_text, style)
                    if nkey not in seen and emit_span(tok_text, a, b, 'n'):
                        seen.add(nkey)
                elif regular and len(tok_text) == 1 and tok_text in PUNCT_OK and tok_text.isascii():
                    pkey = ('p', tok_text, style)
                    if pkey not in seen and emit_span(tok_text, a, b, 'p'):
                        seen.add(pkey)
    doc.close()
    return records


def run_scotus(work, vocab, limit):
    """下载并处理美国最高法院公开印刷版判决书 PDF（Century Expanded 活字印刷字体）→ clips/print-en.jsonl。"""
    work.sub('pdf-en').mkdir(parents=True, exist_ok=True)
    out_dir = work.sub('clips/print-en')
    out_dir.mkdir(parents=True, exist_ok=True)
    for old in out_dir.glob('*.png'):
        old.unlink()
    html = fetch(SCOTUS_INDEX, work.sub('pdf-en/index.html'))
    if not html:
        raise SystemExit('无法获取 Supreme Court 判决书列表页')
    rels = []
    for m in re.finditer(r'/opinions/24pdf/([0-9a-zA-Z_-]+\.pdf)', html.decode('utf-8', 'replace')):
        if m.group(0) not in rels:
            rels.append(m.group(0))
    all_records, seen, letter_cnt, quiet = [], set(), {}, 0
    for rel in rels[:min(limit, 24)]:
        stem = Path(rel).name
        url = 'https://www.supremecourt.gov' + rel
        pdf_path = work.sub(f'pdf-en/{stem}')
        if not fetch(url, pdf_path):
            continue
        source = {'id': 'scotus', 'url': url, 'title': f'U.S. Supreme Court Slip Opinion {stem[:-4]}'}
        t0 = time.time()
        try:
            recs = process_en_pdf(pdf_path, vocab, seen, letter_cnt, work, source, len(all_records))
        except Exception as e:      # noqa: BLE001
            log(f'[print-en] {stem} 处理失败：{e}')
            continue
        all_records.extend(recs)
        log(f'[print-en] {stem} 裁出 {len(recs)}（累计 {len(all_records)}，字母 {len(letter_cnt)}/52） {time.time() - t0:.1f}s')
        quiet = quiet + 1 if len(recs) < 12 else 0
        if quiet >= EARLY_STOP:
            break
    jsonl = work.sub('clips/print-en.jsonl')
    jsonl.write_text(''.join(json.dumps(r, ensure_ascii=False) + '\n' for r in all_records), encoding='utf-8')
    log(f'共 {len(all_records)} 个英文印刷裁片 → {jsonl}')


def parse_args():
    ap = argparse.ArgumentParser(description='从人民日报与美国最高法院印刷版 PDF 裁取拼贴素材')
    ap.add_argument('work')
    ap.add_argument('--source', choices=['rmrb', 'scotus', 'all'], default='rmrb', help='印刷来源：rmrb（人民日报）/ scotus（英文判决书）/ all')
    ap.add_argument('--dates', default=','.join(DEFAULT_DATES), help='日期，形如 20250107')
    ap.add_argument('--pages', default=','.join(map(str, DEFAULT_PAGES)), help='版号，如 2,3,4')
    ap.add_argument('--limit', type=int, default=10 ** 6, help='最多处理多少版 / 多少份 PDF')
    args = ap.parse_args()
    dates = args.dates.split(',')
    pages = [int(p) for p in args.pages.split(',')]
    if not all(re.fullmatch(r'\d{8}', d) for d in dates) or not all(1 <= p <= 48 for p in pages):
        ap.error('--dates 须为 8 位日期，--pages 须为 1–48 的版号')
    args.dates, args.pages = dates, pages          # 落盘文件名只由这些校验过的数字构成
    return args


def main():
    args = parse_args()
    try:
        work = Work(args.work)
    except ValueError as e:
        raise SystemExit(str(e))
    vocab = json.loads(work.sub('vocab.json').read_text(encoding='utf-8'))
    if 'han' not in vocab:
        raise SystemExit('vocab.json 需由 ransom_capture.mjs vocab 生成')
    if args.source in ('scotus', 'all'):
        run_scotus(work, vocab, args.limit if args.limit < 10 ** 6 else 18)
    if args.source not in ('rmrb', 'all'):
        return
    work.sub('pdf').mkdir(parents=True, exist_ok=True)
    out_dir = work.sub('clips/print')
    out_dir.mkdir(parents=True, exist_ok=True)
    for old in out_dir.glob('*.png'):
        old.unlink()
    need = Need(vocab)

    all_records, quiet, done, stop = [], 0, 0, False
    for date in args.dates:
        if stop:
            break
        for page_no in args.pages:
            if done >= args.limit or stop:
                stop = True
                break
            stem = f'{date}-{page_no:02d}'       # 只含校验过的数字
            layout = f'{ROOT}/layout/{date[:6]}/{date[6:]}/node_{page_no:02d}.html'    # …/layout/202501/07/node_02.html
            html = fetch(layout, work.sub(f'pdf/{stem}.html'))
            if not html:
                continue
            m = re.search(r'href="([^"]+\.pdf)"', html.decode('utf-8', 'replace'))
            if not m:
                continue
            pdf_path = work.sub(f'pdf/{stem}.pdf')
            if not fetch(urllib.parse.urljoin(layout, m.group(1)), pdf_path):
                continue
            done += 1
            source = {'id': 'rmrb', 'url': layout, 'title': f'人民日报 {date[:4]}-{date[4:6]}-{date[6:]} 第{page_no:02d}版'}
            t0 = time.time()
            try:
                recs = process_pdf(pdf_path, need, work, source, len(all_records))
            except Exception as e:      # noqa: BLE001
                log(f'[print] {stem} 处理失败：{e}')
                continue
            all_records.extend(recs)
            log(f'[print] {stem} 裁出 {len(recs)}（累计 {len(all_records)}） {time.time() - t0:.1f}s')
            quiet = quiet + 1 if len(recs) < 10 else 0
            if quiet >= EARLY_STOP:
                stop = True
    jsonl = work.sub('clips/print.jsonl')
    jsonl.write_text(''.join(json.dumps(r, ensure_ascii=False) + '\n' for r in all_records), encoding='utf-8')
    log(f'共 {len(all_records)} 个印刷裁片 → {jsonl}')


if __name__ == '__main__':
    main()
