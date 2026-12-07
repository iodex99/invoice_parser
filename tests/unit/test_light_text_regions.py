"""White text on a dark band is turned into dark text on a light ground before OCR; shadows and desks are not."""

from __future__ import annotations

import cv2
import numpy as np
from invoice_engine.imaging import invert_light_text_regions, prepare


def _page() -> np.ndarray:
    page = np.full((1400, 1000), 250, np.uint8)
    for y in range(500, 1300, 40):
        cv2.putText(page, "Corrugated Box 5 Ply   48191010   38.75", (60, y), cv2.FONT_HERSHEY_SIMPLEX, 0.9, 20, 2)
    return page


def test_white_text_on_a_dark_band_is_inverted() -> None:
    page = _page()
    page[40:240, :] = 70  # a coloured header band, as grey
    cv2.putText(page, "KAVERI ELECTRICALS PVT LTD", (60, 120), cv2.FONT_HERSHEY_SIMPLEX, 1.6, 245, 4)
    cv2.putText(page, "Invoice # KAV/25-26/0102", (60, 200), cv2.FONT_HERSHEY_SIMPLEX, 1.2, 245, 3)
    out = invert_light_text_regions(page)
    assert out is not None
    band = out[60:220, 40:960]
    assert np.median(band) > 150  # the ground is light now
    assert band.min() < 40  # and the letters are dark
    assert np.array_equal(out[500:1300], page[500:1300])  # the rest of the page is untouched
    assert "invert_light_text" in prepare(page).steps


def test_plain_pages_shadows_and_desks_are_left_alone() -> None:
    assert invert_light_text_regions(_page()) is None
    shadow = _page()
    shadow[:, :300] = (shadow[:, :300] * 0.4).astype(np.uint8)  # a hand's shadow darkens text and paper alike
    assert invert_light_text_regions(shadow) is None
    desk = np.full((1600, 1200), 60, np.uint8)  # a photographed page lying on a dark desk
    desk[100:1500, 100:1100] = _page()
    assert invert_light_text_regions(desk) is None


def _photo(band: bool) -> np.ndarray:
    """A page on a dark desk; with ``band`` its top is a dark header band holding white letters, which the
    outline search cannot tell from the desk."""
    page = _page()
    if band:
        page[:260, :] = 45
        cv2.putText(page, "KAVERI ELECTRICALS PVT LTD", (60, 110), cv2.FONT_HERSHEY_SIMPLEX, 1.6, 240, 4)
        cv2.putText(page, "Invoice # KAV/25-26/0102", (60, 210), cv2.FONT_HERSHEY_SIMPLEX, 1.2, 240, 3)
    desk = np.full((1800, 1400), 50, np.uint8)
    desk[200:1600, 200:1200] = page
    return desk


def test_a_photo_keeps_its_dark_header_band() -> None:
    from invoice_engine.imaging import find_document_quad

    plain = find_document_quad(_photo(band=False))
    assert plain is not None
    assert min(y for _, y in plain[:2]) <= 205  # the paper's own top edge: nothing to extend

    banded = find_document_quad(_photo(band=True))
    assert banded is not None
    top = max(y for _, y in banded[:2])
    assert top < 265, banded  # the band's first letters (from about y=270 in the frame) stay inside the page
