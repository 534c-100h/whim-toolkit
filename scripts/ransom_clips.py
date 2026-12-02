"""拼贴匿名信素材的裁片公共处理。

一张截图（或印刷版渲染图）加上方框， → 规范化的「墨量图」裁片：
每个像素只记它落在「纸色 → 墨色」直线上的位置（0 纸，255 全墨），纸色与墨色另记。
这样不同来源的裁片格式统一、体积小，排版时再按需要给纸面加纹理。
"""
import numpy as np
from scipy import ndimage

INK_MIN = 0.12          # 墨量低于此值视为纸面


def _srgb_lum(rgb):
    """sRGB (0..255) → WCAG 相对亮度 (0..1)。"""
    def ch(v):
        x = max(0.0, min(1.0, float(v) / 255.0))
        return x / 12.92 if x <= 0.03928 else ((x + 0.055) / 1.055) ** 2.4
    return 0.2126 * ch(rgb[0]) + 0.7152 * ch(rgb[1]) + 0.0722 * ch(rgb[2])


def readable_pair(bg, ink, letter=False):
    """背景与墨色是否足够清晰易读。

    拒绝低对比度（白底浅灰字、暗底暗字等）与红/橙红底配深色字（红底黑字在混排时极难辨认）；
    单个字母裁片还会拼在同一词内部，额外拒绝深饱和彩色底块，避免打断单词阅读。"""
    lb, li = _srgb_lum(bg), _srgb_lum(ink)
    contrast = (max(lb, li) + 0.05) / (min(lb, li) + 0.05)
    if contrast < (5.0 if letter else 4.2):
        return False
    r, g, b = float(bg[0]), float(bg[1]), float(bg[2])
    if r - max(g, b) > 45 and li < 0.25:
        return False
    if letter and (max(r, g, b) - min(r, g, b) > 45) and lb < 0.72:
        return False
    return True


def rgb_to_level(rgb):
    """RGB 像素 → (墨量 float32 图, 纸色, 墨色)。
    只接受「单色字印在素色纸上」且对比度清晰的图块：纸面花杂、墨色说不清、红底黑字或根本没字的返回 None。"""
    f = rgb.astype(np.float32)
    h, w, _ = f.shape
    ring = max(1, min(2, h // 4, w // 4))
    border = np.concatenate([f[:ring].reshape(-1, 3), f[-ring:].reshape(-1, 3), f[:, :ring].reshape(-1, 3), f[:, -ring:].reshape(-1, 3)])
    bg = np.median(border, axis=0)
    dist = np.sqrt(((f - bg) ** 2).sum(axis=2))
    if dist.max() < 45:
        return None
    ink = f[dist >= 0.55 * dist.max()].mean(axis=0)
    if not readable_pair(bg, ink):
        return None
    u = ink - bg
    den = float((u * u).sum())
    if den < 400:
        return None
    level = np.clip(((f - bg) @ u) / den, 0, 1)
    # 离「纸色 → 墨色」直线太远的像素（彩色杂色、照片）当作纸面
    resid = np.sqrt(((f - (bg + level[..., None] * u)) ** 2).sum(axis=2))
    level[resid > 70] = 0
    paper = f[level < 0.08]
    # 纸面至少要占一小块（用来认纸色），且颜色得基本一致：花杂的多半是图片或渐变底
    if len(paper) < 0.15 * h * w or paper.std(axis=0).max() > 14:
        return None
    return level, bg, ink


def sane(img, meta, text, fs, kind):
    """裁片的形状得像个字 / 词：墨迹要落在基线上下的字框里，大小与字号相符——
    既不是实心块或几乎空白，也不是错位截到的横线、别的字的碎片。"""
    l, t, r, b = meta['inkbox']
    base = meta['base']
    ink = int((img > 30).sum())
    n = max(1, len(text))
    han = any('\u4e00' <= ch <= '\u9fff' for ch in text)
    if kind == 'p':                               # 标点本身就很矮很细，只要求有墨且落在字框里；大块的实心则是光标条之类的东西
        block = b - t >= 0.35 * fs and r - l >= 0.12 * fs and ink > 0.6 * (b - t) * (r - l)
        return (not block) and ink >= 4 and r - l <= 1.3 * fs and b - t <= 1.3 * fs and t >= base - 1.1 * fs and b <= base + 0.3 * fs
    if han:
        return (t >= base - 0.95 * fs and b <= base + 0.2 * fs and b - t >= 0.04 * fs and r - l <= 1.08 * fs * n
                and 0.004 * fs * fs * n <= ink <= 0.45 * fs * fs * n)
    return t >= base - 1.05 * fs and b <= base + 0.28 * fs and 0.26 * fs <= b - t <= 1.2 * fs and ink >= 6


def cut(rgb, base, fs, han, trim='lrtb', keep=None, inner=None, zones=None, band=None):
    """把一块图裁成紧贴墨迹的裁片。

    rgb   HxWx3 uint8 图块（方框四周留了一两像素的边）
    base  基线 y（图块坐标，px）
    fs    字号（px）
    han   是否汉字：是则裁片至少盖住整个 em 框
    trim  哪几条边上的墨迹算作旁边的东西：'lr' 只管左右，'lrtb' 四边都管（四周留白足够时用）
    keep  (x0, x1)：只保留这个横向范围内的墨迹，范围外的当作旁边的东西
    inner (x0, x1)：字框在图块里的横向范围。给了它，碰到图块左右边缘的墨迹改按「大半落在字框里」判断——
          字距很紧或字母左右留白很小时，自己的笔画也会顶到边，不能一刀切
    zones [(x0, x1, y0, y1)]：清理区（图块坐标，px）。整块完全落在清理区里的墨迹不属于本片，去掉；
          跨出清理区的一律保留——印刷版里悬挂进本片范围的邻字标点靠这个剔掉
    band  (y0, y1)：纵向保留范围（图块坐标，px）。给了它，上下两端伸出这个范围的墨迹块都不属于本片——
          用来把合排在同一格里的另一半标点剔掉（贴基线的句号只留基线附近那块，靠上的引号只留上面那块）
    返回 (墨量 uint8 图, 元数据) 或 None。
    """
    res = rgb_to_level(rgb)
    if res is None:
        return None
    level, bg, ink = res
    if keep is not None:
        level[:, :max(0, keep[0])] = 0
        level[:, keep[1]:] = 0
    h, w = level.shape
    mask = level > INK_MIN
    lab, n = ndimage.label(mask, structure=np.ones((3, 3)))
    if n == 0 or n > 400:
        return None
    drop = np.zeros(n + 1, bool)             # 要去掉的墨迹块编号
    for za, zb, yc, yd in zones or ():
        win = lab[max(0, yc):max(0, yd), max(0, za):max(0, zb)]
        for c in np.unique(win):
            if c and (lab == c).sum() == (win == c).sum():
                drop[c] = True
    if band is not None:
        objs = ndimage.find_objects(lab)
        for c, sl in enumerate(objs, start=1):
            if sl is None:
                continue
            if sl[0].start < band[0] or sl[0].stop > band[1]:
                drop[c] = True
    if drop.any():
        mask[drop[lab]] = False
        lab, n = ndimage.label(mask, structure=np.ones((3, 3)))     # 去掉几块后重新编号
        if n == 0:
            return None
    # 碰到左右边缘的墨迹属于旁边的字；字距很紧或字母左右留白很小时，自己的笔画也会顶到边——
    # 给了字框范围（inner）时，大半落在字框里的就留着。碰到上下边缘的则一律算邻行的，不留
    touch = np.unique(np.concatenate([lab[:, 0], lab[:, -1]]))
    touch = touch[touch > 0]
    if len(touch) and inner is not None:
        a, b = max(0, inner[0]), min(w, inner[1])
        touch = np.array([c for c in touch if (lab[:, a:b] == c).sum() < 0.6 * (lab == c).sum()], dtype=touch.dtype)
    tb = [lab[0, :]] if 't' in trim else []
    if 'b' in trim:
        tb.append(lab[-1, :])
    if tb:
        touch = np.union1d(touch, np.unique(np.concatenate(tb)))
    if len(touch):
        gone = np.isin(lab, touch)
        # 去掉的若是大半个字，说明是自己的笔画顶到了边（字距行距特别紧），那就只按左右边缘算
        if gone.sum() > 0.35 * mask.sum() and trim != 'lr':
            return cut(rgb, base, fs, han, trim='lr', inner=inner)
        mask[gone] = False
    sizes = ndimage.sum(mask, lab, range(1, n + 1))
    specks = np.nonzero(sizes < 2)[0] + 1
    if len(specks):
        mask[np.isin(lab, specks)] = False
    ys, xs = np.nonzero(mask)
    if len(ys) < 3:
        return None
    x0, x1, y0, y1 = int(xs.min()), int(xs.max()) + 1, int(ys.min()), int(ys.max()) + 1
    mx = max(2, round(fs * 0.06))
    my = max(2, round(fs * 0.07))
    X0, X1 = max(0, x0 - mx), min(w, x1 + mx)
    Y0, Y1 = max(0, y0 - my), min(h, y1 + my)
    if han:
        Y0 = max(0, min(Y0, round(base - fs * 0.88) - my))
        Y1 = min(h, max(Y1, round(base + fs * 0.14) + my))
    if X1 - X0 < 3 or Y1 - Y0 < 3 or X1 - X0 >= w or Y1 - Y0 >= h:
        return None
    keep = np.zeros_like(mask)
    keep[Y0:Y1, X0:X1] = mask[Y0:Y1, X0:X1]
    out = np.zeros((h, w), np.float32)
    out[keep] = level[keep]
    img = np.round(out[Y0:Y1, X0:X1] * 255).astype(np.uint8)
    meta = {
        'w': X1 - X0, 'h': Y1 - Y0, 'fs': round(fs, 2), 'base': round(base - Y0, 2),
        'inkbox': [x0 - X0, y0 - Y0, x1 - X0, y1 - Y0],
        'bg': [int(round(v)) for v in bg], 'ink': [int(round(v)) for v in ink],
    }
    return img, meta
