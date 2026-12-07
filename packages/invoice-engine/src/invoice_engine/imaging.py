"""Image quality assessment and adaptive preprocessing for scans and photographs.

Transformations are chosen from measured quality instead of applying everything: each step records why it
ran, and the original file is never modified (we operate on in-memory copies).
"""

from __future__ import annotations

from dataclasses import dataclass, field

import cv2
import numpy as np
from PIL import Image, ImageOps

TARGET_TEXT_HEIGHT_PX = 28  # OCR works best with x-height around 20-30 px
MAX_SIDE = 4200


@dataclass
class Quality:
    width: int
    height: int
    blur: float  # variance of Laplacian; < 60 is blurry
    contrast: float  # std-dev of grey levels
    background_unevenness: float  # spread of the estimated background (shadows / uneven light)
    noise: float
    skew_deg: float
    text_height_px: float
    document_quad: list[tuple[int, int]] | None = None  # 4 corners when a photographed page is found

    def as_dict(self) -> dict[str, float]:
        return {
            "width": self.width,
            "height": self.height,
            "blur": round(self.blur, 1),
            "contrast": round(self.contrast, 1),
            "background_unevenness": round(self.background_unevenness, 1),
            "noise": round(self.noise, 2),
            "skew_deg": round(self.skew_deg, 2),
            "text_height_px": round(self.text_height_px, 1),
        }


@dataclass
class Prepared:
    image: np.ndarray  # grayscale uint8, ready for OCR
    quality: Quality
    steps: list[str] = field(default_factory=list)
    scale: float = 1.0
    rotation: int = 0  # degrees applied clockwise (0/90/180/270)


def load_image(path: str) -> list[Image.Image]:
    """Load all frames of an image file (multi-page TIFF), honouring EXIF orientation."""
    frames: list[Image.Image] = []
    with Image.open(path) as im:
        n = getattr(im, "n_frames", 1)
        for i in range(n):
            im.seek(i)
            frame = ImageOps.exif_transpose(im.copy()) or im.copy()
            frames.append(frame.convert("RGB"))
    return frames


def to_gray(img: Image.Image | np.ndarray) -> np.ndarray:
    arr = np.asarray(img)
    if arr.ndim == 3:
        return cv2.cvtColor(arr, cv2.COLOR_RGB2GRAY)
    return arr.astype(np.uint8)


def estimate_skew(gray: np.ndarray) -> float:
    """Estimate text skew in degrees from the dominant orientation of text-like connected strokes."""
    small = gray
    scale = 1.0
    if max(gray.shape) > 1600:
        scale = 1600 / max(gray.shape)
        small = cv2.resize(gray, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    thr = cv2.threshold(small, 0, 255, cv2.THRESH_BINARY_INV | cv2.THRESH_OTSU)[1]
    # join characters into line blobs
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (max(15, small.shape[1] // 60), 3))
    blobs = cv2.dilate(thr, kernel, iterations=1)
    contours, _ = cv2.findContours(blobs, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    angles: list[float] = []
    weights: list[float] = []
    for c in contours:
        (_, _), (w, h), ang = cv2.minAreaRect(c)
        if w < h:
            w, h = h, w
            ang = ang - 90
        if w < small.shape[1] * 0.08 or h < 3 or w / max(h, 1) < 4:
            continue
        # OpenCV's minAreaRect angle convention differs between versions ((-90, 0] vs [0, 90)); fold any
        # value into (-45, 45] so both conventions give the same skew.
        ang = ((ang + 45.0) % 90.0) - 45.0
        angles.append(ang)
        weights.append(w)
    if not angles:
        return 0.0
    order = np.argsort(angles)
    a = np.array(angles)[order]
    wts = np.array(weights)[order]
    cum = np.cumsum(wts)
    return float(a[np.searchsorted(cum, cum[-1] / 2)])  # weighted median


def estimate_text_height(gray: np.ndarray) -> float:
    thr = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY_INV | cv2.THRESH_OTSU)[1]
    n, _, stats, _ = cv2.connectedComponentsWithStats(thr, connectivity=8)
    hs = [stats[i, cv2.CC_STAT_HEIGHT] for i in range(1, n) if 4 <= stats[i, cv2.CC_STAT_HEIGHT] <= gray.shape[0] / 20]
    return float(np.median(hs)) if hs else 0.0


def find_document_quad(gray: np.ndarray) -> list[tuple[int, int]] | None:
    """Detect a photographed page (4-corner contour covering most of the frame but not all of it)."""
    small_scale = 1000 / max(gray.shape)
    small = cv2.resize(gray, None, fx=small_scale, fy=small_scale) if small_scale < 1 else gray
    small_scale = min(small_scale, 1.0)
    blur = cv2.GaussianBlur(small, (5, 5), 0)
    edges = cv2.Canny(blur, 50, 150)
    edges = cv2.dilate(edges, np.ones((3, 3), np.uint8))
    contours, _ = cv2.findContours(edges, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    area = small.shape[0] * small.shape[1]
    for c in sorted(contours, key=cv2.contourArea, reverse=True)[:5]:
        peri = cv2.arcLength(c, True)
        approx = cv2.approxPolyDP(c, 0.02 * peri, True)
        a = cv2.contourArea(approx)
        if len(approx) == 4 and 0.35 * area < a < 0.97 * area:
            return [(int(p[0][0] / small_scale), int(p[0][1] / small_scale)) for p in approx]
    return None


def assess(gray: np.ndarray) -> Quality:
    h, w = gray.shape
    small = cv2.resize(gray, None, fx=0.5, fy=0.5) if max(h, w) > 2000 else gray
    blur = float(cv2.Laplacian(small, cv2.CV_64F).var())
    contrast = float(small.std())
    bg = cv2.medianBlur(cv2.dilate(small, np.ones((15, 15), np.uint8)), 21)
    unevenness = float(np.percentile(bg, 95) - np.percentile(bg, 5))
    noise = float(np.mean(np.abs(small.astype(np.int16) - cv2.medianBlur(small, 3).astype(np.int16))))
    return Quality(
        width=w,
        height=h,
        blur=blur,
        contrast=contrast,
        background_unevenness=unevenness,
        noise=noise,
        skew_deg=estimate_skew(gray),
        text_height_px=estimate_text_height(gray),
        document_quad=find_document_quad(gray),
    )


def _order_quad(pts: list[tuple[int, int]]) -> np.ndarray:
    p = np.array(pts, dtype=np.float32)
    s = p.sum(axis=1)
    d = np.diff(p, axis=1).ravel()
    return np.array([p[np.argmin(s)], p[np.argmin(d)], p[np.argmax(s)], p[np.argmax(d)]], dtype=np.float32)


def rotate_bound(gray: np.ndarray, angle: float) -> np.ndarray:
    h, w = gray.shape
    m = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1.0)
    cos, sin = abs(m[0, 0]), abs(m[0, 1])
    nw, nh = int(h * sin + w * cos), int(h * cos + w * sin)
    m[0, 2] += nw / 2 - w / 2
    m[1, 2] += nh / 2 - h / 2
    return cv2.warpAffine(gray, m, (nw, nh), flags=cv2.INTER_CUBIC, borderValue=255)


def prepare(img: Image.Image | np.ndarray, *, source_is_photo: bool = False) -> Prepared:
    gray = to_gray(img)
    q = assess(gray)
    steps: list[str] = ["grayscale"]
    scale = 1.0

    if source_is_photo and q.document_quad is not None:
        src = _order_quad(q.document_quad)
        wa = np.linalg.norm(src[0] - src[1])
        ha = np.linalg.norm(src[0] - src[3])
        dst = np.array([[0, 0], [wa, 0], [wa, ha], [0, ha]], dtype=np.float32)
        gray = cv2.warpPerspective(gray, cv2.getPerspectiveTransform(src, dst), (int(wa), int(ha)), borderValue=255)
        steps.append("perspective_correction")

    if q.background_unevenness > 60:
        bg = cv2.medianBlur(cv2.dilate(gray, np.ones((7, 7), np.uint8)), 31)
        gray = cv2.divide(gray, bg, scale=255)
        steps.append("shadow_reduction")

    if q.contrast < 45:
        gray = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(gray)
        steps.append("contrast_enhancement")

    if q.noise > 6:
        gray = cv2.fastNlMeansDenoising(gray, None, h=12, templateWindowSize=7, searchWindowSize=21)
        steps.append("noise_reduction")

    if 0.15 < abs(q.skew_deg) < 20:
        gray = rotate_bound(gray, q.skew_deg)
        steps.append(f"deskew({q.skew_deg:.2f})")

    if 0 < q.text_height_px < TARGET_TEXT_HEIGHT_PX * 0.6:
        scale = min(TARGET_TEXT_HEIGHT_PX / q.text_height_px, MAX_SIDE / max(gray.shape))
        if scale > 1.05:
            gray = cv2.resize(gray, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
            steps.append(f"upscale({scale:.2f})")
        else:
            scale = 1.0
    elif max(gray.shape) > MAX_SIDE:
        scale = MAX_SIDE / max(gray.shape)
        gray = cv2.resize(gray, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
        steps.append(f"downscale({scale:.2f})")

    return Prepared(image=gray, quality=q, steps=steps, scale=scale)


def rotate_quadrant(gray: np.ndarray, degrees: int) -> np.ndarray:
    if degrees == 90:
        return cv2.rotate(gray, cv2.ROTATE_90_CLOCKWISE)
    if degrees == 180:
        return cv2.rotate(gray, cv2.ROTATE_180)
    if degrees == 270:
        return cv2.rotate(gray, cv2.ROTATE_90_COUNTERCLOCKWISE)
    return gray


def average_hash(img: Image.Image | np.ndarray, size: int = 16) -> str:
    """Perceptual (average) hash for visual duplicate detection of rescans."""
    gray = to_gray(img)
    small = cv2.resize(gray, (size, size), interpolation=cv2.INTER_AREA)
    bits = (small > small.mean()).flatten()
    return "".join("1" if b else "0" for b in bits)


def hamming(a: str, b: str) -> int:
    return sum(x != y for x, y in zip(a, b, strict=False)) + abs(len(a) - len(b))
