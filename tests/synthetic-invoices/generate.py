"""Synthetic Indian GST invoice generator for tests and benchmarks.

Every party, GSTIN, address and number here is fictitious; GSTINs carry a valid checksum so the
validator treats them as well-formed, but they do not belong to any real taxpayer.

The generator renders several layout variants with reportlab and writes a golden JSON file next to
each PDF holding the values the extractor must find. Amounts are computed with Decimal.

Usage:
    python tests/synthetic-invoices/generate.py OUT_DIR [--count N] [--seed S] [--raster]
"""

from __future__ import annotations

import argparse
import json
import random
from dataclasses import asdict, dataclass, field
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path

from invoice_engine.gstin import checksum_char
from invoice_engine.numbers import amount_to_words_indian
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen.canvas import Canvas

Q2 = Decimal("0.01")
MM = 72 / 25.4


def make_gstin(state: str, pan5: str, pan4: str, pan1: str, entity: str = "1") -> str:
    first14 = f"{state}{pan5}{pan4}{pan1}{entity}Z"
    return first14 + checksum_char(first14)


@dataclass
class Party:
    name: str
    gstin: str
    address: list[str]
    state: str
    state_code: str
    phone: str = ""


@dataclass
class Item:
    description: str
    hsn: str
    qty: Decimal
    uom: str
    rate: Decimal
    gst_rate: Decimal
    discount_pct: Decimal = Decimal(0)

    @property
    def gross(self) -> Decimal:
        return (self.qty * self.rate).quantize(Q2, ROUND_HALF_UP)

    @property
    def discount(self) -> Decimal:
        return (self.gross * self.discount_pct / 100).quantize(Q2, ROUND_HALF_UP)

    @property
    def taxable(self) -> Decimal:
        return self.gross - self.discount

    def tax(self, interstate: bool) -> tuple[Decimal, Decimal, Decimal]:
        if interstate:
            return Decimal(0), Decimal(0), (self.taxable * self.gst_rate / 100).quantize(Q2, ROUND_HALF_UP)
        half = (self.taxable * self.gst_rate / 200).quantize(Q2, ROUND_HALF_UP)
        return half, half, Decimal(0)


@dataclass
class InvoiceSpec:
    slug: str
    title: str  # "TAX INVOICE", "CREDIT NOTE", ...
    number: str
    date: date
    seller: Party
    buyer: Party
    items: list[Item]
    layout: str = "classic"  # classic | split_tax | compact
    freight: Decimal = Decimal(0)
    original_invoice: str | None = None
    original_date: date | None = None
    place_of_supply: str = ""
    extra_pages_of_items: bool = False

    @property
    def interstate(self) -> bool:
        return self.seller.state_code != self.buyer.state_code

    def totals(self) -> dict[str, Decimal]:
        taxable = sum((i.taxable for i in self.items), Decimal(0))
        cgst = sum((i.tax(self.interstate)[0] for i in self.items), Decimal(0))
        sgst = sum((i.tax(self.interstate)[1] for i in self.items), Decimal(0))
        igst = sum((i.tax(self.interstate)[2] for i in self.items), Decimal(0))
        if self.freight:
            # freight taxed at the highest item rate, shown as a separate taxable charge
            rate = max(i.gst_rate for i in self.items)
            if self.interstate:
                igst += (self.freight * rate / 100).quantize(Q2, ROUND_HALF_UP)
            else:
                half = (self.freight * rate / 200).quantize(Q2, ROUND_HALF_UP)
                cgst += half
                sgst += half
        before = taxable + self.freight + cgst + sgst + igst
        grand = before.quantize(Decimal(1), ROUND_HALF_UP)
        return {
            "taxable": taxable,
            "freight": self.freight,
            "cgst": cgst,
            "sgst": sgst,
            "igst": igst,
            "round_off": grand - before,
            "grand_total": grand,
        }


@dataclass
class Golden:
    file: str
    document_type: str
    invoice_number: str
    invoice_date: str
    supplier_gstin: str
    buyer_gstin: str
    supplier_name: str
    buyer_name: str
    item_count: int
    taxable_amount: str
    cgst: str
    sgst: str
    igst: str
    round_off: str
    grand_total: str
    original_invoice_number: str | None = None
    supplier_address: list[str] = field(default_factory=list)
    buyer_address: list[str] = field(default_factory=list)
    items: list[dict[str, str]] = field(default_factory=list)


def fmt_inr(d: Decimal) -> str:
    """Indian digit grouping: 12,34,567.89"""
    sign = "-" if d < 0 else ""
    d = abs(d).quantize(Q2)
    whole, frac = f"{d:.2f}".split(".")
    if len(whole) > 3:
        head, tail = whole[:-3], whole[-3:]
        groups = []
        while len(head) > 2:
            groups.insert(0, head[-2:])
            head = head[:-2]
        if head:
            groups.insert(0, head)
        whole = ",".join([*groups, tail])
    return f"{sign}{whole}.{frac}"


# ----------------------------------------------------------------------------------------- rendering
class Writer:
    def __init__(self, path: Path) -> None:
        self.c = Canvas(str(path), pagesize=A4, invariant=True)
        self.c.setTitle("Synthetic invoice")
        self.w, self.h = A4
        self.page = 1

    def text(self, x_mm: float, y_mm: float, s: str, size: float = 9, bold: bool = False, right: bool = False) -> None:
        self.c.setFont("Helvetica-Bold" if bold else "Helvetica", size)
        x, y = x_mm * MM, self.h - y_mm * MM
        if right:
            self.c.drawRightString(x, y, s)
        else:
            self.c.drawString(x, y, s)

    def hline(self, y_mm: float, x0: float = 12, x1: float = 198) -> None:
        self.c.setLineWidth(0.5)
        self.c.line(x0 * MM, self.h - y_mm * MM, x1 * MM, self.h - y_mm * MM)

    def new_page(self) -> None:
        self.c.showPage()
        self.page += 1

    def save(self) -> None:
        self.c.save()


def _party_block(wr: Writer, x: float, y: float, label: str, p: Party) -> float:
    wr.text(x, y, label, 8, bold=True)
    y += 5
    wr.text(x, y, p.name, 10, bold=True)
    for ln in p.address:
        y += 4.5
        wr.text(x, y, ln, 8.5)
    y += 4.5
    wr.text(x, y, f"GSTIN/UIN: {p.gstin}", 8.5)
    y += 4.5
    wr.text(x, y, f"State Name: {p.state}, Code: {p.state_code}", 8.5)
    return y


def render(spec: InvoiceSpec, out: Path) -> None:
    wr = Writer(out)
    t = spec.totals()
    inter = spec.interstate

    # header: seller letterhead
    wr.text(105, 15, spec.title, 14, bold=True)
    y = _party_block(wr, 12, 26, "Seller", spec.seller)
    if spec.seller.phone:
        y += 4.5
        wr.text(12, y, f"Phone: {spec.seller.phone}", 8.5)

    # document details on the right
    no_label = "Credit Note No." if spec.title == "CREDIT NOTE" else "Invoice No."
    wr.text(125, 31, f"{no_label}: {spec.number}", 9)
    wr.text(125, 36, f"Dated: {spec.date.strftime('%d-%b-%Y')}", 9)
    wr.text(125, 41, f"Place of Supply: {spec.place_of_supply or spec.buyer.state}", 9)
    if spec.original_invoice and spec.original_date:
        wr.text(125, 46, f"Original Invoice No.: {spec.original_invoice}", 9)
        wr.text(125, 51, f"Original Invoice Date: {spec.original_date.strftime('%d/%m/%Y')}", 9)

    y = max(y, 52) + 6
    wr.hline(y - 4)
    y = _party_block(wr, 12, y, "Buyer (Bill to)", spec.buyer) + 8
    wr.hline(y - 4)

    # item table
    if spec.layout == "classic" and not inter:
        cols = [
            ("Sl", 14, False),
            ("Description of Goods", 22, False),
            ("HSN/SAC", 84, False),
            ("Qty", 112, True),
            ("Rate", 132, True),
            ("Taxable Value", 156, True),
            ("CGST", 174, True),
            ("SGST", 196, True),
        ]
    elif spec.layout == "classic" and inter:
        cols = [
            ("Sl", 14, False),
            ("Description of Goods", 22, False),
            ("HSN/SAC", 84, False),
            ("Qty", 112, True),
            ("Rate", 132, True),
            ("Taxable Value", 158, True),
            ("IGST", 180, True),
            ("Amount", 198, True),
        ]
    elif spec.layout == "split_tax":
        cols = [
            ("S.No", 14, False),
            ("Particulars", 26, False),
            ("HSN", 92, False),
            ("Qty", 120, True),
            ("Rate", 140, True),
            ("GST %", 158, True),
            ("Amount", 196, True),
        ]
    else:  # compact
        cols = [
            ("#", 14, False),
            ("Item", 20, False),
            ("HSN", 96, False),
            ("Quantity", 124, True),
            ("Price", 148, True),
            ("Disc %", 164, True),
            ("Taxable", 196, True),
        ]
    for name, x, right in cols:
        wr.text(x, y, name, 8.5, bold=True, right=right)
    wr.hline(y + 2)
    y += 7

    rows_per_page = 18
    for n, it in enumerate(spec.items, start=1):
        if spec.extra_pages_of_items and n > 1 and (n - 1) % rows_per_page == 0:
            wr.text(196, 285, "Continued...", 8, right=True)
            wr.new_page()
            wr.text(12, 15, f"{spec.title} (continued) - {spec.number}", 9, bold=True)
            y = 26
            for name, x, right in cols:
                wr.text(x, y, name, 8.5, bold=True, right=right)
            wr.hline(y + 2)
            y += 7
        c, s, i = it.tax(inter)
        qty = f"{it.qty.normalize():f} {it.uom}"
        if spec.layout == "classic":
            vals = [str(n), it.description, it.hsn, qty, fmt_inr(it.rate), fmt_inr(it.taxable)]
            vals += [fmt_inr(c), fmt_inr(s)] if not inter else [fmt_inr(i), fmt_inr(it.taxable + i)]
        elif spec.layout == "split_tax":
            vals = [
                str(n),
                it.description,
                it.hsn,
                qty,
                fmt_inr(it.rate),
                f"{it.gst_rate.normalize():f}%",
                fmt_inr(it.taxable),
            ]
        else:
            vals = [
                str(n),
                it.description,
                it.hsn,
                qty,
                fmt_inr(it.rate),
                f"{it.discount_pct.normalize():f}",
                fmt_inr(it.taxable),
            ]
        for (_, x, right), v in zip(cols, vals, strict=True):
            wr.text(x, y, v, 8.5, right=right)
        y += 5.5

    wr.hline(y - 2)
    y += 4
    # totals block on the right
    lines: list[tuple[str, Decimal]] = [("Taxable Amount", t["taxable"])]
    if spec.freight:
        lines.append(("Freight Charges", spec.freight))
    if inter:
        lines.append(("IGST", t["igst"]))
    else:
        lines += [("CGST", t["cgst"]), ("SGST", t["sgst"])]
    if t["round_off"]:
        lines.append(("Round Off", t["round_off"]))
    for label, v in lines:
        wr.text(140, y, label, 9)
        wr.text(196, y, fmt_inr(v), 9, right=True)
        y += 5
    wr.hline(y - 3, 138, 198)
    wr.text(140, y + 1, "Grand Total", 10, bold=True)
    wr.text(196, y + 1, f"Rs. {fmt_inr(t['grand_total'])}", 10, bold=True, right=True)
    y += 10
    wr.text(12, y, f"Amount Chargeable (in words): {amount_to_words_indian(t['grand_total'])}", 8.5)
    y += 12
    wr.text(12, y, "Declaration: We declare that this invoice shows the actual price of the goods described.", 7.5)
    wr.text(196, y + 14, f"for {spec.seller.name}", 8.5, right=True)
    wr.text(196, y + 26, "Authorised Signatory", 8, right=True)
    wr.save()


# ----------------------------------------------------------------------------------------- corpus
SELLERS = [
    Party(
        "Shree Ganesh Trading Co.",
        make_gstin("27", "AAKFS", "4821", "M"),
        ["Shop 12, Laxmi Market, Station Road", "Pune, Maharashtra - 411001"],
        "Maharashtra",
        "27",
        "020-25551234",
    ),
    Party(
        "Kaveri Electricals Pvt Ltd",
        make_gstin("29", "AADCK", "7310", "P"),
        ["No. 44, 2nd Cross, Peenya Industrial Area", "Bengaluru, Karnataka - 560058"],
        "Karnataka",
        "29",
    ),
    Party(
        "Narmada Packaging Industries",
        make_gstin("24", "AAHFN", "2209", "Q"),
        ["Plot 7, GIDC Estate, Vatva", "Ahmedabad, Gujarat - 382445"],
        "Gujarat",
        "24",
    ),
]
BUYERS = [
    Party(
        "Mehta Hardware Stores",
        make_gstin("27", "ABMPM", "6612", "K"),
        ["22 Main Bazaar, Camp", "Pune, Maharashtra - 411040"],
        "Maharashtra",
        "27",
    ),
    Party(
        "Delta Retail LLP",
        make_gstin("07", "AAPFD", "9921", "R"),
        ["B-14, Okhla Industrial Area Phase II", "New Delhi - 110020"],
        "Delhi",
        "07",
    ),
    Party(
        "Coastal Agro Foods",
        make_gstin("32", "AAJFC", "1187", "L"),
        ["Market Road, Ernakulam", "Kochi, Kerala - 682011"],
        "Kerala",
        "32",
    ),
]
CATALOG = [
    ("PVC Conduit Pipe 25mm", "39172390", "MTR", "42.50", "18"),
    ("Copper Wire 1.5 sq mm (90 m coil)", "85444999", "NOS", "1450.00", "18"),
    ("Corrugated Box 5 Ply", "48191010", "NOS", "38.75", "12"),
    ("LED Panel Light 18W", "94054900", "NOS", "689.00", "12"),
    ("Basmati Rice 25 kg bag", "10063020", "BAG", "2150.00", "5"),
    ("MCB 32A Double Pole", "85362010", "NOS", "315.00", "18"),
    ("Stretch Wrap Film", "39201012", "KGS", "182.40", "18"),
    ("Installation Service", "998719", "NOS", "2500.00", "18"),
]


def build_corpus(count: int, seed: int) -> list[InvoiceSpec]:
    rnd = random.Random(seed)
    specs: list[InvoiceSpec] = []
    layouts = ["classic", "split_tax", "compact"]
    for k in range(count):
        seller = SELLERS[k % len(SELLERS)]
        buyer = BUYERS[(k // len(SELLERS) + k) % len(BUYERS)]
        n_items = rnd.randint(1, 6) if k % 7 != 6 else 24  # every 7th invoice spans two pages
        items = []
        for _ in range(n_items):
            desc, hsn, uom, rate, gst = rnd.choice(CATALOG)
            qty = Decimal(rnd.choice([1, 2, 3, 5, 10, 12, 25, 40, 100]))
            disc = Decimal(rnd.choice([0, 0, 0, 5, 10])) if layouts[k % 3] == "compact" else Decimal(0)
            items.append(Item(desc, hsn, qty, uom, Decimal(rate), Decimal(gst), disc))
        layout = layouts[k % 3]
        is_note = k % 9 == 4
        d = date(2025, 4, 1) + timedelta(days=rnd.randint(0, 300))
        spec = InvoiceSpec(
            slug=f"syn_{k:03d}",
            title="CREDIT NOTE" if is_note else "TAX INVOICE",
            number=(
                f"CN/25-26/{k + 11:03d}" if is_note else f"{seller.name.split()[0][:3].upper()}/25-26/{k + 101:04d}"
            ),
            date=d,
            seller=seller,
            buyer=buyer,
            items=items,
            layout=layout,
            freight=Decimal(rnd.choice([0, 0, 0, 250, 500])) if layout != "compact" else Decimal(0),
            original_invoice=f"{seller.name.split()[0][:3].upper()}/25-26/{k + 50:04d}" if is_note else None,
            original_date=d - timedelta(days=20) if is_note else None,
            extra_pages_of_items=n_items > 18,
        )
        specs.append(spec)
    return specs


def golden_for(spec: InvoiceSpec, file: str) -> Golden:
    t = spec.totals()
    inter = spec.interstate
    return Golden(
        file=file,
        document_type="credit_note" if spec.title == "CREDIT NOTE" else "tax_invoice",
        invoice_number=spec.number,
        invoice_date=spec.date.isoformat(),
        supplier_gstin=spec.seller.gstin,
        buyer_gstin=spec.buyer.gstin,
        supplier_name=spec.seller.name,
        buyer_name=spec.buyer.name,
        item_count=len(spec.items),
        taxable_amount=str(t["taxable"]),
        cgst=str(t["cgst"]),
        sgst=str(t["sgst"]),
        igst=str(t["igst"]),
        round_off=str(t["round_off"]),
        grand_total=str(t["grand_total"]),
        original_invoice_number=spec.original_invoice,
        supplier_address=list(spec.seller.address),
        buyer_address=list(spec.buyer.address),
        items=[
            {
                "description": i.description,
                "hsn": i.hsn,
                "quantity": str(i.qty),
                "rate": str(i.rate),
                "taxable": str(i.taxable),
                "igst" if inter else "cgst": str(i.tax(inter)[2] if inter else i.tax(inter)[0]),
            }
            for i in spec.items
        ],
    )


def rasterize(pdf: Path, out_png: Path, *, dpi: int = 200, rnd: random.Random | None = None) -> None:
    """Simulate a scan: render, slight rotation, noise, blur, JPEG-like softness."""
    import cv2
    import numpy as np
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(str(pdf))
    try:
        img = doc[0].render(scale=dpi / 72).to_pil().convert("L")
    finally:
        doc.close()
    arr = np.array(img)
    rnd = rnd or random.Random(0)
    angle = rnd.uniform(-1.5, 1.5)
    h, w = arr.shape
    m = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1.0)
    arr = cv2.warpAffine(arr, m, (w, h), borderValue=255)
    noise = np.random.default_rng(rnd.randint(0, 10_000)).normal(0, 8, arr.shape)
    arr = np.clip(arr.astype(np.float32) * 0.92 + 12 + noise, 0, 255).astype(np.uint8)
    arr = cv2.GaussianBlur(arr, (3, 3), 0.6)
    cv2.imwrite(str(out_png), arr)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("out", type=Path)
    ap.add_argument("--count", type=int, default=12)
    ap.add_argument("--seed", type=int, default=20250401)
    ap.add_argument("--raster", action="store_true", help="also write a simulated scan PNG of page 1")
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    rnd = random.Random(a.seed)
    for spec in build_corpus(a.count, a.seed):
        pdf = a.out / f"{spec.slug}.pdf"
        render(spec, pdf)
        g = golden_for(spec, pdf.name)
        (a.out / f"{spec.slug}.golden.json").write_text(json.dumps(asdict(g), indent=2), encoding="utf-8")
        if a.raster and not spec.extra_pages_of_items:
            rasterize(pdf, a.out / f"{spec.slug}.scan.png", rnd=rnd)
    print(f"wrote {a.count} invoices to {a.out}")


if __name__ == "__main__":
    main()
