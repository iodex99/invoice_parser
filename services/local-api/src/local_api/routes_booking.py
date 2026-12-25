"""How a document will be entered in Tally, and the choices a reviewer makes about it.

Three things can be chosen while reviewing and are remembered for the company: the party's ledger, the ledger a
supplier's bills go to (or this bill only), and the stock item a description on the invoice stands for.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, status
from pydantic import Field
from sqlalchemy.orm.exc import StaleDataError
from tally_templates.vouchers import PURCHASE_LEDGER, LedgerMapping, name_key, party_ledger

from . import audit
from .booking import booking_view, remember
from .company_masters import known_names
from .company_memory import LEDGER_GONE, decide, undecide
from .db import Company
from .deps import CanReview, CanView, DbDep, api_error
from .processing import effective_classification, evaluate_document, load_invoice, recheck_open_documents
from .routes_auth import Strict
from .routes_docs import EDITABLE, _check_lock, _check_version, _company, _doc

router = APIRouter(prefix="/api")
MAX_NAME = 256


class BookingIn(Strict):
    """Only what is sent changes. Names must be ones Tally has, when the company's masters were read."""

    version: int
    # an expense ledger, "*" for the purchase ledger, or "" to go back to what the app works out
    ledger: str | None = Field(default=None, max_length=MAX_NAME)
    # for every bill of this supplier from now on (else only this bill)
    for_supplier: bool = True
    party_ledger: str | None = Field(default=None, min_length=1, max_length=MAX_NAME)
    # description on the invoice -> stock item in Tally ("" forgets it)
    stock_items: dict[str, str] | None = Field(default=None, max_length=200)


@router.get("/documents/{doc_id}/booking")
def get_booking(doc_id: str, p: CanView, db: DbDep) -> dict[str, Any]:
    d = _doc(db, doc_id, p.user)
    c = db.get(Company, d.company_id)
    if not d.extraction or c is None:
        raise api_error(status.HTTP_409_CONFLICT, "no_extraction", "No invoice was read from this file.")
    return booking_view(db, c, d)


def _name(c: Company, kind: str, raw: str) -> str:
    """A name from Tally, spelled as Tally spells it."""
    name = " ".join(raw.split())
    if not name or len(name) > MAX_NAME or any(ord(ch) < 32 for ch in name):
        raise api_error(422, "invalid_name", "That is not a name Tally can have.")
    names = known_names(c.tally_masters, c.added_masters).get(kind) if c.tally_masters else None
    if names is None:
        return name
    found = next((n for n in names if name_key(n) == name_key(name)), None)
    if found is None:
        raise api_error(
            422,
            "unknown_master",
            f"“{name}” is not in this company's Tally. Pick one from the list, or add it under Companies first.",
        )
    return found


@router.patch("/documents/{doc_id}/booking")
def set_booking(doc_id: str, body: BookingIn, p: CanReview, db: DbDep) -> dict[str, Any]:
    d = _doc(db, doc_id, p.user)
    _check_version(d, body.version)
    _check_lock(d, p.user.id)
    if d.status not in EDITABLE or not d.extraction:
        raise api_error(status.HTTP_409_CONFLICT, "invalid_state", f"A {d.status} document cannot be changed.")
    c = _company(db, d.company_id, p.user)
    mapping = LedgerMapping.model_validate(c.ledger_mapping or {})
    inv = load_invoice(d)
    cls = effective_classification(inv, c, (d.classification or {}).get("override_category"))
    party = cls.counterparty
    changed: list[str] = []
    if body.party_ledger is not None:
        if party is None:
            raise api_error(status.HTTP_409_CONFLICT, "not_classified", "Choose the voucher type first.")
        name = _name(c, "Ledger", body.party_ledger)
        gstin, printed = party.gstin.effective, party.legal_name.effective
        if gstin:
            mapping.party_ledger_by_gstin = {**mapping.party_ledger_by_gstin, gstin: name}
            decide(c, "party_ledger_by_gstin", gstin)
        elif printed:
            mapping.party_ledger_by_name = remember(mapping.party_ledger_by_name, printed, name)
            decide(c, "party_ledger_by_name", printed)
        else:
            raise api_error(422, "missing_party", "The invoice has no party name. Fill it in first.")
        changed.append("party_ledger")
    if body.ledger is not None:
        ledger = body.ledger.strip()
        if ledger and ledger != PURCHASE_LEDGER:
            ledger = _name(c, "Ledger", ledger)
        if body.for_supplier:
            key = party_ledger(party, mapping) if party is not None else None
            if not key:
                raise api_error(422, "missing_party", "The invoice has no party name. Fill it in first.")
            mapping.purchase_ledger_by_party = remember(mapping.purchase_ledger_by_party, key, ledger or None)
            if ledger:
                decide(c, "purchase_ledger_by_party", key)
            else:  # the earlier choice is undone: the next reading may say where the supplier's bills go again
                undecide(c, "purchase_ledger_by_party", key)
            d.book_ledger = None
            changed.append("supplier_ledger")
        else:
            d.book_ledger = ledger or None
            changed.append("bill_ledger")
    if body.stock_items:
        on_invoice = {name_key(i.description.effective) for i in inv.active_items if i.description.effective}
        for desc, item in body.stock_items.items():
            if name_key(desc) not in on_invoice:
                raise api_error(422, "invalid_name", "That description is not on the invoice.")
            mapping.stock_item_by_description = remember(
                mapping.stock_item_by_description, desc, _name(c, "Stock item", item) if item.strip() else None
            )
        changed.append("stock_items")
    new = LedgerMapping.model_validate(mapping.model_dump()).model_dump(mode="json")
    if set(changed) - {"bill_ledger"} and new != c.ledger_mapping:
        c.ledger_mapping = new
    if any(i.code == LEDGER_GONE for i in inv.issues):  # held for a ledger Tally no longer has: is it settled now?
        evaluate_document(db, d, inv, c)
        if set(changed) - {"bill_ledger"}:
            recheck_open_documents(db, c)  # the supplier's other bills too
    # which kind of choice was made, never the names: they are client data
    audit.record(
        db, "document.booking_set", user=p.user, entity="document", entity_id=d.id, details={"changed": changed}
    )
    try:
        db.commit()
    except StaleDataError as e:
        db.rollback()
        raise api_error(status.HTTP_409_CONFLICT, "stale", "Something changed meanwhile. Reload and try again.") from e
    return {**booking_view(db, c, d), "version": d.version}
