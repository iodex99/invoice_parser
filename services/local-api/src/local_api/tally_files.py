"""A company's TallyPrime exports: reading them, keeping what matters, and recognising bills already in Tally.

The masters say what exists in the client's Tally, the transactions how it is used. Both are read on the firm's server
and only a little is kept: master names, what each ledger is for, the units and GST rates of stock items, and one line
per bill (party, number, date, total) so that a bill coming in again is noticed. Vouchers themselves are not kept.
"""

from __future__ import annotations

from collections.abc import Iterable
from datetime import date
from decimal import Decimal, InvalidOperation
from typing import Any, BinaryIO, Literal

from invoice_engine.classify import Classification
from invoice_engine.duplicates import invoice_no_key
from invoice_engine.models import ExtractedInvoice, Issue
from sqlalchemy import delete, insert, select
from sqlalchemy.orm import Session as DbSession
from tally_templates.masters import (
    Suggestion,
    TallyMastersError,
    gst_rates,
    item_units,
    learn_from,
    ledger_book,
    master_names,
    read_tally,
    suggest,
    suggest_later,
)
from tally_templates.transactions import Learned, LedgerBook
from tally_templates.vouchers import LedgerMapping, name_key, party_ledger, rupees

from .db import Company, TallyBill, utcnow

IN_TALLY = "already_in_tally"
_KEY_LEN = 80
_INSERT_ROWS = 2000
_LEARNED_COUNTS = ("vouchers", "bills", "suppliers_learned")


def read_company_files(
    files: list[BinaryIO], names: list[str], earlier: dict[str, Any] | None, tds_parties: Iterable[str]
) -> tuple[Suggestion, dict[str, Any]]:
    """Read the files chosen together. Returns the suggestion for the company form and what to keep when it is saved.

    ``earlier``: what is kept from masters read before (for this company, or a moment ago in the same form), so that
    transactions can be added on their own."""
    data = read_tally(*files, names=names)
    now = utcnow().isoformat()
    learned: Learned | None = None
    if data.has_masters:
        book = ledger_book(data.masters)
        parties = [led.name for led in data.masters.ledgers if led.tds_applicable]
        if data.voucher_count:
            learned = learn_from(data, book, parties)
        sug = suggest(data.masters, learned)
        keep: dict[str, Any] = {
            "imported_at": now,
            "counts": {k: v for k, v in sug.counts.items() if k not in _LEARNED_COUNTS},
            "names": master_names(data.masters),
            "gst_rates": gst_rates(data.masters),
            "item_units": item_units(data.masters),
            "book": book.model_dump(mode="json", exclude={"ledgers"}),  # every ledger name is under "names"
            "tds_parties": parties,
        }
    else:
        kept = earlier or {}
        names_kept = kept.get("names") or {}
        if not names_kept.get("Ledger"):
            raise TallyMastersError(
                "masters_first", "These are transactions. Choose the masters file too: select both files together."
            )
        if not kept.get("book"):
            raise TallyMastersError(
                "masters_first",
                "This company's masters were read by an earlier version of the app. Choose the masters file together "
                "with the transactions.",
            )
        book = LedgerBook.model_validate({**kept["book"], "ledgers": names_kept["Ledger"]})
        parties = [*(kept.get("tds_parties") or []), *tds_parties]
        learned = learn_from(data, book, parties)
        sug = suggest_later(book, learned, names_kept.get("Godown") or [], tds_set=bool(parties))
        sug.sources = data.masters.sources
        keep = {k: v for k, v in kept.items() if k != "bills"}
    if learned is not None:
        keep["transactions"] = _facts(learned, now)
        keep["bills"] = [b.model_dump(mode="json") for b in learned.bills]
    return sug, keep


def _facts(learned: Learned, now: str) -> dict[str, Any]:
    """What the person sees about the transactions read: counts and the period, no names."""
    return {
        "read_at": now,
        "vouchers": learned.vouchers,
        "bills": len(learned.bills),
        "date_from": learned.date_from,
        "date_to": learned.date_to,
        "suppliers": len(learned.supplier_ledgers),
        "with_items": learned.with_items,
        "without_items": learned.without_items,
        "tds_on_bill": learned.tds_on_bill,
    }


def attach(
    current: dict[str, Any] | None, imported: dict[str, Any]
) -> tuple[dict[str, Any], list[dict[str, Any]] | None]:
    """What a company keeps once the files just read are saved with it, and the bills to store (None: none were read).

    Reading the masters again does not forget the transactions read before."""
    data = dict(imported)
    bills = data.pop("bills", None)
    if "transactions" not in data and current and current.get("transactions"):
        data["transactions"] = current["transactions"]
    return data, bills


def store_bills(db: DbSession, company_id: str, bills: list[dict[str, Any]], facts: dict[str, Any]) -> None:
    """Keep the bills of one transactions file. For the period it covers the file is the record: earlier rows of the
    same kind go, so a bill deleted or corrected in Tally is not remembered wrongly."""
    kinds = {b["category"] for b in bills}
    lo, hi = facts.get("date_from"), facts.get("date_to")
    if kinds and lo and hi:
        db.execute(
            delete(TallyBill).where(
                TallyBill.company_id == company_id,
                TallyBill.category.in_(kinds),
                TallyBill.booked_on >= lo,
                TallyBill.booked_on <= hi,
            )
        )
    rows = [
        {
            "company_id": company_id,
            "category": b["category"],
            "party": b["party"],
            "gstin": b.get("gstin"),
            "number": b.get("number"),
            "number_key": _number_key(b.get("number")),
            "date": b["date"],
            "booked_on": b["booked_on"],
            "amount": b["amount"],
        }
        for b in bills
    ]
    for i in range(0, len(rows), _INSERT_ROWS):
        db.execute(insert(TallyBill), rows[i : i + _INSERT_ROWS])


def delete_bills(db: DbSession, company_id: str) -> int:
    return int(db.execute(delete(TallyBill).where(TallyBill.company_id == company_id)).rowcount or 0)  # type: ignore[attr-defined]


def _number_key(number: str | None) -> str | None:
    return (invoice_no_key(number) or "")[:_KEY_LEN] or None


def _same_amount(text: str, total: Decimal, within: Decimal = Decimal(0)) -> bool:
    try:
        return abs(Decimal(text) - total) <= within
    except InvalidOperation:
        return False


Match = Literal["same", "other_total", "no_number"]


def find_bill(
    db: DbSession, company: Company, inv: ExtractedInvoice, cls: Classification, mapping: LedgerMapping
) -> tuple[TallyBill, Match] | None:
    """The bill in the client's Tally this invoice seems to be, and how it matches.

    Same party and number; or, where Tally has no number for the bill, the same party, date and total. A party is the
    same by its ledger, or by GSTIN."""
    if cls.category is None or cls.counterparty is None or not (company.tally_masters or {}).get("transactions"):
        return None
    ledger = party_ledger(cls.counterparty, mapping)
    gstin = cls.counterparty.gstin.effective
    key = _number_key(inv.document.invoice_number.effective)
    day = inv.document.invoice_date.effective
    total = inv.totals.grand_total.effective
    base = select(TallyBill).where(TallyBill.company_id == company.id, TallyBill.category == cls.category.value)

    def same_party(b: TallyBill) -> bool:
        return bool((ledger and name_key(b.party) == name_key(ledger)) or (gstin and b.gstin == gstin))

    if key:
        for b in db.execute(base.where(TallyBill.number_key == key)).scalars():
            # some suppliers start their numbers again every year: last year's bill 12 is another bill
            if same_party(b) and (day is None or abs((date.fromisoformat(b.date) - day).days) <= 200):
                other = total is not None and not _same_amount(b.amount, Decimal(total), within=Decimal(1))
                return b, "other_total" if other else "same"
    if day is not None and total is not None:
        for b in db.execute(base.where(TallyBill.date == day.isoformat())).scalars():
            # one day and total under two different numbers are two bills
            if same_party(b) and not (key and b.number_key) and _same_amount(b.amount, Decimal(total)):
                return b, "no_number"
    return None


def indian_date(iso: str) -> str:
    return f"{iso[8:10]}-{iso[5:7]}-{iso[:4]}"


def in_tally_issue(found: tuple[TallyBill, Match]) -> Issue:
    b, match = found
    number = f"no. {b.number}, " if b.number else ""
    what = f"“{b.party}”, {number}dated {indian_date(b.date)}, total {rupees(Decimal(b.amount))}"
    return Issue(
        code=IN_TALLY,
        severity="warning",
        message={
            "same": f"This bill is already in Tally: {what}.",
            "other_total": f"This may be in Tally already. It has this bill number with another total: {what}.",
            "no_number": f"This may be in Tally already. It has a bill of the same party, date and total: {what}.",
        }[match],
        fields=["document.invoice_number"],
    )
