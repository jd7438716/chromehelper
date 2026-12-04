"""生成扩展图标（占位设计，正式设计到位后替换 PNG 即可）。

用法（仓库根目录）：
    python dev/make-icons.py

产出 icons/icon16.png / 32 / 48 / 128。
设计：深色圆角方块 + 蓝色对话气泡（气泡里是光标块），与侧栏 UI 的 accent 一致。
"""
import os

from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "icons")

S = 512                      # 先按 512 画再缩小，边缘更干净
BG = (17, 18, 24)            # #111218 深色底
ACCENT = (77, 107, 254)      # #4d6bfe，与 sidepanel.css 的 accent 一致
ACCENT_DIM = (59, 79, 216)
WHITE = (245, 247, 255)
CURSOR = (17, 18, 24)


def rrect(draw, box, radius, fill):
    draw.rounded_rectangle(box, radius=radius, fill=fill)


def draw_icon():
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # 外底：圆角方块（留一点内缩，系统圆角遮罩下不露白边）
    rrect(d, (24, 24, S - 24, S - 24), 112, BG)

    # 蓝色气泡
    bx0, by0, bx1, by1 = 96, 112, S - 96, S - 176
    rrect(d, (bx0, by0, bx1, by1), 76, ACCENT)
    # 气泡尾巴（三角）
    d.polygon([(150, by1 - 6), (238, by1 - 6), (150, by1 + 92)], fill=ACCENT)

    # 气泡上下两道光，做出一点层次
    d.rounded_rectangle((bx0 + 26, by0 + 30, bx1 - 26, by0 + 78), radius=24, fill=(255, 255, 255, 46))
    d.rounded_rectangle((bx0 + 26, by0 + 104, bx1 - 150, by0 + 146), radius=21, fill=(255, 255, 255, 30))

    # 光标块：代表"动手操作页面"
    cx, cy, w, h = S - 232, S - 210, 44, 120
    d.rounded_rectangle((cx, cy, cx + w, cy + h), radius=18, fill=WHITE)
    d.rounded_rectangle((cx - 40, cy + h + 26, cx + w + 40, cy + h + 26 + 18), radius=9, fill=(255, 255, 255, 120))

    return img


def main():
    os.makedirs(OUT, exist_ok=True)
    base = draw_icon()
    for size in (16, 32, 48, 128):
        out = base.resize((size, size), Image.LANCZOS)
        path = os.path.join(OUT, f"icon{size}.png")
        out.save(path, "PNG", optimize=True)
        print(f"{os.path.relpath(path, ROOT)}  {size}x{size}  {os.path.getsize(path)}B")


if __name__ == "__main__":
    main()
