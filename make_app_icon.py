#!/usr/bin/env python3
"""Scheduler Dock·휴대폰 아이콘 만들기 (2026-12-09, MyBook·MyFit 아이콘과 같은 모양·크기, 색만 앱 화면의 초록).
초록 그라데이션 둥근 사각형 + 흰 굵은 "SC" + 부드러운 그림자(macOS 아이콘 규격: 1024 안에 824 사각형).
사용: python3 make_app_icon.py <출력 폴더>  → <출력 폴더>/AppIcon.icns, Scheduler_1024.png, icon-192.png, icon-512.png
색은 style.css의 .logo-icon 그라데이션(#19a37d → #0b8561)과 같다.
"""
import os
import subprocess
import sys

from PIL import Image, ImageDraw, ImageFilter, ImageFont

TOP_LEFT = (0x19, 0xA3, 0x7D)
BOTTOM_RIGHT = (0x0B, 0x85, 0x61)
FONT = '/System/Library/Fonts/AppleSDGothicNeo.ttc'   # index 14 = ExtraBold
S = 2                       # 2배로 그린 뒤 줄여 가장자리를 매끈하게
CANVAS, BOX, RADIUS = 1024 * S, 824 * S, 185 * S


def build():
    off = (CANVAS - BOX) // 2
    mask = Image.new('L', (CANVAS, CANVAS), 0)
    ImageDraw.Draw(mask).rounded_rectangle([off, off, off + BOX, off + BOX], radius=RADIUS, fill=255)

    # 대각선(135°) 그라데이션: 작은 그림을 크게 늘려 만든다
    n = 256
    g = Image.new('RGB', (n, n))
    px = g.load()
    for y in range(n):
        for x in range(n):
            t = (x + y) / (2 * (n - 1))
            px[x, y] = tuple(round(a + (b - a) * t) for a, b in zip(TOP_LEFT, BOTTOM_RIGHT))
    grad = g.resize((BOX, BOX), Image.BILINEAR)
    plate = Image.new('RGBA', (CANVAS, CANVAS), (0, 0, 0, 0))
    plate.paste(grad, (off, off))
    plate.putalpha(mask)

    # 그림자
    sh = Image.new('RGBA', (CANVAS, CANVAS), (0, 0, 0, 0))
    sh.putalpha(mask.point(lambda v: int(v * 0.30)))
    shadow = Image.new('RGBA', (CANVAS, CANVAS), (8, 70, 52, 0))
    shadow.putalpha(sh.getchannel('A'))
    shadow = shadow.filter(ImageFilter.GaussianBlur(22 * S))
    shifted = Image.new('RGBA', (CANVAS, CANVAS), (0, 0, 0, 0))
    shifted.paste(shadow, (0, 14 * S))

    img = Image.alpha_composite(shifted, plate)
    d = ImageDraw.Draw(img)
    font = ImageFont.truetype(FONT, 340 * S, index=14)
    d.text((CANVAS // 2, CANVAS // 2 + 30 * S), 'SC', font=font, fill=(255, 255, 255, 255), anchor='mm')
    return img.resize((1024, 1024), Image.LANCZOS)


def main(out):
    os.makedirs(out, exist_ok=True)
    img = build()
    png = os.path.join(out, 'Scheduler_1024.png')
    img.save(png)
    iconset = os.path.join(out, 'AppIcon.iconset')
    os.makedirs(iconset, exist_ok=True)
    for base in (16, 32, 128, 256, 512):
        for scale in (1, 2):
            px = base * scale
            img.resize((px, px), Image.LANCZOS).save(os.path.join(iconset, f'icon_{base}x{base}{"@2x" if scale == 2 else ""}.png'))
    subprocess.run(['iconutil', '-c', 'icns', iconset, '-o', os.path.join(out, 'AppIcon.icns')], check=True)
    for px in (192, 512):   # 휴대폰 홈 화면(PWA) 아이콘
        img.resize((px, px), Image.LANCZOS).save(os.path.join(out, f'icon-{px}.png'))
    print('만듦:', os.path.join(out, 'AppIcon.icns'))


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else '.')
