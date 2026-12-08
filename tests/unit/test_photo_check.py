"""The quick photo check run while the person is still holding the phone (invoice_engine.capture)."""

from __future__ import annotations

import io
from pathlib import Path
from types import ModuleType

import cv2
import numpy as np
import pytest
from invoice_engine.capture import Severity, UnreadablePhoto, check_photo, load_photo
from PIL import Image


@pytest.fixture(scope="module")
def page(synth: ModuleType, tmp_path_factory: pytest.TempPathFactory) -> np.ndarray:
    """A synthetic invoice rasterised at 200 dpi (text about 17 px tall), grayscale."""
    tmp = tmp_path_factory.mktemp("photo-check")
    spec = synth.build_corpus(4, 4242)[0]
    pdf, png = tmp / "inv.pdf", tmp / "inv.png"
    synth.render(spec, pdf)
    synth.rasterize(pdf, png)
    return cv2.imread(str(png), cv2.IMREAD_GRAYSCALE)


def codes(gray: np.ndarray) -> set[str]:
    return {p.code for p in check_photo(gray).problems}


def test_a_sharp_page_passes(page: np.ndarray) -> None:
    c = check_photo(page)
    assert c.ok and c.problems == [], c.problems
    assert 12 < c.metrics["text_height_px"] < 25


def test_out_of_focus_page_asks_for_a_retake(page: np.ndarray) -> None:
    c = check_photo(cv2.GaussianBlur(page, (0, 0), 5))
    assert not c.ok and "blurry" in {p.code for p in c.problems}
    blurry = next(p for p in c.problems if p.code == "blurry")
    assert blurry.severity == Severity.RETAKE and "focus" in blurry.message


def test_slight_blur_is_not_a_retake(page: np.ndarray) -> None:
    assert check_photo(cv2.GaussianBlur(page, (0, 0), 1.0)).ok


def test_dark_page(page: np.ndarray) -> None:
    dark = (page.astype(np.float32) * 0.3).astype(np.uint8)
    c = check_photo(dark)
    assert not c.ok and [p.code for p in c.problems] == ["too_dark"]
    dim = (page.astype(np.float32) * 0.5).astype(np.uint8)
    assert codes(dim) == {"dim"}


def test_text_too_small(page: np.ndarray) -> None:
    far = cv2.resize(page, None, fx=0.4, fy=0.4, interpolation=cv2.INTER_AREA)  # text about 7 px
    c = check_photo(far)
    assert "too_far" in {p.code for p in c.problems} and not c.ok


def test_glare_on_photographed_paper(page: np.ndarray) -> None:
    # a photo: grey paper, with a blown-out reflection across part of it
    photo = (page.astype(np.float32) * 0.82).astype(np.uint8)
    h, w = photo.shape
    cv2.ellipse(photo, (w // 2, h // 3), (w // 6, h // 14), 0, 0, 360, 255, -1)
    assert "glare" in codes(photo)
    # scanner-white paper is not glare
    assert "glare" not in codes(page)


def test_blank_or_tiny_photos(page: np.ndarray) -> None:
    blank = np.full((2000, 1500), 200, np.uint8)
    assert codes(blank) == {"no_text"}
    tiny = cv2.resize(page, (500, 700))
    assert "low_resolution" in codes(tiny)


def test_load_photo_applies_orientation_and_refuses_other_files(page: np.ndarray, tmp_path: Path) -> None:
    im = Image.fromarray(page)
    exif = Image.Exif()
    exif[0x0112] = 6  # stored sideways: "rotate 90 degrees clockwise to view"
    buf = io.BytesIO()
    im.save(buf, format="JPEG", exif=exif.tobytes())
    upright = load_photo(buf.getvalue())
    assert upright.shape == (page.shape[1], page.shape[0])
    for bad in (b"%PDF-1.7", b"", b"GIF89a" + b"\0" * 20):
        with pytest.raises(UnreadablePhoto):
            load_photo(bad)
    gif = io.BytesIO()
    im.save(gif, format="GIF")
    with pytest.raises(UnreadablePhoto):
        load_photo(gif.getvalue())
