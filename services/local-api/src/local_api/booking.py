"""How one invoice will be entered in Tally: its ledgers, items and TDS, shown while it is reviewed.

The voucher shown here is built by the same code as the export, so what a reviewer sees is what the file will hold.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from difflib import SequenceMatcher
from typing import Any

from invoice_engine.classify import Classification
from invoice_engine.models import ExtractedInvoice
from sqlalchemy.orm import Session as DbSession
from tally_templates.masters import items_by_key
from tally_templates.vouchers import BuildResult, LedgerMapping, TallyItem, build_voucher, name_key, party_ledger

from .company_masters import known_names
from .company_memory import party_bills, party_history
from .db import Company, Document
from .processing import effective_classification, load_invoice
from .tally_files import find_bill, indian_date

MAX_SIMILAR = 3


def tally_items(c: Company) -> dict[str, TallyItem] | None:
    """The stock items in the client's Tally, or None when its masters were not read."""
    if not c.tally_masters:
        return None
    names = known_names(c.tally_masters, c.added_masters).get("Stock item")
    if names is None:
        return None
    units = c.tally_masters.get("item_units") or {}
    return items_by_key({n: units.get(n) for n in names})


def build_document(
    c: Company, d: Document, mapping: LedgerMapping, items: dict[str, TallyItem] | None
) -> tuple[ExtractedInvoice, Classification, BuildResult]:
    inv = load_invoice(d)
    cls = effective_classification(inv, c, (d.classification or {}).get("override_category"))
    result = build_voucher(
        inv,
        cls,
        mapping,
        company_state_code=c.state_code,
        source_ref=d.id[:8],
        book_ledger=d.book_ledger,
        tally_items=items,
    )
    return inv, cls, result


# ------------------------------------------------------------------------------------------ names that look alike
_FILLER = {
    "pvt", "private", "ltd", "limited", "llp", "co", "company", "and", "the", "ms", "mr", "mrs", "india",
    "enterprise", "enterprises", "traders", "trading", "shri", "shree", "sri",
}  # fmt: skip


def _words(name: str) -> list[str]:
    return [w for w in re.split(r"[^a-z0-9]+", name.casefold()) if w]


def similar(name: str, known: Iterable[str]) -> list[str]:
    """Names in Tally that may be the same party or item, best first: offered to a person, never used on their own."""
    words = _words(name)
    telling = {w for w in words if w not in _FILLER and len(w) > 2} or set(words)
    plain = " ".join(words)
    scored: list[tuple[float, str]] = []
    for k in known:
        other = _words(k)
        if not telling & set(other):
            continue
        text = " ".join(other)
        score = SequenceMatcher(None, plain, text).ratio()
        if telling <= set(other) or text.startswith(plain) or plain.startswith(text):
            score = max(score, 0.8)
        if score >= 0.6:
            scored.append((score, k))
    return [k for _, k in sorted(scored, key=lambda t: (-t[0], t[1]))[:MAX_SIMILAR]]


def _similar_parties(ledger: str, gstin: str | None, names: list[str], mapping: LedgerMapping) -> list[str]:
    """Ledgers that may be this party. One with a GSTIN of another PAN is another business, however alike the names."""
    pan = gstin[2:12] if gstin else None
    others = {name_key(led) for g, led in mapping.party_ledger_by_gstin.items() if pan and g[2:12] != pan}
    return similar(ledger, [n for n in names if name_key(n) not in others])


# ------------------------------------------------------------------------------------------ what review shows
def booking_view(db: DbSession, c: Company, d: Document) -> dict[str, Any]:
    mapping = LedgerMapping.model_validate(c.ledger_mapping or {})
    inv, cls, r = build_document(c, d, mapping, tally_items(c))
    names = known_names(c.tally_masters, c.added_masters) if c.tally_masters else {}
    keys = {kind: {name_key(n) for n in ns} for kind, ns in names.items()}

    def known(kind: str, name: str) -> bool | None:
        """Whether Tally has it; None when that is not known (its masters were not read)."""
        return name_key(name) in keys[kind] if kind in keys else None

    v = r.voucher
    party = cls.counterparty
    ledger = party_ledger(party, mapping) if party else None
    party_known = known("Ledger", ledger) if ledger else None
    found = find_bill(db, c, inv, cls, mapping)
    past = (
        party_bills(db, c, cls.category.value, ledger, party.gstin.effective, inv.document.invoice_date.effective)
        if party is not None and cls.category
        else []
    )
    return {
        "checked": bool(c.tally_masters),
        "problems": [{"code": i.code, "message": i.message, "severity": i.severity} for i in r.issues],
        "category": cls.category.value if cls.category else None,
        "voucher_type": v.voucher_type_name if v else None,
        "entries": [
            {
                "ledger": e.ledger,
                "amount": f"{e.amount:.2f}",
                "dr_cr": e.dr_cr,
                "known": known("Ledger", e.ledger),
            }
            for e in (v.entries if v else [])
        ],
        "items": _items(inv, r, mapping, names.get("Stock item"), known),
        "party": (
            {
                "ledger": ledger,
                "printed": party.legal_name.effective,
                "gstin": party.gstin.effective,
                "known": party_known,
                "similar": _similar_parties(ledger, party.gstin.effective, names.get("Ledger", []), mapping)
                if party_known is False
                else [],
            }
            if party and ledger
            else None
        ),
        "ledger_from": r.ledger_from,
        "bill_ledger": d.book_ledger,
        "supplier_ledger": next(
            (led for k, led in mapping.purchase_ledger_by_party.items() if ledger and name_key(k) == name_key(ledger)),
            None,
        ),
        "history": party_history(past, names),
        "in_tally": (
            {
                "party": found[0].party,
                "number": found[0].number,
                "date": indian_date(found[0].date),
                "amount": found[0].amount,
                "match": found[1],
            }
            if found
            else None
        ),
    }


def _items(
    inv: ExtractedInvoice, r: BuildResult, mapping: LedgerMapping, names: list[str] | None, known: Any
) -> list[dict[str, Any]]:
    """The stock items of the voucher, each with the description on the invoice it came from."""
    if r.voucher is None:
        return []
    booked = {name_key(a.stock_item): a for e in r.voucher.entries for a in e.items}
    mapped = {name_key(k): v for k, v in mapping.stock_item_by_description.items()}
    out: dict[str, dict[str, Any]] = {}
    for item in inv.active_items:
        desc = item.description.effective
        if not desc or desc in out:
            continue
        a = booked.get(name_key(mapped.get(name_key(desc), desc)))
        if a is None:  # a service line, or a bill entered without stock
            continue
        has = known("Stock item", a.stock_item)
        out[desc] = {
            "description": desc,
            "stock_item": a.stock_item,
            "unit": a.unit,
            "known": has,
            "similar": similar(desc, names or []) if has is False else [],
        }
    return list(out.values())


def remember(current: dict[str, str], key: str, value: str | None) -> dict[str, str]:
    """The same rules with one changed (or removed); an entry for the same name spelled differently is replaced."""
    out = {k: v for k, v in current.items() if name_key(k) != name_key(key)}
    if value:
        out[key] = value
    return out
