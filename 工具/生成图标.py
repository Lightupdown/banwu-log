#!/usr/bin/env python3
"""生成 PWA / iOS 主屏图标。

原 index.html 用的是 data-URI 的 SVG emoji（📒）当图标，iOS 不认 SVG，
「添加到主屏幕」会退化成网页截图。这里生成真正的 PNG。

设计：墨绿主色（--primary #2F6B4F）纵向渐变底 + 居中白色「班」字。
- apple-touch-icon：满幅不留边，iOS 自己裁圆角，不能有透明通道
- manifest any：满幅方图
- manifest maskable：图形收进中心 80% 安全区，适配安卓自适应图标

用法（改完设计重跑即可）：
    python3 工具/生成图标.py
"""

import os
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
# 目录名用 ASCII：图标是网页静态资源，URL 路径避开中文编码风险
# （与既有的 页面/css、页面/js 命名一致）
OUT = os.path.join(HERE, "..", "页面", "icons")

# 与 css/app.css 的 :root 令牌保持一致
TOP = (53, 117, 90)      # 渐变上端，比 --primary 略亮
BOTTOM = (36, 87, 63)    # 渐变下端 = --primary-dark
GLYPH = (255, 255, 255)

FONT_PATH = "/System/Library/Fonts/STHeiti Medium.ttc"


def _font(size):
    return ImageFont.truetype(FONT_PATH, size)


def _gradient(size):
    """纵向线性渐变底。"""
    img = Image.new("RGB", (1, size))
    px = img.load()
    for y in range(size):
        t = y / max(size - 1, 1)
        px[0, y] = tuple(round(TOP[i] + (BOTTOM[i] - TOP[i]) * t) for i in range(3))
    return img.resize((size, size), Image.BILINEAR)


def make_icon(size, ratio, path):
    """ratio = 「班」字占画布的比例（0.5 左右即落在 maskable 安全区内）。"""
    img = _gradient(size).convert("RGBA")
    draw = ImageDraw.Draw(img)

    # 用实际渲染包围盒居中，避免不同字体的基线偏移导致视觉不居中
    font = _font(int(size * ratio))
    box = draw.textbbox((0, 0), "班", font=font)
    x = (size - (box[2] + box[0])) / 2
    y = (size - (box[3] + box[1])) / 2
    draw.text((x, y), "班", font=font, fill=GLYPH)

    img.convert("RGB").save(path, "PNG", optimize=True)
    print(f"  {os.path.relpath(path, HERE)}  {size}x{size}")


def main():
    os.makedirs(OUT, exist_ok=True)
    print("生成图标 →")
    make_icon(180, 0.68, os.path.join(OUT, "apple-touch-icon.png"))
    make_icon(192, 0.68, os.path.join(OUT, "icon-192.png"))
    make_icon(512, 0.68, os.path.join(OUT, "icon-512.png"))
    make_icon(512, 0.50, os.path.join(OUT, "icon-maskable-512.png"))
    print("完成。")


if __name__ == "__main__":
    main()
