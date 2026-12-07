from invoice_engine.tables import _split_merged_header
from invoice_engine.text import Word


def _words(*texts: str) -> list[Word]:
    out, x = [], 0.1
    for t in texts:
        out.append(Word(t, x, 0.3, x + 0.04, 0.31, 0.99, "ocr"))
        x += 0.05
    return out


def _split(*texts: str) -> list[str]:
    return [" ".join(w.text for w in piece) for piece in _split_merged_header(_words(*texts))]


def test_merged_rate_and_taxable_headers_are_split() -> None:
    assert _split("Rate", "Taxable", "Value") == ["Rate", "Taxable Value"]
    assert _split("Qty", "Rate") == ["Qty", "Rate"]


def test_single_titles_stay_whole() -> None:
    assert _split("Taxable", "Value") == ["Taxable Value"]
    assert _split("Description", "of", "Goods") == ["Description of Goods"]
    assert _split("HSN/SAC") == ["HSN/SAC"]
    assert _split("Total", "Amount") == ["Total Amount"]
