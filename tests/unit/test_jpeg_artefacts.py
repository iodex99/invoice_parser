"""Pages once saved as heavily compressed JPEGs: recognised by their "JPEG ghost" and smoothed before OCR. Pages
saved at ordinary quality, sharp scans and photos must be left alone. Synthetic only."""

from __future__ import annotations

import cv2
import numpy as np
import pytest
from invoice_engine.imaging import jpeg_ghost_quality, prepare, reduce_jpeg_artefacts


def _page() -> np.ndarray:
    page = np.full((1400, 1000), 255, np.uint8)
    rng = np.random.default_rng(5)
    words = ["Stretch", "Wrap", "Film", "4,560.00", "GSTIN", "27AAKFS4821M1ZQ", "Invoice", "No.", "SHR/25-26/0101"]
    for row in range(40):
        line = " ".join(rng.choice(words, 4))
        cv2.putText(page, line, (40, 60 + row * 32), cv2.FONT_HERSHEY_SIMPLEX, 0.7, 0, 2, cv2.LINE_AA)
    # a little scanner noise and a grey paper tone, as on a real scan
    noisy = page.astype(np.float32) * 0.9 + 18 + rng.normal(0, 3, page.shape)
    return np.clip(noisy, 0, 255).astype(np.uint8)


def _jpeg(gray: np.ndarray, quality: int) -> np.ndarray:
    ok, buf = cv2.imencode(".jpg", gray, [cv2.IMWRITE_JPEG_QUALITY, quality])
    assert ok
    out = cv2.imdecode(buf, cv2.IMREAD_GRAYSCALE)
    assert out is not None
    return out


@pytest.mark.parametrize("quality", [15, 20, 25])
def test_a_heavily_compressed_page_is_recognised(quality: int) -> None:
    found = jpeg_ghost_quality(_jpeg(_page(), quality))
    assert found is not None
    assert abs(found - quality) <= 5


def test_it_is_still_recognised_after_being_saved_again_at_a_milder_quality() -> None:
    # A forwarded photo: squeezed hard once, then saved again by a scanner app at 82.
    assert jpeg_ghost_quality(_jpeg(_jpeg(_page(), 20), 82)) is not None


def test_ordinary_pages_are_left_alone() -> None:
    page = _page()
    assert jpeg_ghost_quality(page) is None
    assert jpeg_ghost_quality(_jpeg(page, 85)) is None
    assert jpeg_ghost_quality(_jpeg(page, 70)) is None
    assert jpeg_ghost_quality(np.full((100, 100), 255, np.uint8)) is None  # too small to judge


def test_smoothing_reduces_block_edges_and_keeps_the_shape() -> None:
    clean = _page()
    squeezed = _jpeg(clean, 15)
    smoothed = reduce_jpeg_artefacts(squeezed)
    assert smoothed.shape == squeezed.shape

    def block_edges(img: np.ndarray) -> float:
        # the jump across 8x8 block boundaries, against the jump inside blocks
        d = np.abs(np.diff(img.astype(np.float32), axis=1))
        return float(d[:, 7::8].mean() / max(d.mean(), 1e-6))

    assert block_edges(smoothed) < block_edges(squeezed)


def test_prepare_records_the_step_only_for_a_heavily_compressed_page() -> None:
    assert any(s.startswith("jpeg_artefact_reduction(") for s in prepare(_jpeg(_page(), 20)).steps)
    assert not any(s.startswith("jpeg_artefact_reduction(") for s in prepare(_jpeg(_page(), 90)).steps)
