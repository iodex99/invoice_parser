"""Quick checks on a phone photo of a paper invoice, made while the person is still holding the phone.

The full reading takes several seconds and happens later in the queue. These checks take a second or two and
catch the problems a retake fixes: a dark room, a shaken or out-of-focus camera, a page too far away, glare. They
only advise. Nothing here changes the photo, and a photo with a warning can still be sent.

Thresholds come from the synthetic damage set (docs/OCR_BENCHMARK.md): every phone photo kind there passes, and
the "retake" limits sit where reading broke down in calibration.
"""

from __future__ import annotations

import io
from dataclasses import dataclass, field
from enum import StrEnum

import cv2
import numpy as np
from PIL import Image, ImageOps

from .imaging import estimate_motion_blur, estimate_text_height

# Larger photos are refused outright: a phone camera gives 12-50 megapixels.
MAX_PIXELS = 80_000_000
MIN_PIXELS = 500_000  # the damage set's low-resolution pages (just under 1 MP) still read 97% of header fields
# Text height (median ink blob, in pixels of the original photo).
TOO_FAR_PX = 8.0
FAR_PX = 11.0
# Width of text edges (Gaussian sigma) as a share of text height. Sharp scans and photos in the damage set measure
# 0.07-0.11. Phone photos blurred so text edges spread by 0.10 of the text height still read (99% of header
# fields); at 0.15 header fields fell to 82% and line items to 61%. Measured edges are about 0.16 and above there.
BLURRY = 0.16
SOFT = 0.13
# Brightest tenth of the photo (paper) below this: too dark to read.
TOO_DARK = 100.0
DIM = 140.0
# A blown-out patch on paper that is not itself white, as a share of the frame.
GLARE_SHARE = 0.004


class Severity(StrEnum):
    RETAKE = "retake"  # reading will very likely fail
    WARNING = "warning"  # reading may lose some values


@dataclass
class Problem:
    code: str
    severity: Severity
    message: str


@dataclass
class PhotoCheck:
    width: int
    height: int
    problems: list[Problem] = field(default_factory=list)
    metrics: dict[str, float] = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        """No problem that calls for a retake."""
        return not any(p.severity == Severity.RETAKE for p in self.problems)


class UnreadablePhoto(ValueError):
    """The bytes are not an image this check can open."""


def load_photo(data: bytes) -> np.ndarray:
    """Decode a JPEG or PNG photo to grayscale, upright as the phone saw it (EXIF orientation applied)."""
    try:
        with Image.open(io.BytesIO(data)) as im:
            if im.format not in {"JPEG", "PNG"}:
                raise UnreadablePhoto("Only JPEG and PNG photos are accepted.")
            if im.width * im.height > MAX_PIXELS:
                raise UnreadablePhoto("The photo is too large.")
            upright = ImageOps.exif_transpose(im) or im
            return np.asarray(upright.convert("L"))
    except (OSError, Image.DecompressionBombError, SyntaxError) as e:
        raise UnreadablePhoto("The photo could not be opened.") from e


def _edge_blur(gray: np.ndarray, text_height: float) -> float | None:
    """How wide text edges are, as a Gaussian sigma in pixels.

    A step of contrast C blurred by sigma has a steepest slope of C / (sigma * sqrt(2 pi)). The local contrast comes
    from the range in a window about 1.5 text heights wide; the steepest edges (lowest range-to-slope ratios) give
    the estimate. None when the photo has too few strong edges to judge.
    """
    f = gray.astype(np.float32)
    gx = cv2.Sobel(f, cv2.CV_32F, 1, 0, ksize=3) / 8.0
    gy = cv2.Sobel(f, cv2.CV_32F, 0, 1, ksize=3) / 8.0
    slope = np.sqrt(gx * gx + gy * gy)
    k = max(9, int(1.5 * text_height)) | 1
    window = np.ones((k, k), np.uint8)
    contrast = cv2.dilate(gray, window).astype(np.float32) - cv2.erode(gray, window).astype(np.float32)
    edges = (contrast > 40) & (slope > 0)
    if int(edges.sum()) < 500:
        return None
    return float(np.percentile(contrast[edges] / slope[edges], 5)) / float(np.sqrt(2 * np.pi))


def _glare_share(gray: np.ndarray) -> float:
    """Largest blown-out patch, as a share of the frame, when the paper around it is not itself pure white."""
    small = cv2.resize(gray, None, fx=1000 / max(gray.shape), fy=1000 / max(gray.shape), interpolation=cv2.INTER_AREA)
    light = small[small > np.percentile(small, 40)]
    paper = float(np.median(light)) if light.size else 255.0
    if paper >= 240:  # scanner-white paper: saturation is the paper, not a reflection
        return 0.0
    n, _, stats, _ = cv2.connectedComponentsWithStats((small >= 250).astype(np.uint8), connectivity=8)
    biggest = max((int(stats[i, cv2.CC_STAT_AREA]) for i in range(1, n)), default=0)
    return biggest / small.size


def check_photo(gray: np.ndarray) -> PhotoCheck:
    h, w = gray.shape
    out = PhotoCheck(width=w, height=h)
    # Work on at most 2000 px for speed; text height is reported in pixels of the original.
    scale = min(1.0, 2000 / max(h, w))
    small = cv2.resize(gray, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA) if scale < 1 else gray
    th_small = estimate_text_height(small)
    th = th_small / scale
    paper = float(np.percentile(small, 90))
    out.metrics = {"text_height_px": round(th, 1), "paper_level": round(paper, 1)}

    def add(code: str, severity: Severity, message: str) -> None:
        out.problems.append(Problem(code, severity, message))

    if w * h < MIN_PIXELS:
        add("low_resolution", Severity.RETAKE, "The photo has too few pixels. Use the phone's main camera.")
    if paper < TOO_DARK:
        add("too_dark", Severity.RETAKE, "Too dark. Turn on a light or move to a brighter place.")
        return out  # nothing else can be judged on a dark photo
    if paper < DIM:
        add("dim", Severity.WARNING, "A little dark. More light will help.")
    if th_small <= 0:
        add("no_text", Severity.RETAKE, "No printed text found. Fit the whole invoice in the frame.")
        return out
    if th < TOO_FAR_PX:
        add("too_far", Severity.RETAKE, "The text is too small. Move the phone closer to the invoice.")
    elif th < FAR_PX:
        add("far", Severity.WARNING, "The text is small. Moving closer will help.")

    sigma = _edge_blur(small, th_small)
    blur = sigma / th_small if sigma is not None else 0.0
    out.metrics["edge_blur"] = round(blur, 3)
    motion = estimate_motion_blur(small)
    if motion is not None:  # it is undone before reading, but a long shake still loses detail
        out.metrics["motion_px"] = round(motion.length_px / scale, 1)
        add("shaken", Severity.WARNING, "The phone moved during the photo. Hold it still, or rest your elbows.")
    if blur >= BLURRY:
        add("blurry", Severity.RETAKE, "Out of focus. Tap the invoice on the screen to focus, then take it again.")
    elif blur >= SOFT:
        add("soft", Severity.WARNING, "Slightly out of focus. Tap the invoice on the screen to focus.")

    glare = _glare_share(small)
    out.metrics["glare_share"] = round(glare, 4)
    if glare >= GLARE_SHARE:
        add("glare", Severity.WARNING, "Light is reflecting off the paper. Tilt the phone or turn off the flash.")
    return out
