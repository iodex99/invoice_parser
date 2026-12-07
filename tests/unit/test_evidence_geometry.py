"""Evidence boxes of OCR'd pages must land on the original page the reviewer sees, not on the deskewed, resized or
rotated copy the OCR read."""

from __future__ import annotations

import cv2
import numpy as np
import pytest
from invoice_engine.imaging import map_box, normalized_to_source, prepare, quadrant_matrix, rotate_quadrant


@pytest.mark.parametrize("deg", [0, 90, 180, 270])
def test_quadrant_matrix_matches_opencv_rotation(deg: int) -> None:
    w, h = 300, 200
    img = np.full((h, w), 255, np.uint8)
    img[30:34, 50:54] = 0  # a 4x4 dot centred at (52, 32)
    rot = rotate_quadrant(img, deg)
    ys, xs = np.nonzero(rot < 128)
    found = np.array([xs.mean() + 0.5, ys.mean() + 0.5])  # pixel centres
    q = quadrant_matrix(deg, w, h) @ np.array([52.0, 32.0, 1.0])
    assert np.allclose(found, q[:2], atol=0.6), (deg, found, q)


def _skewed_page(angle: float) -> np.ndarray:
    img = np.full((1400, 1000), 255, np.uint8)
    for y in range(100, 1300, 40):
        cv2.rectangle(img, (80, y), (900, y + 8), 0, -1)  # thin "text" lines: triggers upscaling too
    m = cv2.getRotationMatrix2D((500, 700), angle, 1.0)
    return cv2.warpAffine(img, m, (1000, 1400), borderValue=255)


@pytest.mark.parametrize("angle", [-3.0, 2.0])
def test_prepare_transform_reproduces_the_processed_image(angle: float) -> None:
    src = _skewed_page(angle)
    prep = prepare(src)
    assert any(s.startswith("deskew") for s in prep.steps), prep.steps
    h, w = prep.image.shape
    warped = cv2.warpPerspective(src, prep.transform, (w, h), flags=cv2.INTER_LINEAR, borderValue=255)
    # the recorded transform must explain the processed image (same geometry, up to filtering)
    diff = np.abs(warped.astype(int) - prep.image.astype(int))
    assert np.mean(diff) < 6, np.mean(diff)


def test_normalized_round_trip() -> None:
    t = np.array([[2.0, 0.0, 10.0], [0.0, 2.0, 20.0], [0.0, 0.0, 1.0]])  # scale 2 and shift
    m = normalized_to_source(t, (2020, 2040), (1000, 1000))
    # processed pixel (210, 420) <- source pixel (100, 200)
    x0, y0, x1, y1 = map_box(m, 210 / 2020, 420 / 2040, 410 / 2020, 620 / 2040)
    assert np.allclose([x0, y0, x1, y1], [0.1, 0.2, 0.2, 0.3], atol=1e-9)


def _text_page() -> tuple[np.ndarray, tuple[float, float, float, float]]:
    """A white page with a few lines of text; returns it and the pixel box of the GSTIN token."""
    from PIL import Image, ImageDraw, ImageFont

    img = Image.new("L", (1240, 1754), 255)
    try:
        font = ImageFont.truetype("arial.ttf", 34)
    except OSError:
        font = ImageFont.load_default(size=34)
    d = ImageDraw.Draw(img)
    lines = [
        "TAX INVOICE",
        "Sharma Traders Private Limited",
        "GSTIN 27AAKFS4821M1Z5",
        "Invoice No SI/2026/0042  Date 12-04-2026",
        "Steel brackets 120 Nos 450.00",
        "Copper wire 40 Kg 812.50",
        "Taxable value 86500.00  CGST 7785.00  SGST 7785.00",
        "Grand total 102070.00",
    ]
    box = (0.0, 0.0, 0.0, 0.0)
    y = 160
    for line in lines:
        d.text((120, y), line, fill=0, font=font)
        if line.startswith("GSTIN"):
            x0 = 120 + d.textlength("GSTIN ", font=font)
            bx = d.textbbox((x0, y), "27AAKFS4821M1Z5", font=font)
            box = (float(bx[0]), float(bx[1]), float(bx[2]), float(bx[3]))
        y += 90
    return np.array(img), box


@pytest.mark.slow
@pytest.mark.ocr
@pytest.mark.parametrize("case", ["skew", "rotated"])
def test_ocr_word_boxes_map_back_to_the_original_page(case: str) -> None:
    from invoice_engine.pipeline import PipelineOptions, _ocr_image, _to_source

    page, (bx0, by0, bx1, by1) = _text_page()
    h, w = page.shape
    centre = np.array([(bx0 + bx1) / 2, (by0 + by1) / 2, 1.0])
    if case == "skew":
        m = cv2.getRotationMatrix2D((w / 2, h / 2), 2.5, 1.0)
        src = cv2.warpAffine(page, m, (w, h), borderValue=255)
        truth = np.vstack([m, [0, 0, 1]]) @ centre
        sw, sh = w, h
    else:  # scanned sideways: the OCR has to turn the page upright first
        src = rotate_quadrant(page, 270)
        truth = quadrant_matrix(270, w, h) @ centre
        sw, sh = h, w
    o = _ocr_image(src, None, PipelineOptions(), photo=False)
    if case == "rotated":
        assert o.rotation == 90
    words = [wd for wd in o.words if "27AAKFS4821M1Z5" in wd.text.replace(" ", "")]
    assert words, [wd.text for wd in o.words]
    _to_source(words, o.to_source)
    wd = words[0]
    cx, cy = (wd.x0 + wd.x1) / 2 * sw, (wd.y0 + wd.y1) / 2 * sh
    assert abs(cx - truth[0]) < 25 and abs(cy - truth[1]) < 15, (case, (cx, cy), truth[:2])
    # without the mapping the box would be somewhere else entirely for a rotated page
    assert wd.x0 * sw <= truth[0] <= wd.x1 * sw and wd.y0 * sh <= truth[1] <= wd.y1 * sh
