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
    # 3x3 projective matrix taking a pixel of the input image to the same point in ``image`` (perspective
    # correction, deskew and resizing combined). Used to put evidence boxes back on the original page.
    transform: np.ndarray = field(default_factory=lambda: np.eye(3))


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
        if len(approx) == 4 and 0.35 * area < a < 0.97 * area and _surroundings_differ(small, approx):
            quad = _extend_over_bands(small, _order_quad([(int(p[0][0]), int(p[0][1])) for p in approx]))
            return [(int(x / small_scale), int(y / small_scale)) for x, y in quad]
    return None


def _has_light_marks(small: np.ndarray, poly: np.ndarray) -> bool:
    """White letters on a dark ground inside the polygon (a header band), as opposed to a plain desk."""
    mask = np.zeros(small.shape[:2], np.uint8)
    cv2.fillConvexPoly(mask, poly.astype(np.int32), 255)
    px = small[mask > 0]
    if px.size < 50:
        return False
    med = float(np.median(px))
    return med < 150 and float(np.mean(px > med + 60)) >= 0.015


def _extend_over_bands(small: np.ndarray, quad: np.ndarray) -> np.ndarray:
    """A dark header or footer band at the page edge blends into the desk, so the outline found stops at the band and
    the warp would crop it off. Walk outwards from each of those edges in thin strips and move the edge past the last
    strip holding white text; a desk has none, and blank lines inside a band are bridged."""
    h, w = small.shape[:2]
    q = quad.astype(np.float32).copy()  # tl, tr, br, bl
    for a, b, c, d in ((0, 1, 3, 2), (3, 2, 0, 1)):  # top edge (away from the bottom), bottom edge (away from the top)
        da, db = q[a] - q[c], q[b] - q[d]
        ua = da / max(1e-6, float(np.linalg.norm(da))) * 0.01 * h
        ub = db / max(1e-6, float(np.linalg.norm(db))) * 0.01 * h
        last, empty = 0, 0
        for k in range(1, 40):
            pa0, pb0, pa1, pb1 = q[a] + ua * (k - 1), q[b] + ub * (k - 1), q[a] + ua * k, q[b] + ub * k
            if not all(0 <= pt[0] < w and 0 <= pt[1] < h for pt in (pa1, pb1)):
                break
            if _has_light_marks(small, np.array([pa0, pb0, pb1, pa1])):
                last, empty = k, 0
            else:
                empty += 1
                if empty >= 6:
                    break
        if last:
            k = min(last + 1, 39)
            na, nb = q[a] + ua * k, q[b] + ub * k
            if all(0 <= pt[0] < w and 0 <= pt[1] < h for pt in (na, nb)):
                q[a], q[b] = na, nb
            else:
                q[a], q[b] = q[a] + ua * last, q[b] + ub * last
    return q


def _surroundings_differ(small: np.ndarray, quad: np.ndarray) -> bool:
    """A photographed page lies on something darker than its paper. A box printed on the page (the ruled frame of
    a Tally-style invoice) has the same white paper on both sides: correcting to it would crop the title and
    letterhead printed outside it."""
    mask = np.zeros(small.shape[:2], np.uint8)
    cv2.fillConvexPoly(mask, quad.reshape(-1, 2).astype(np.int32), 255)
    inside, outside = small[mask > 0], small[mask == 0]
    if outside.size < 0.02 * small.size:
        return True
    return float(np.median(outside)) < float(np.median(inside)) - 25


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


def _rotation_bound_matrix(h: int, w: int, angle: float) -> tuple[np.ndarray, int, int]:
    m = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1.0)
    cos, sin = abs(m[0, 0]), abs(m[0, 1])
    nw, nh = int(h * sin + w * cos), int(h * cos + w * sin)
    m[0, 2] += nw / 2 - w / 2
    m[1, 2] += nh / 2 - h / 2
    return m, nw, nh


def rotate_bound(gray: np.ndarray, angle: float) -> np.ndarray:
    h, w = gray.shape
    m, nw, nh = _rotation_bound_matrix(h, w, angle)
    return cv2.warpAffine(gray, m, (nw, nh), flags=cv2.INTER_CUBIC, borderValue=255)


def _affine3(m: np.ndarray) -> np.ndarray:
    return np.vstack([m, [0.0, 0.0, 1.0]])


def _resize_matrix(before: tuple[int, ...], after: tuple[int, ...]) -> np.ndarray:
    (h0, w0), (h1, w1) = before[:2], after[:2]
    return np.diag([w1 / w0, h1 / h0, 1.0])


def quadrant_matrix(degrees: int, w: int, h: int) -> np.ndarray:
    """Pixel of a ``w`` x ``h`` image -> pixel of the same image after ``rotate_quadrant(degrees)``."""
    if degrees == 90:  # clockwise: (x, y) -> (h - y, x)
        return np.array([[0.0, -1.0, h], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]])
    if degrees == 180:
        return np.array([[-1.0, 0.0, w], [0.0, -1.0, h], [0.0, 0.0, 1.0]])
    if degrees == 270:  # counter-clockwise: (x, y) -> (y, w - x)
        return np.array([[0.0, 1.0, 0.0], [-1.0, 0.0, w], [0.0, 0.0, 1.0]])
    return np.eye(3)


def normalized_to_source(
    transform: np.ndarray, processed_size: tuple[int, int], source_size: tuple[int, int]
) -> np.ndarray:
    """3x3 matrix taking page-relative (0..1) coordinates of the processed image back to page-relative
    coordinates of the source image. ``transform`` maps source pixels to processed pixels; sizes are (w, h)."""
    (pw, ph), (sw, sh) = processed_size, source_size
    to_px = np.diag([float(pw), float(ph), 1.0])
    from_px = np.diag([1.0 / sw, 1.0 / sh, 1.0])
    return np.asarray(from_px @ np.linalg.inv(transform) @ to_px)


def map_box(m: np.ndarray, x0: float, y0: float, x1: float, y1: float) -> tuple[float, float, float, float]:
    """Map a page-relative box through a 3x3 matrix; returns the enclosing upright box, clamped to the page."""
    pts = np.array([[x0, y0, 1.0], [x1, y0, 1.0], [x1, y1, 1.0], [x0, y1, 1.0]]).T
    q = m @ pts
    xs, ys = q[0] / q[2], q[1] / q[2]
    return _clamp01(xs.min()), _clamp01(ys.min()), _clamp01(xs.max()), _clamp01(ys.max())


def _clamp01(v: float) -> float:
    return float(min(1.0, max(0.0, float(v))))


def invert_light_text_regions(gray: np.ndarray) -> np.ndarray | None:
    """Turn light-on-dark regions (a coloured header band with white text) into dark text on a light ground.

    OCR reads such text poorly, and shadow reduction would wash it out. A region counts only when it is large,
    dark, and holds clearly more light marks than dark ones: a desk around a photographed page, a shadow or a
    punched hole has none. Returns None when there is nothing to turn."""
    s = min(1.0, 1000 / max(gray.shape))
    small = cv2.resize(gray, None, fx=s, fy=s, interpolation=cv2.INTER_AREA) if s < 1 else gray
    dark = (cv2.medianBlur(small, 41) < 120).astype(np.uint8)
    n, lab, stats, _ = cv2.connectedComponentsWithStats(dark)
    keep = np.zeros_like(dark)
    for i in range(1, n):
        if stats[i, cv2.CC_STAT_AREA] < 0.01 * small.size:
            continue
        region = small[lab == i]
        med = float(np.median(region))
        light, darker = float(np.mean(region > med + 60)), float(np.mean(region < med - 60))
        if light >= 0.02 and light > 5 * darker:
            keep[lab == i] = 1
    if not keep.any():
        return None
    # the band itself, with sharp edges: light strokes removed by an opening, then the dark ground
    band = (cv2.morphologyEx(small, cv2.MORPH_OPEN, np.ones((7, 7), np.uint8)) < 150).astype(np.uint8)
    mask = cv2.resize(band & keep, (gray.shape[1], gray.shape[0]), interpolation=cv2.INTER_NEAREST).astype(bool)
    out = gray.copy()
    out[mask] = 255 - out[mask]
    return out


def prepare(img: Image.Image | np.ndarray, *, source_is_photo: bool = False) -> Prepared:
    gray = to_gray(img)
    q = assess(gray)
    steps: list[str] = ["grayscale"]
    scale = 1.0
    transform = np.eye(3)

    if source_is_photo and q.document_quad is not None:
        src = _order_quad(q.document_quad)
        wa = np.linalg.norm(src[0] - src[1])
        ha = np.linalg.norm(src[0] - src[3])
        dst = np.array([[0, 0], [wa, 0], [wa, ha], [0, ha]], dtype=np.float32)
        persp = cv2.getPerspectiveTransform(src, dst)
        gray = cv2.warpPerspective(gray, persp, (int(wa), int(ha)), borderValue=255)
        transform = persp @ transform
        steps.append("perspective_correction")

    inverted = invert_light_text_regions(gray)
    if inverted is not None:
        gray = inverted
        steps.append("invert_light_text")
        q.background_unevenness = assess(gray).background_unevenness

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
        m, nw, nh = _rotation_bound_matrix(gray.shape[0], gray.shape[1], q.skew_deg)
        gray = cv2.warpAffine(gray, m, (nw, nh), flags=cv2.INTER_CUBIC, borderValue=255)
        transform = _affine3(m) @ transform
        steps.append(f"deskew({q.skew_deg:.2f})")

    if 0 < q.text_height_px < TARGET_TEXT_HEIGHT_PX * 0.6:
        scale = min(TARGET_TEXT_HEIGHT_PX / q.text_height_px, MAX_SIDE / max(gray.shape))
        if scale > 1.05:
            before = gray.shape
            gray = cv2.resize(gray, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
            transform = _resize_matrix(before, gray.shape) @ transform
            steps.append(f"upscale({scale:.2f})")
        else:
            scale = 1.0
    elif max(gray.shape) > MAX_SIDE:
        scale = MAX_SIDE / max(gray.shape)
        before = gray.shape
        gray = cv2.resize(gray, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
        transform = _resize_matrix(before, gray.shape) @ transform
        steps.append(f"downscale({scale:.2f})")

    return Prepared(image=gray, quality=q, steps=steps, scale=scale, transform=transform)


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
