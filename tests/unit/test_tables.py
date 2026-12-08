from invoice_engine.tables import _header_columns, _split_merged_header
from invoice_engine.text import Line, Word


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


def _row(y: float, *cells: tuple[str, float]) -> Line:
    words = []
    for text, x in cells:
        for i, part in enumerate(text.split()):
            words.append(Word(part, x + i * 0.035, y, x + i * 0.035 + 0.03, y + 0.01, 0.99, "ocr"))
    return Line(words, 1)


_HEADER = (
    ("SI", 0.05),
    ("Description", 0.12),
    ("HSN", 0.4),
    ("Qty", 0.5),
    ("CGST", 0.62),
    ("SGST", 0.78),
    ("Amount", 0.9),
)


def test_tax_sub_header_titles_split_the_tax_columns() -> None:
    cols = _header_columns(
        _row(0.30, *_HEADER), _row(0.315, ("Rate", 0.6), ("Amt", 0.67), ("Rate", 0.76), ("Amt", 0.83))
    )
    assert cols is not None
    names = [c.name for c in cols]
    assert names[0] == "sr"  # "Sl" read as "SI"
    assert {"cgst_rate", "cgst_amount", "sgst_rate", "sgst_amount"} <= set(names)


def test_an_item_row_close_under_the_header_is_not_taken_for_a_sub_header() -> None:
    # After deskewing, the first item sits as close under the header as a sub-header would, with its two tax
    # amounts inside the CGST column's window.
    first_item = _row(
        0.315, ("1", 0.05), ("Stretch Wrap Film", 0.12), ("3920", 0.4), ("2", 0.5), ("6.98", 0.6), ("6.98", 0.67)
    )
    cols = _header_columns(_row(0.30, *_HEADER), first_item)
    assert cols is not None
    assert {"cgst", "sgst"} <= {c.name for c in cols}
    assert not any(c.name.startswith("cgst_") for c in cols)
