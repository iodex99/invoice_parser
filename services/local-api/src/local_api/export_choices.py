"""What an export asks before it is made: how this client's TallyPrime takes the bills.

Companies keep Tally differently. One enters goods bills with stock items (Item Invoice), another with amounts only
(Accounting Invoice) because it keeps accounts only; one tracks every bill against the party, one deducts TDS on
purchases, one uses its own voucher types. The company's usual way is learned from its Tally files
(``ledger_mapping``); an export asks again, only what matters for the bills in it, with the usual answer chosen and
the reason shown. The answers apply to that export, and become the company's usual only when asked to.
"""

from __future__ import annotations

from collections import Counter
from typing import Annotated, Any, Literal

from fastapi import status
from invoice_engine.classify import VoucherCategory
from invoice_engine.models import ExtractedInvoice
from pydantic import Field, StringConstraints
from tally_templates.vouchers import LedgerMapping, name_key

from .company_memory import decide
from .db import Company
from .deps import api_error
from .routes_auth import Strict

Kind = Literal["purchase", "sales", "credit_note", "debit_note"]
KINDS: tuple[Kind, ...] = ("purchase", "sales", "credit_note", "debit_note")
# the voucher type each kind of bill is entered in, as Tally reserves it
RESERVED: dict[str, str] = {
    "purchase": "Purchase",
    "sales": "Sales",
    "credit_note": "Credit Note",
    "debit_note": "Debit Note",
}
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]

# what "remember" saves into the company's booking settings
_REMEMBERED = ("use_inventory", "godown", "bill_by_bill", "deduct_tds", "voucher_type_names")


class ExportChoices(Strict):
    """The answers given for one export. A missing answer means the company's usual way."""

    kinds: list[Kind] | None = Field(default=None, min_length=1, max_length=4)
    with_items: bool | None = None
    godown: Name | None = None
    bill_by_bill: bool | None = None
    deduct_tds: bool | None = None
    voucher_types: dict[Kind, Name] | None = None
    remember: bool = False  # make these the company's usual way


def _names(c: Company, kind: str) -> list[str] | None:
    """Names of one kind of master in the client's Tally (None: its files were not read)."""
    if not c.tally_masters:
        return None
    names = (c.tally_masters.get("names") or {}).get(kind)
    return list(names) if isinstance(names, list) else None


def voucher_types_for(c: Company) -> dict[str, list[str]]:
    """The client's voucher types for each kind of bill: the reserved one and every type made under it."""
    parents: dict[str, str] = ((c.tally_masters or {}).get("book") or {}).get("voucher_types") or {}
    by_key = {name_key(k): v for k, v in parents.items()}
    out: dict[str, list[str]] = {}
    for kind, reserved in RESERVED.items():
        found = []
        for name in parents:
            at, seen = name, set()
            while at and name_key(at) not in seen and name_key(at) != name_key(reserved):
                seen.add(name_key(at))
                at = by_key.get(name_key(at), "")
            if at and name_key(at) == name_key(reserved):
                found.append(name)
        if found:
            out[kind] = sorted(found, key=lambda n: (name_key(n) != name_key(reserved), n.casefold()))
    return out


def _goods(inv: ExtractedInvoice) -> bool:
    """A bill with at least one line counted in a quantity: the lines stock items would come from."""
    return any(it.quantity.effective for it in inv.active_items)


def _plural(n: int, one: str, many: str | None = None) -> str:
    return f"{n} {one if n == 1 else many or one + 's'}"


def plan(c: Company, bills: list[tuple[VoucherCategory | None, ExtractedInvoice]]) -> dict[str, Any]:
    """What to ask before exporting these bills, with the company's usual answers and why they are usual."""
    m = c.ledger_mapping or {}
    mapping = LedgerMapping.model_validate(m)
    kinds = Counter(cat.value for cat, _ in bills if cat is not None)
    goods = Counter(cat.value for cat, inv in bills if cat is not None and _goods(inv))
    tm = c.tally_masters or {}
    tx = tm.get("transactions") or {}
    items_in_tally = _names(c, "Stock item")

    # stock items or amounts only is asked every time there are goods bills; the usual way is shown beside it
    usual_items = mapping.use_inventory
    if tx.get("with_items") or tx.get("without_items"):
        why = (
            f"In its Tally, {_plural(int(tx.get('with_items') or 0), 'bill')} were entered with stock items and "
            f"{int(tx.get('without_items') or 0)} with amounts only."
        )
    elif items_in_tally:
        why = f"Its Tally has {_plural(len(items_in_tally), 'stock item')}."
    elif items_in_tally is not None:
        why = "Its Tally file has no stock items: it may keep accounts only."
    else:
        why = None
    warn_items = (
        "Its Tally file has no stock items. If the company does not maintain inventory (F11), Tally refuses bills "
        "with stock items."
        if items_in_tally is not None and not items_in_tally
        else None
    )

    godowns = _names(c, "Godown") or []
    vtypes = voucher_types_for(c)
    return {
        "bills": {k: kinds[k] for k in KINDS if kinds.get(k)},
        "goods_bills": {k: goods[k] for k in KINDS if goods.get(k)},
        "unclassified": sum(1 for cat, _ in bills if cat is None),
        "with_items": {
            "usual": usual_items,
            "why": why,
            "warn_with": warn_items,
            "batch_items": len(mapping.batch_items),
        },
        "godowns": godowns,
        "godown": mapping.godown,
        "bill_by_bill": mapping.bill_by_bill,
        "tds": {"possible": bool(mapping.tds_natures), "usual": mapping.deduct_tds},
        "voucher_types": {
            k: {"usual": mapping.voucher_type_names.get(k, RESERVED[k]), "options": vtypes.get(k) or []}
            for k in KINDS
            if kinds.get(k)
        },
        "tally_read": bool(tm),
    }


def _bad(code: str, message: str) -> Exception:
    return api_error(status.HTTP_422_UNPROCESSABLE_ENTITY, code, message)


def apply(c: Company, mapping: LedgerMapping, ch: ExportChoices) -> tuple[LedgerMapping, dict[str, Any]]:
    """The booking settings for this export, and what changed from the company's usual way (for ``remember``).

    Answers that name something in Tally are checked against the client's Tally files when they were read."""
    upd: dict[str, Any] = {}
    if ch.with_items is not None:
        upd["use_inventory"] = ch.with_items
    if ch.godown is not None:
        known = _names(c, "Godown")
        if known is not None and name_key(ch.godown) not in {name_key(g) for g in known}:
            raise _bad("unknown_godown", f"The client's Tally has no godown “{ch.godown}”.")
        upd["godown"] = next((g for g in known or [] if name_key(g) == name_key(ch.godown)), ch.godown)
    if ch.bill_by_bill is not None:
        upd["bill_by_bill"] = ch.bill_by_bill
    if ch.deduct_tds is not None:
        if ch.deduct_tds and not mapping.tds_natures:
            raise _bad(
                "tds_unknown",
                "TDS cannot be deducted: the company's TDS details come from its Tally masters file (Companies).",
            )
        upd["deduct_tds"] = ch.deduct_tds
    if ch.voucher_types:
        known_types = voucher_types_for(c)
        names = dict(mapping.voucher_type_names)
        for kind, name in ch.voucher_types.items():
            options = known_types.get(kind)
            if options and name_key(name) not in {name_key(o) for o in options}:
                raise _bad(
                    "unknown_voucher_type", f"“{name}” is not a {RESERVED[kind]} voucher type in the client's Tally."
                )
            names[kind] = next((o for o in options or [] if name_key(o) == name_key(name)), name)
        upd["voucher_type_names"] = names
    return mapping.model_copy(update=upd), upd


def chosen(mapping: LedgerMapping, kinds: list[str], goods: bool) -> dict[str, Any]:
    """What an export was made with, kept with it and shown beside it."""
    return {
        "kinds": kinds,
        "with_items": mapping.use_inventory if goods else None,
        "godown": mapping.godown if goods and mapping.use_inventory else None,
        "bill_by_bill": mapping.bill_by_bill,
        "deduct_tds": mapping.deduct_tds if "purchase" in kinds else None,
        "voucher_types": {k: mapping.voucher_type_names.get(k, RESERVED[k]) for k in kinds},
    }


def remember(c: Company, upd: dict[str, Any]) -> list[str]:
    """Make this export's answers the company's usual way. Returns the settings changed.

    They are noted as chosen on purpose, so that reading the client's Tally files again does not undo them."""
    current = dict(c.ledger_mapping or {})
    changed = [k for k in _REMEMBERED if k in upd and current.get(k) != upd[k]]
    if changed:
        c.ledger_mapping = {**current, **{k: upd[k] for k in changed}}
    for k in _REMEMBERED:
        if k in upd and k != "voucher_type_names":
            decide(c, k)
    before = LedgerMapping.model_validate(current).voucher_type_names  # with the standard names where none was set
    for kind, name in (upd.get("voucher_type_names") or {}).items():
        if before.get(kind) != name:
            decide(c, "voucher_type_names", kind)
    return changed
