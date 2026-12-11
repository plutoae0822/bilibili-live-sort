"""生成扩展图标：渐变圆角底 + 上下双箭头（⇅）。

运行：
  python tools/make-icons.py
输出：icons/icon16.png icons/icon48.png icons/icon128.png
"""
from pathlib import Path

from PIL import Image, ImageDraw

SIZE = 512  # 画大图再缩放，边缘更干净
OUT = Path(__file__).resolve().parent.parent / "icons"


def gradient(size: int) -> Image.Image:
    base = Image.new("RGB", (size, size), (0, 0, 0))
    px = base.load()
    left = (251, 114, 153)   # bilibili 粉
    right = (0, 174, 236)    # bilibili 蓝
    for y in range(size):
        for x in range(0, size, 4):
            t = (x / size * 0.75) + (y / size * 0.25)
            color = tuple(int(left[i] + (right[i] - left[i]) * t) for i in range(3))
            for dx in range(4):
                if x + dx < size:
                    px[x + dx, y] = color
    return base


def arrow_up(draw: ImageDraw.ImageDraw, cx: int, top: int, bottom: int, color):
    head_h = int((bottom - top) * 0.38)
    half = int((bottom - top) * 0.30)
    stem = int((bottom - top) * 0.15)
    draw.polygon(
        [(cx, top), (cx - half, top + head_h), (cx + half, top + head_h)],
        fill=color,
    )
    draw.rounded_rectangle(
        [cx - stem, top + head_h - 4, cx + stem, bottom],
        radius=stem,
        fill=color,
    )


def arrow_down(draw: ImageDraw.ImageDraw, cx: int, top: int, bottom: int, color):
    head_h = int((bottom - top) * 0.38)
    half = int((bottom - top) * 0.30)
    stem = int((bottom - top) * 0.15)
    draw.polygon(
        [(cx, bottom), (cx - half, bottom - head_h), (cx + half, bottom - head_h)],
        fill=color,
    )
    draw.rounded_rectangle(
        [cx - stem, top, cx + stem, bottom - head_h + 4],
        radius=stem,
        fill=color,
    )


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)

    bg = gradient(SIZE).convert("RGBA")
    mask = Image.new("L", (SIZE, SIZE), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, SIZE - 1, SIZE - 1], radius=118, fill=255)
    icon = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    icon.paste(bg, (0, 0), mask)

    draw = ImageDraw.Draw(icon)
    top, bottom = 150, 362
    arrow_up(draw, 196, top, bottom, (255, 255, 255, 245))
    arrow_down(draw, 316, top, bottom, (255, 255, 255, 185))

    for px in (16, 48, 128):
        icon.resize((px, px), Image.LANCZOS).save(OUT / f"icon{px}.png")
        print(f"wrote icons/icon{px}.png")


if __name__ == "__main__":
    main()
