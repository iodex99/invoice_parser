import cv2
import numpy as np
import pytest
from invoice_engine.imaging import estimate_skew
from invoice_engine.ocr import _split_chars_into_words, plain_characters


def _boxes(xs: list[tuple[int, int]]) -> list[list[list[float]]]:
    return [[[x0, 10], [x1, 10], [x1, 30], [x0, 30]] for x0, x1 in xs]


def test_split_on_explicit_spaces() -> None:
    chars = list("AB CD")
    boxes = _boxes([(0, 10), (10, 20), (20, 30), (30, 40), (40, 50)])
    words = _split_chars_into_words(chars, boxes, [0.9] * 5, 100, 100)
    assert [w.text for w in words] == ["AB", "CD"]


def test_split_on_character_gap_for_spaceless_model() -> None:
    # "Taxable" then a 13 px gap then "Amount": real data from a PP-OCRv4 character box dump
    chars = list("TaxAmt")
    boxes = _boxes([(0, 12), (12, 24), (26, 38), (51, 63), (64, 76), (78, 90)])
    words = _split_chars_into_words(chars, boxes, [0.9] * 6, 100, 100, gap_factor=0.62)
    assert [w.text for w in words] == ["Tax", "Amt"]


def test_no_split_inside_word_with_small_gaps() -> None:
    chars = list("Copper")
    boxes = _boxes([(0, 12), (12, 24), (27, 39), (39, 51), (54, 66), (66, 78)])
    words = _split_chars_into_words(chars, boxes, [0.9] * 6, 100, 100, gap_factor=0.62)
    assert [w.text for w in words] == ["Copper"]


@pytest.mark.parametrize("angle", [-1.4, -0.8, 0.0, 0.7, 1.3])
def test_estimate_skew_independent_of_opencv_angle_convention(angle: float) -> None:
    img = np.full((1400, 1000), 255, np.uint8)
    for y in range(100, 1300, 60):
        cv2.rectangle(img, (80, y), (900, y + 14), 0, -1)
    m = cv2.getRotationMatrix2D((500, 700), angle, 1.0)
    rotated = cv2.warpAffine(img, m, (1000, 1400), borderValue=255)
    est = estimate_skew(rotated)
    assert abs(abs(est) - abs(angle)) < 0.3
    assert abs(est) < 45


def test_look_alike_symbols_are_read_as_the_plain_characters() -> None:
    assert plain_characters("ΚΑV/25−26/0108") == "KAV/25-26/0108"
    assert plain_characters("Phase Ⅱ, № 44") == "Phase II, No 44"
    assert plain_characters("₹ 1,450.00 per m² ½") == "₹ 1,450.00 per m² ½"
    chars = list("Phase Ⅱ")
    words = _split_chars_into_words(chars, _boxes([(i * 10, i * 10 + 9) for i in range(7)]), [0.9] * 7, 100, 10)
    assert [w.text for w in words] == ["Phase", "II"]
