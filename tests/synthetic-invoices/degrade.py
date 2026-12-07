"""Damaged, marked-up and badly captured copies of the synthetic invoices, to see what the reader copes with.

Usage:
    python tests/synthetic-invoices/degrade.py SRC OUT [--kinds coffee_stain,phone_photo] [--limit N] [--seed S]
                                               [--evaluate] [--json REPORT]

SRC is a folder written by generate.py. For every single-page invoice in SRC and every kind, this writes
OUT/<kind>/<slug>.scan.<png|jpg> plus a copy of the invoice's golden file. With --evaluate it then reads every kind
with the real pipeline (evaluate.py) and prints a table per kind.

Every image is made from the synthetic PDFs (fictitious parties); nothing here comes from a real document. The
damage is simulated with OpenCV: it imitates what stains, folds, stamps, phones and fax machines do to a page, it is
not a photograph of real damage.
"""

from __future__ import annotations

import argparse
import json
import math
import random
import shutil
import sys
from collections.abc import Callable
from pathlib import Path

import cv2
import numpy as np
import pypdfium2 as pdfium

Img = np.ndarray
Rng = random.Random


# ----------------------------------------------------------------------------------------- helpers
def render_page(pdf: Path, dpi: int = 200) -> Img:
    doc = pdfium.PdfDocument(str(pdf))
    try:
        pil = doc[0].render(scale=dpi / 72).to_pil().convert("RGB")
    finally:
        doc.close()
    return cv2.cvtColor(np.array(pil), cv2.COLOR_RGB2BGR)


def _np_rng(rng: Rng) -> np.random.Generator:
    return np.random.default_rng(rng.randint(0, 2**31 - 1))


def low_freq_noise(h: int, w: int, rng: Rng, cells: int = 6) -> np.ndarray:
    """Smooth noise in 0..1 (a few blobs across the page)."""
    g = _np_rng(rng).random((cells, max(2, round(cells * w / h))))
    return cv2.resize(g.astype(np.float32), (w, h), interpolation=cv2.INTER_CUBIC).clip(0, 1)


def tint(img: Img, color_bgr: tuple[int, int, int], alpha: np.ndarray) -> Img:
    """Multiply a translucent coloured layer onto the page (how ink and stains darken paper)."""
    a = alpha.astype(np.float32)[..., None].clip(0, 1)
    col = np.array(color_bgr, np.float32) / 255.0
    out = img.astype(np.float32) * (1 - a + a * col)
    return out.clip(0, 255).astype(np.uint8)


def overlay(img: Img, color_bgr: tuple[int, int, int], alpha: np.ndarray) -> Img:
    """Paint a translucent opaque-ish layer on top (stamps, highlighter on top of text)."""
    a = alpha.astype(np.float32)[..., None].clip(0, 1)
    col = np.array(color_bgr, np.float32)
    out = img.astype(np.float32) * (1 - a) + col * a
    return out.clip(0, 255).astype(np.uint8)


def scanner(img: Img, rng: Rng, sigma: float = 6.0) -> Img:
    n = _np_rng(rng).normal(0, sigma, img.shape).astype(np.float32)
    out = (img.astype(np.float32) * 0.94 + 10 + n).clip(0, 255).astype(np.uint8)
    return cv2.GaussianBlur(out, (3, 3), 0.6)


def rotate(img: Img, angle: float, border: tuple[int, int, int] = (255, 255, 255)) -> Img:
    """Turn the page on a canvas big enough to hold all of it: a skewed scan still has the whole page on it."""
    h, w = img.shape[:2]
    m = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1.0)
    cos, sin = abs(m[0, 0]), abs(m[0, 1])
    nw, nh = int(h * sin + w * cos + 0.5), int(h * cos + w * sin + 0.5)
    m[0, 2] += nw / 2 - w / 2
    m[1, 2] += nh / 2 - h / 2
    return cv2.warpAffine(img, m, (nw, nh), flags=cv2.INTER_LINEAR, borderValue=border)


def content_point(img: Img, rng: Rng, top: float = 0.08, bottom: float = 0.75) -> tuple[int, int]:
    h, w = img.shape[:2]
    return int(rng.uniform(0.12, 0.88) * w), int(rng.uniform(top, bottom) * h)


# ----------------------------------------------------------------------------------------- kinds
def clean_scan(img: Img, rng: Rng) -> tuple[Img, str]:
    return scanner(rotate(img, rng.uniform(-1, 1)), rng), "png"


def coffee_stain(img: Img, rng: Rng) -> tuple[Img, str]:
    h, w = img.shape[:2]
    for _ in range(rng.randint(1, 3)):
        cx, cy = content_point(img, rng)
        r = int(rng.uniform(0.06, 0.13) * w)
        ring = np.zeros((h, w), np.float32)
        cv2.ellipse(
            ring, (cx, cy), (r, int(r * rng.uniform(0.85, 1.1))), rng.uniform(0, 180), 0, 360, 1.0, max(3, r // 14)
        )
        ring = cv2.GaussianBlur(ring, (0, 0), max(2, r / 40))
        fill = np.zeros((h, w), np.float32)
        cv2.ellipse(fill, (cx, cy), (r, r), 0, 0, 360, 1.0, -1)
        fill = cv2.GaussianBlur(fill, (0, 0), r / 6) * low_freq_noise(h, w, rng, 9)
        img = tint(img, (60, 110, 170), 0.55 * ring / max(ring.max(), 1e-6) + 0.35 * fill)
        for _ in range(rng.randint(2, 6)):  # splashes
            sx, sy = cx + rng.randint(-2 * r, 2 * r), cy + rng.randint(-2 * r, 2 * r)
            dot = np.zeros((h, w), np.float32)
            cv2.circle(dot, (sx, sy), rng.randint(4, 14), 1.0, -1)
            img = tint(img, (60, 110, 170), 0.45 * cv2.GaussianBlur(dot, (0, 0), 2))
    return scanner(img, rng), "png"


def water_damage(img: Img, rng: Rng) -> tuple[Img, str]:
    h, w = img.shape[:2]
    blob = (low_freq_noise(h, w, rng, 5) > 0.62).astype(np.uint8)
    soft = cv2.GaussianBlur(blob.astype(np.float32), (0, 0), 6)
    blurred = cv2.GaussianBlur(img, (0, 0), 1.4)  # wet ink bleeds a little
    img = (img * (1 - soft[..., None]) + blurred * soft[..., None]).astype(np.uint8)
    img = tint(img, (150, 205, 235), 0.45 * soft)
    edge = cv2.morphologyEx(blob, cv2.MORPH_GRADIENT, np.ones((5, 5), np.uint8)).astype(np.float32)
    img = tint(img, (70, 120, 160), 0.55 * cv2.GaussianBlur(edge, (0, 0), 2))
    return scanner(img, rng), "png"


def ink_smudge(img: Img, rng: Rng) -> tuple[Img, str]:
    h, w = img.shape[:2]
    for _ in range(rng.randint(2, 4)):
        x, y = content_point(img, rng)
        pts = [(x, y)]
        for _ in range(rng.randint(2, 4)):
            x += rng.randint(-160, 220)
            y += rng.randint(-40, 40)
            pts.append((x, y))
        layer = np.zeros((h, w), np.float32)
        cv2.polylines(layer, [np.array(pts, np.int32)], False, 1.0, rng.randint(14, 34))
        layer = cv2.GaussianBlur(layer, (0, 0), rng.uniform(4, 9))
        color = rng.choice([(110, 40, 20), (40, 40, 40), (140, 60, 40)])
        img = tint(img, color, rng.uniform(0.45, 0.75) * layer)
    return scanner(img, rng), "png"


def fold_crease(img: Img, rng: Rng) -> tuple[Img, str]:
    h, w = img.shape[:2]
    ys = [int(h / 3 + rng.randint(-30, 30)), int(2 * h / 3 + rng.randint(-30, 30))]
    out = img.copy()
    for y in ys:  # the part below each fold sits slightly crooked on the scanner glass
        shift = rng.randint(-4, 4)
        out[y:] = np.roll(out[y:], shift, axis=1)
    shade = np.ones((h, w), np.float32)
    for y in ys:
        for d in range(60):
            if y + d < h:
                shade[y + d] *= 1 - 0.18 * math.exp(-d / 18)
            if y - d >= 0:
                shade[y - d] *= 1 + 0.03 * math.exp(-d / 18)
    out = (out.astype(np.float32) * shade[..., None]).clip(0, 255).astype(np.uint8)
    line = np.zeros((h, w), np.float32)
    for y in ys:
        cv2.line(line, (0, y), (w, y + rng.randint(-6, 6)), 1.0, 2)
    if rng.random() < 0.6:
        x = int(w / 2 + rng.randint(-40, 40))
        cv2.line(line, (x, 0), (x + rng.randint(-6, 6), h), 1.0, 2)
    out = tint(out, (90, 90, 90), 0.6 * cv2.GaussianBlur(line, (0, 0), 1.2))
    return scanner(out, rng), "png"


def crumpled(img: Img, rng: Rng) -> tuple[Img, str]:
    h, w = img.shape[:2]
    amp = rng.uniform(4, 8)
    dx = (low_freq_noise(h, w, rng, 7) - 0.5) * 2 * amp
    dy = (low_freq_noise(h, w, rng, 7) - 0.5) * 2 * amp
    gx, gy = np.meshgrid(np.arange(w, dtype=np.float32), np.arange(h, dtype=np.float32))
    out = cv2.remap(img, gx + dx, gy + dy, cv2.INTER_LINEAR, borderValue=(255, 255, 255))
    shade = 1 - 0.22 * (low_freq_noise(h, w, rng, 11) - 0.5) * 2
    out = (out.astype(np.float32) * shade[..., None]).clip(0, 255).astype(np.uint8)
    lines = np.zeros((h, w), np.float32)
    for _ in range(rng.randint(5, 10)):
        p0 = (rng.randint(0, w), rng.randint(0, h))
        p1 = (p0[0] + rng.randint(-400, 400), p0[1] + rng.randint(-400, 400))
        cv2.line(lines, p0, p1, 1.0, 1)
    out = tint(out, (120, 120, 120), 0.35 * cv2.GaussianBlur(lines, (0, 0), 1.5))
    return scanner(out, rng), "png"


def _desk(h: int, w: int, rng: Rng) -> Img:
    base = np.array(rng.choice([(60, 90, 130), (95, 110, 120), (40, 45, 50), (150, 160, 170)]), np.float32)
    grain = low_freq_noise(h, w, rng, 40)[..., None] * 30 - 15
    return (base + grain).clip(0, 255).astype(np.uint8)


def _photo(img: Img, rng: Rng, *, glare: bool) -> Img:
    h, w = img.shape[:2]
    ch, cw = int(h * 1.22), int(w * 1.3)
    canvas = _desk(ch, cw, rng)
    ox, oy = (cw - w) / 2, (ch - h) / 2
    j = 0.06
    dst = np.array(
        [
            [ox + rng.uniform(-j, j) * w, oy + rng.uniform(-j, j) * h],
            [ox + w + rng.uniform(-j, j) * w, oy + rng.uniform(-j, j) * h],
            [ox + w + rng.uniform(-j, j) * w, oy + h + rng.uniform(-j, j) * h],
            [ox + rng.uniform(-j, j) * w, oy + h + rng.uniform(-j, j) * h],
        ],
        np.float32,
    )
    src = np.array([[0, 0], [w, 0], [w, h], [0, h]], np.float32)
    m = cv2.getPerspectiveTransform(src, dst)
    page = cv2.warpPerspective(img, m, (cw, ch))
    mask = cv2.warpPerspective(np.full((h, w), 255, np.uint8), m, (cw, ch))
    mask3 = (mask > 0)[..., None]
    out = np.where(mask3, page, canvas)
    # light falls off from one side, warm indoor colour, slight lens vignette
    gx, gy = np.meshgrid(np.linspace(-1, 1, cw), np.linspace(-1, 1, ch))
    a = rng.uniform(0, 2 * math.pi)
    light = 0.86 + 0.16 * (np.cos(a) * gx + np.sin(a) * gy) - 0.12 * (gx**2 + gy**2)
    out = out.astype(np.float32) * light[..., None].astype(np.float32)
    out *= np.array([0.9, 0.97, 1.04], np.float32)
    if glare:
        gxp, gyp = rng.uniform(-0.5, 0.5), rng.uniform(-0.4, 0.4)
        spot = np.exp(-(((gx - gxp) / 0.22) ** 2 + ((gy - gyp) / 0.12) ** 2))
        out = out + 130 * spot[..., None]
    out = cv2.GaussianBlur(out.clip(0, 255).astype(np.uint8), (0, 0), 0.9)
    n = _np_rng(rng).normal(0, 4, out.shape)
    return (out.astype(np.float32) + n).clip(0, 255).astype(np.uint8)


def phone_photo(img: Img, rng: Rng) -> tuple[Img, str]:
    return _photo(img, rng, glare=False), "jpg"


def phone_photo_glare(img: Img, rng: Rng) -> tuple[Img, str]:
    return _photo(img, rng, glare=True), "jpg"


def hand_shadow(img: Img, rng: Rng) -> tuple[Img, str]:
    h, w = img.shape[:2]
    mask = np.zeros((h, w), np.float32)
    corner = rng.choice([(0, h), (w, h), (w, 0)])
    pts = np.array(
        [
            corner,
            (int(w * rng.uniform(0.3, 0.7)), corner[1]),
            (int(w * rng.uniform(0.4, 0.8)), int(h * 0.55)),
            (corner[0], int(h * rng.uniform(0.3, 0.6))),
        ],
        np.int32,
    )
    cv2.fillPoly(mask, [pts], 1.0)
    mask = cv2.GaussianBlur(mask, (0, 0), 40)
    out = (img.astype(np.float32) * (1 - 0.5 * mask[..., None])).clip(0, 255).astype(np.uint8)
    return scanner(out, rng), "jpg"


def faded_thermal(img: Img, rng: Rng) -> tuple[Img, str]:
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY).astype(np.float32)
    fade = rng.uniform(0.28, 0.4)
    ink = (255 - gray) * fade
    h, w = gray.shape
    streaks = 1 - 0.35 * (low_freq_noise(h, w, rng, 3)[:1].repeat(h, 0) > 0.6)  # print head wearing out in bands
    ink *= streaks
    paper = np.array([215, 238, 246], np.float32)
    out = paper[None, None, :] - ink[..., None] * np.array([1.0, 1.0, 0.9], np.float32)
    return scanner(out.clip(0, 255).astype(np.uint8), rng, 4), "png"


def _stamp_layer(h: int, w: int, rng: Rng, cx: int, cy: int, text: str, sub: str) -> np.ndarray:
    u8 = np.zeros((h, w), np.uint8)
    r = rng.randint(95, 125)
    cv2.circle(u8, (cx, cy), r, 255, 5)
    cv2.circle(u8, (cx, cy), r - 14, 255, 2)
    font = cv2.FONT_HERSHEY_DUPLEX
    for s, dy, scale in ((text, -8, 1.1), (sub, 34, 0.8)):
        (tw, _), _ = cv2.getTextSize(s, font, scale, 2)
        cv2.putText(u8, s, (cx - tw // 2, cy + dy), font, scale, 255, 2, cv2.LINE_AA)
    m = cv2.getRotationMatrix2D((cx, cy), rng.uniform(-25, 25), 1.0)
    layer = cv2.warpAffine(u8, m, (w, h)).astype(np.float32) / 255
    return layer * (0.6 + 0.4 * low_freq_noise(h, w, rng, 30))  # uneven stamp ink


def stamp_signature(img: Img, rng: Rng) -> tuple[Img, str]:
    h, w = img.shape[:2]
    cx, cy = content_point(img, rng, 0.15, 0.6)
    img = overlay(img, (170, 60, 90), 0.75 * _stamp_layer(h, w, rng, cx, cy, "RECEIVED", "STORES DEPT."))
    # a rectangular PAID stamp near the totals
    u8 = np.zeros((h, w), np.uint8)
    px, py = int(w * rng.uniform(0.45, 0.65)), int(h * rng.uniform(0.45, 0.62))
    cv2.rectangle(u8, (px, py), (px + 260, py + 90), 255, 5)
    cv2.putText(u8, "PAID", (px + 40, py + 70), cv2.FONT_HERSHEY_TRIPLEX, 2.2, 255, 5, cv2.LINE_AA)
    m = cv2.getRotationMatrix2D((px + 130, py + 45), rng.uniform(-15, 15), 1.0)
    layer = cv2.warpAffine(u8, m, (w, h)).astype(np.float32) / 255
    img = overlay(img, (40, 40, 200), 0.7 * layer)
    # a signature scribble over "Authorised Signatory"
    sig = np.zeros((h, w), np.float32)
    sx, sy = int(w * 0.72), int(h * rng.uniform(0.6, 0.75))
    pts = [(sx + k * 12, sy + int(28 * math.sin(k * rng.uniform(0.7, 1.3)))) for k in range(22)]
    cv2.polylines(sig, [np.array(pts, np.int32)], False, 1.0, 3, cv2.LINE_AA)
    img = overlay(img, (120, 40, 20), 0.85 * sig)
    return scanner(img, rng), "png"


def handwritten_marks(img: Img, rng: Rng) -> tuple[Img, str]:
    h, w = img.shape[:2]
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    rows = np.where((gray < 128).sum(axis=1) > w * 0.02)[0]
    hl = np.zeros((h, w), np.float32)
    for _ in range(rng.randint(2, 4)):  # highlighter over a couple of text rows
        if len(rows):
            y = int(rng.choice(rows))
            x0 = rng.randint(int(w * 0.05), int(w * 0.4))
            cv2.rectangle(hl, (x0, y - 16), (x0 + rng.randint(300, 900), y + 14), 1.0, -1)
    img = tint(img, (60, 235, 255), 0.55 * cv2.GaussianBlur(hl, (0, 0), 2))
    pen = np.zeros((h, w), np.uint8)
    for _ in range(rng.randint(3, 6)):  # ticks in the margin and next to amounts
        x, y = rng.randint(int(w * 0.02), int(w * 0.95)), int(rng.choice(rows)) if len(rows) else h // 2
        cv2.polylines(
            pen, [np.array([(x, y), (x + 10, y + 14), (x + 34, y - 20)], np.int32)], False, 255, 3, cv2.LINE_AA
        )
    cx, cy = content_point(img, rng, 0.45, 0.65)
    cv2.ellipse(pen, (cx, cy), (170, 40), rng.uniform(-10, 10), 0, 330, 255, 3, cv2.LINE_AA)  # circling an amount
    note = rng.choice(["Verified - RK", "pls check rate", "OK to pay", "Recd 12/1"])
    cv2.putText(
        pen,
        note,
        (int(w * rng.uniform(0.05, 0.5)), int(h * rng.uniform(0.78, 0.92))),
        cv2.FONT_HERSHEY_SCRIPT_SIMPLEX,
        1.6,
        255,
        3,
        cv2.LINE_AA,
    )
    img = overlay(img, (150, 50, 30), 0.85 * pen.astype(np.float32) / 255)
    return scanner(img, rng), "png"


def low_resolution(img: Img, rng: Rng) -> tuple[Img, str]:
    small = cv2.resize(img, None, fx=0.5, fy=0.5, interpolation=cv2.INTER_AREA)  # about 100 dpi
    return scanner(small, rng, 4), "jpg"


def heavy_jpeg(img: Img, rng: Rng) -> tuple[Img, str]:
    small = cv2.resize(img, None, fx=0.7, fy=0.7, interpolation=cv2.INTER_AREA)
    ok, buf = cv2.imencode(".jpg", small, [cv2.IMWRITE_JPEG_QUALITY, rng.randint(12, 20)])
    assert ok
    return cv2.imdecode(buf, cv2.IMREAD_COLOR), "jpg"


def upside_down(img: Img, rng: Rng) -> tuple[Img, str]:
    return cv2.rotate(scanner(img, rng), cv2.ROTATE_180), "png"


def sideways(img: Img, rng: Rng) -> tuple[Img, str]:
    code = rng.choice([cv2.ROTATE_90_CLOCKWISE, cv2.ROTATE_90_COUNTERCLOCKWISE])
    return cv2.rotate(scanner(img, rng), code), "png"


def skewed(img: Img, rng: Rng) -> tuple[Img, str]:
    angle = rng.choice([-1, 1]) * rng.uniform(4, 9)
    return scanner(rotate(img, angle), rng), "png"


def motion_blur(img: Img, rng: Rng) -> tuple[Img, str]:
    n = rng.randint(7, 11)
    k = np.zeros((n, n), np.float32)
    k[n // 2, :] = 1
    k = cv2.warpAffine(k, cv2.getRotationMatrix2D((n / 2, n / 2), rng.uniform(-30, 30), 1.0), (n, n))
    k /= k.sum()
    return scanner(cv2.filter2D(img, -1, k), rng, 3), "jpg"


def fax(img: Img, rng: Rng) -> tuple[Img, str]:
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    h, w = gray.shape
    coarse = cv2.resize(gray, (w, h // 2), interpolation=cv2.INTER_AREA)  # standard fax: half vertical resolution
    gray = cv2.resize(coarse, (w, h), interpolation=cv2.INTER_NEAREST)
    bw = np.where(gray < 150, 0, 255).astype(np.uint8)
    nrng = _np_rng(rng)
    speck = nrng.random(bw.shape)
    bw[speck < 0.003] = 0
    bw[speck > 0.997] = 255
    for _ in range(rng.randint(2, 5)):  # transmission dropouts
        y = rng.randint(0, h - 3)
        bw[y : y + rng.randint(1, 3)] = 255
    return cv2.cvtColor(bw, cv2.COLOR_GRAY2BGR), "png"


def photocopy(img: Img, rng: Rng) -> tuple[Img, str]:
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY).astype(np.float32)
    h, w = gray.shape
    gray = ((gray - 128) * 1.35 + 118).clip(0, 255)
    gx, gy = np.meshgrid(np.linspace(-1, 1, w), np.linspace(-1, 1, h))
    edge = np.maximum(np.abs(gx), np.abs(gy))
    gray *= 1 - 0.5 * np.clip((edge - 0.9) / 0.1, 0, 1)  # dark borders from the lid
    speck = _np_rng(rng).random(gray.shape) < 0.0015
    gray[speck] = 30
    gray = cv2.GaussianBlur(gray, (0, 0), 0.8)
    return scanner(cv2.cvtColor(gray.astype(np.uint8), cv2.COLOR_GRAY2BGR), rng, 5), "png"


def carbon_copy(img: Img, rng: Rng) -> tuple[Img, str]:
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY).astype(np.float32)
    ink = ((255 - gray) / 255)[..., None] * rng.uniform(0.6, 0.8)
    paper = np.array(rng.choice([(205, 195, 250), (175, 240, 250), (245, 225, 200), (200, 240, 205)]), np.float32)
    ink_col = np.array((150, 70, 50), np.float32)  # carbon copies come out blue
    out = paper * (1 - ink) + ink_col * ink
    blur = cv2.GaussianBlur(out, (0, 0), 1.1)
    return scanner(blur.clip(0, 255).astype(np.uint8), rng, 5), "png"


def watermark(img: Img, rng: Rng) -> tuple[Img, str]:
    h, w = img.shape[:2]
    u8 = np.zeros((h, w), np.uint8)
    text = rng.choice(["DUPLICATE COPY", "ORIGINAL FOR RECIPIENT", "COPY", "CANCELLED?"])
    scale = 4.0 if len(text) < 10 else 2.6
    (tw, th), _ = cv2.getTextSize(text, cv2.FONT_HERSHEY_DUPLEX, scale, 10)
    cv2.putText(u8, text, ((w - tw) // 2, (h + th) // 2), cv2.FONT_HERSHEY_DUPLEX, scale, 255, 10, cv2.LINE_AA)
    m = cv2.getRotationMatrix2D((w / 2, h / 2), rng.uniform(30, 50), 1.0)
    layer = cv2.warpAffine(u8, m, (w, h)).astype(np.float32) / 255
    return scanner(overlay(img, (150, 150, 150), 0.35 * layer), rng), "png"


def punched_torn(img: Img, rng: Rng) -> tuple[Img, str]:
    h, w = img.shape[:2]
    out = img.copy()
    for y in (int(h * 0.38), int(h * 0.62)):  # punch holes show the dark scanner lid
        cv2.circle(out, (int(w * 0.035), y), 26, (35, 35, 35), -1, cv2.LINE_AA)
    cv2.line(out, (int(w * 0.03), int(h * 0.02)), (int(w * 0.09), int(h * 0.045)), (90, 90, 90), 6)  # staple
    pts = [(0, h - int(h * 0.14))]
    for k in range(1, 12):  # jagged torn corner, bottom left
        pts.append((int(w * 0.2 * k / 12), h - int(h * 0.14 * (1 - k / 12)) + rng.randint(-12, 12)))
    pts += [(int(w * 0.2), h), (0, h)]
    cv2.fillPoly(out, [np.array(pts, np.int32)], (35, 35, 35))
    return scanner(out, rng), "png"


def worst_case(img: Img, rng: Rng) -> tuple[Img, str]:
    picks = rng.sample([coffee_stain, fold_crease, stamp_signature, handwritten_marks, crumpled, ink_smudge], 3)
    for f in picks:
        img, _ = f(img, rng)
    img = rotate(img, rng.uniform(-3, 3))
    ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 55])
    assert ok
    return cv2.imdecode(buf, cv2.IMREAD_COLOR), "jpg"


KINDS: dict[str, Callable[[Img, Rng], tuple[Img, str]]] = {
    f.__name__: f
    for f in (
        clean_scan,
        coffee_stain,
        water_damage,
        ink_smudge,
        fold_crease,
        crumpled,
        phone_photo,
        phone_photo_glare,
        hand_shadow,
        faded_thermal,
        stamp_signature,
        handwritten_marks,
        low_resolution,
        heavy_jpeg,
        upside_down,
        sideways,
        skewed,
        motion_blur,
        fax,
        photocopy,
        carbon_copy,
        watermark,
        punched_torn,
        worst_case,
    )
}


# ----------------------------------------------------------------------------------------- main
def single_page(pdf: Path) -> bool:
    doc = pdfium.PdfDocument(str(pdf))
    try:
        return len(doc) == 1
    finally:
        doc.close()


def build(src: Path, out: Path, kinds: list[str], limit: int, seed: int) -> None:
    pdfs = [p for p in sorted(src.glob("*.pdf")) if single_page(p)][:limit]
    for kind in kinds:
        d = out / kind
        d.mkdir(parents=True, exist_ok=True)
        for i, pdf in enumerate(pdfs):
            rng = random.Random(f"{seed}:{kind}:{i}")
            img, ext = KINDS[kind](render_page(pdf), rng)
            name = d / f"{pdf.stem}.scan.{ext}"
            params = [cv2.IMWRITE_JPEG_QUALITY, 82] if ext == "jpg" else []
            if not cv2.imwrite(str(name), img, params):
                raise RuntimeError(f"could not write {name}")
            shutil.copy(src / f"{pdf.stem}.golden.json", d / f"{pdf.stem}.golden.json")
    print(f"wrote {len(pdfs)} invoices x {len(kinds)} kinds to {out}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("src", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--kinds", default=",".join(KINDS))
    ap.add_argument("--limit", type=int, default=10)
    ap.add_argument("--seed", type=int, default=31)
    ap.add_argument("--evaluate", action="store_true")
    ap.add_argument("--skip-build", action="store_true", help="score images already in OUT")
    ap.add_argument("--json", type=Path)
    a = ap.parse_args()
    kinds = [k.strip() for k in a.kinds.split(",") if k.strip()]
    unknown = [k for k in kinds if k not in KINDS]
    if unknown:
        ap.error(f"unknown kinds: {unknown}; known: {list(KINDS)}")
    if not a.skip_build:
        build(a.src, a.out, kinds, a.limit, a.seed)
    if not a.evaluate:
        return 0
    sys.stdout.reconfigure(line_buffering=True)  # type: ignore[union-attr]  # one line per kind as it finishes
    sys.path.insert(0, str(Path(__file__).parent))
    from evaluate import evaluate  # same folder; not a package

    reports = {}
    print(
        f"\n{'kind':20s} {'fields':>7s} {'items':>7s} {'missing':>8s} {'wrong':>6s} {'wrongOK':>8s} {'autoBad':>8s}  routes"
    )
    for kind in kinds:
        rep = evaluate(a.out / kind, scans=True)
        reports[kind] = rep
        fa = rep["field_accuracy"]
        fields = [v for k, v in fa.items() if k != "line_items"]
        print(
            f"{kind:20s} {sum(fields) / max(1, len(fields)):7.1%} {fa.get('line_items', 0):7.1%} "
            f"{rep['missing']:8d} {rep['wrong']:6d} {len(rep['confidently_wrong']):8d} "
            f"{len(rep['auto_ready_with_wrong_value']):8d}  {rep['routes']}"
        )
    if a.json:
        a.json.write_text(json.dumps(reports, indent=2, default=str), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
