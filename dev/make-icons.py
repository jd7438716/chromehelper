"""生成扩展图标。

用法（仓库根目录）：
    python dev/make-icons.py                 # 默认变体 bubble → icons/
    python dev/make-icons.py --variant pinwheel --out .research/icon-pinwheel
    python dev/make-icons.py --preview .research/icon-preview

设计说明：
  风车（Chrome 那种圆盘+叶片）容易和浏览器图标撞脸，所以主体做成「圆角气泡 + 明显的尾巴」——
  尾巴就是"把手"，一眼能看出是对话/操作的助手，而不是一个风车盘。
"""

import argparse
import os

from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

BG = (17, 18, 24)             # #111218 深底
ACCENT = (77, 107, 254)       # #4d6bfe（与 sidepanel.css 一致）
ACCENT_2 = (94, 123, 255)
WHITE = (246, 248, 255)


def _rrect(d, box, radius, fill):
    d.rounded_rectangle(box, radius=radius, fill=fill)


def _bubble(size):
    """气泡 + 尾巴（把手）。尺寸越小，细节越少。"""
    s = size
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # 外底：圆角方块，内缩一点，避免系统圆角遮罩白边
    inset = round(s * 0.045)
    _rrect(d, (inset, inset, s - inset, s - inset), round(s * 0.22), BG)

    # 气泡主体（略微上移，给尾巴留空间）
    x0, y0 = round(s * 0.15), round(s * 0.16)
    x1, y1 = round(s * 0.85), round(s * 0.66)
    _rrect(d, (x0, y0, x1, y1), round(s * 0.14), ACCENT)

    # 尾巴 = 把手：从气泡左下伸出，粗一点、斜一点，小尺寸也能看出来
    tail_x = round(s * 0.30)
    d.polygon(
        [
            (tail_x, y1 - round(s * 0.03)),
            (tail_x + round(s * 0.20), y1 - round(s * 0.03)),
            (tail_x - round(s * 0.02), round(s * 0.86)),
        ],
        fill=ACCENT,
    )

    # 气泡里的"文字行"
    if s >= 48:
        line_h = round(s * 0.075)
        _rrect(d, (round(s * 0.23), round(s * 0.27), round(s * 0.77), round(s * 0.27) + line_h), line_h // 2, WHITE)
        _rrect(d, (round(s * 0.23), round(s * 0.44), round(s * 0.58), round(s * 0.44) + line_h), line_h // 2, (255, 255, 255, 170))
    else:
        line_h = max(2, round(s * 0.09))
        _rrect(d, (round(s * 0.24), round(s * 0.32), round(s * 0.76), round(s * 0.32) + line_h), line_h // 2, WHITE)

    # 光标块：代表"动手操作"，小尺寸会糊，所以只在 >=48 画
    if s >= 48:
        cw, ch = round(s * 0.085), round(s * 0.32)
        cx, cy = round(s * 0.62), round(s * 0.60)
        _rrect(d, (cx, cy, cx + cw, cy + ch), cw // 2, WHITE)

    return img


def _pinwheel(size):
    """字面版：四叶风车 + 一根把手（木棍 + 小圆头）。"""
    s = size
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    inset = round(s * 0.045)
    _rrect(d, (inset, inset, s - inset, s - inset), round(s * 0.22), BG)

    # 四片叶子：用圆心 + 半径画四分之一圆扇形
    cx, cy = round(s * 0.5), round(s * 0.40)
    r = round(s * 0.27)
    for k in range(4):
        box = (cx - r, cy - r, cx + r, cy + r)
        d.pieslice(box, start=90 * k + 12, end=90 * k + 78, fill=ACCENT if k % 2 == 0 else ACCENT_2)

    # 中心
    d.ellipse((cx - round(s * 0.05), cy - round(s * 0.05), cx + round(s * 0.05), cy + round(s * 0.05)), fill=WHITE)

    # 把手：从中心斜向右下的一根棍 + 圆头
    hand_w = max(3, round(s * 0.055))
    x2, y2 = round(s * 0.74), round(s * 0.84)
    d.line((cx, cy, x2, y2), fill=(232, 226, 210), width=hand_w)
    knob = round(s * 0.055)
    d.ellipse((x2 - knob, y2 - knob, x2 + knob, y2 + knob), fill=(232, 226, 210))

    return img


VARIANTS = {"bubble": _bubble, "pinwheel": _pinwheel}


# ── 双色版（模仿 Bitwarden 那种：实底圆角方块 + 白色图形）──
BLUE = (77, 107, 254)     # #4d6bfe，与 UI accent 一致
WHITE2 = (255, 255, 255)


def _flatbubble(size):
    s = size
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # 实底圆角方块（整块蓝）
    d.rounded_rectangle((0, 0, s - 1, s - 1), radius=round(s * 0.23), fill=BLUE)

    # 白色气泡
    x0, y0 = round(s * 0.17), round(s * 0.21)
    x1, y1 = round(s * 0.83), round(s * 0.62)
    d.rounded_rectangle((x0, y0, x1, y1), radius=round(s * 0.13), fill=WHITE2)

    # 尾巴（白，和气泡连成一体）
    d.polygon(
        [
            (round(s * 0.30), y1 - round(s * 0.02)),
            (round(s * 0.50), y1 - round(s * 0.02)),
            (round(s * 0.24), round(s * 0.84)),
        ],
        fill=WHITE2,
    )

    # 气泡里两条"文字行"，用底色蓝挖出来 —— 仍然只有两个颜色
    if s >= 48:
        bh = round(s * 0.075)
        d.rounded_rectangle((round(s * 0.25), round(s * 0.32), round(s * 0.75), round(s * 0.32) + bh), radius=bh // 2, fill=BLUE)
        d.rounded_rectangle((round(s * 0.25), round(s * 0.47), round(s * 0.56), round(s * 0.47) + bh), radius=bh // 2, fill=BLUE)
    else:
        bh = max(2, round(s * 0.10))
        d.rounded_rectangle((round(s * 0.26), round(s * 0.36), round(s * 0.74), round(s * 0.36) + bh), radius=bh // 2, fill=BLUE)

    return img


def _flatpin(size):
    s = size
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    d.rounded_rectangle((0, 0, s - 1, s - 1), radius=round(s * 0.23), fill=BLUE)

    cx, cy = round(s * 0.5), round(s * 0.40)
    r = round(s * 0.27)
    for k in range(4):
        d.pieslice((cx - r, cy - r, cx + r, cy + r), start=90 * k + 14, end=90 * k + 76, fill=WHITE2)

    # 中心点是底色蓝（不引入第三个颜色）
    d.ellipse((cx - round(s * 0.05), cy - round(s * 0.05), cx + round(s * 0.05), cy + round(s * 0.05)), fill=BLUE)

    # 把手：白棍 + 白圆头
    x2, y2 = round(s * 0.75), round(s * 0.85)
    d.line((cx, cy, x2, y2), fill=WHITE2, width=max(3, round(s * 0.055)))
    knob = round(s * 0.055)
    d.ellipse((x2 - knob, y2 - knob, x2 + knob, y2 + knob), fill=WHITE2)

    return img


def _flatpin2(size):
    """双色风车 + 把手：蓝底 + 纯白四片弧叶（螺旋拖尾，看得出在转）+ 白色木棍（带圆头）。"""
    import math

    s = size
    small = s <= 32
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((0, 0, s - 1, s - 1), radius=round(s * 0.23), fill=BLUE)

    cx, cy = s * 0.50, s * 0.35
    R = s * (0.30 if small else 0.275)
    span = 66  # 每片叶的角度宽度，留 24° 缝

    def pt(r, deg):
        a = math.radians(deg)
        return (cx + r * math.cos(a), cy + r * math.sin(a))

    # 先画把手：杆在轮子后面，从轮子下沿露出来（不是从圆心穿下去，否则像根茎）
    stick_w = max(2, round(s * (0.085 if small else 0.065)))
    knob = max(2, round(s * (0.085 if small else 0.07)))
    top = cy + R * 0.45
    bottom = round(s * 0.85)
    half = stick_w / 2
    d.rectangle((cx - half, top, cx + half, bottom), fill=WHITE2)
    d.ellipse((cx - knob, bottom - knob, cx + knob, bottom + knob), fill=WHITE2)

    for k in range(4):
        if small:
            # 小图标用实心扇叶：看得清四片就行，螺旋在 16px 下只会糊成一片
            d.pieslice((cx - R, cy - R, cx + R, cy + R), start=90 * k + 46, end=90 * k + 46 + 58, fill=WHITE2)
            continue
        a1, a2 = 90 * k + 53, 90 * k + 53 + span
        outer = [pt(R, a1 + (a2 - a1) * i / 10) for i in range(11)]
        # 内缘螺旋：从窄处（0.30R）一路放宽到外缘（0.95R），形成拖尾
        inner = []
        for i in range(11):
            t = 1 - i / 10
            rr = R * (0.30 + 0.65 * (1 - t) ** 0.75)
            inner.append(pt(rr, a1 + (a2 - a1) * t))
        d.polygon(outer + inner, fill=WHITE2)

    # 轴心白点，把四片叶收在一起
    hub = max(1, round(s * (0.07 if small else 0.05)))
    d.ellipse((cx - hub, cy - hub, cx + hub, cy + hub), fill=WHITE2)

    return img


VARIANTS.update({"flatbubble": _flatbubble, "flatpin": _flatpin, "flatpin2": _flatpin2})


def render(variant, out_dir, sizes):
    os.makedirs(out_dir, exist_ok=True)
    made = []
    for s in sizes:
        img = VARIANTS[variant](s)
        path = os.path.join(out_dir, f"icon{s}.png")
        img.save(path, "PNG", optimize=True)
        made.append(path)
        print(f"{os.path.relpath(path, ROOT)}  {s}x{s}  {os.path.getsize(path)}B")
    return made


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--variant", choices=sorted(VARIANTS), default="flatpin2")
    ap.add_argument("--out", default=os.path.join(ROOT, "icons"))
    ap.add_argument("--preview", default="", help="额外输出一张放大预览拼图")
    ap.add_argument("--sizes", default="16,32,48,128")
    args = ap.parse_args()

    sizes = [int(x) for x in args.sizes.split(",")]
    render(args.variant, args.out, sizes)

    if args.preview:
        thumbs = [VARIANTS[args.variant](s) for s in sizes]
        pad = 16
        big = 256
        w = sum(max(t.width, big) for t in thumbs) + pad * (len(thumbs) + 1)
        canvas = Image.new("RGBA", (w, big + pad * 2), (245, 246, 250, 255))
        x = pad
        for t, s in zip(thumbs, sizes):
            scaled = t.resize((big, big), Image.NEAREST) if s <= 16 else t.resize((big, big), Image.LANCZOS)
            canvas.alpha_composite(scaled, (x, pad))
            x += big + pad
        os.makedirs(os.path.dirname(args.preview), exist_ok=True)
        canvas.save(args.preview, "PNG")
        print(f"预览 → {os.path.relpath(args.preview, ROOT)}")


if __name__ == "__main__":
    main()
