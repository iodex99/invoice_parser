"""Straight-line motion blur: detected from the cepstrum, measured and undone before OCR. Pages that are sharp,
out of focus or faded must be left alone. Synthetic only."""

from __future__ import annotations

import cv2
import numpy as np
import pytest
from invoice_engine.imaging import estimate_motion_blur, prepare, remove_motion_blur


def _page() -> np.ndarray:
    page = np.full((1400, 1000), 255, np.uint8)
    rng = np.random.default_rng(3)
    words = ["Stretch", "Wrap", "Film", "4,560.00", "GSTIN", "27AAKFS4821M1ZQ", "Invoice", "No.", "SHR/25-26/0101"]
    for row in range(40):
        line = " ".join(rng.choice(words, 4))
        cv2.putText(page, line, (40, 60 + row * 32), cv2.FONT_HERSHEY_SIMPLEX, 0.7, 0, 2, cv2.LINE_AA)
    return page


def _blur(page: np.ndarray, length: int, angle: float) -> np.ndarray:
    k = np.zeros((length, length), np.float32)
    k[length // 2, :] = 1
    k = cv2.warpAffine(k, cv2.getRotationMatrix2D((length / 2, length / 2), angle, 1.0), (length, length))
    return cv2.filter2D(page, -1, k / k.sum())


def _axis_diff(a: float, b: float) -> float:
    d = abs(a - b) % 180
    return min(d, 180 - d)


@pytest.mark.parametrize(("length", "angle"), [(9, 0.0), (11, 20.0), (8, -25.0)])
def test_straight_line_blur_is_detected_and_measured(length: int, angle: float) -> None:
    mb = estimate_motion_blur(_blur(_page(), length, angle))
    assert mb is not None
    assert abs(mb.length_px - length) <= 1.5
    # cv2's rotation is anticlockwise on screen, image y grows downwards
    assert _axis_diff(mb.angle_deg, -angle) <= 8


def test_a_sharp_page_an_out_of_focus_page_and_a_short_shake_are_left_alone() -> None:
    page = _page()
    assert estimate_motion_blur(page) is None
    assert estimate_motion_blur(cv2.GaussianBlur(page, (0, 0), 1.5)) is None
    assert estimate_motion_blur(_blur(page, 3, 10.0)) is None
    faded = (page.astype(np.float32) * 0.35 + 160).astype(np.uint8)
    assert estimate_motion_blur(faded) is None


def test_removing_the_blur_brings_the_page_back_towards_the_original() -> None:
    page = _page()
    blurred = _blur(page, 10, 15.0)
    mb = estimate_motion_blur(blurred)
    assert mb is not None
    fixed = remove_motion_blur(blurred, mb)
    assert fixed.shape == page.shape

    def err(img: np.ndarray) -> float:
        return float(np.mean(np.abs(img.astype(np.float32) - page.astype(np.float32))[50:-50, 50:-50]))

    assert err(fixed) < 0.75 * err(blurred)


def test_prepare_removes_motion_blur_only_when_there_is_some() -> None:
    page = _page()
    assert any(s.startswith("motion_deblur(") for s in prepare(_blur(page, 10, 15.0), source_is_photo=True).steps)
    assert not any(s.startswith("motion_deblur(") for s in prepare(page, source_is_photo=True).steps)
