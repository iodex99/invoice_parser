"""Firm-local learning from reviewer corrections. Nothing leaves the server.

When a reviewer corrects a field on an invoice and approves it, the correction is remembered for that supplier
(by GSTIN): "on invoices from 27AAKFS4821M1ZX, a supplier name read as X means Y", or "the item described as D
has HSN H". Later invoices from the same supplier with the same original reading get the corrected value.

* The value is marked ``learned`` with the rule id, and the original reading is kept as evidence.
* A rule never overrides a value that differs from the reading it was learned from.
* Rules are versioned and audited. Firm Admins and Reviewers can list and switch them off.
"""

from __future__ import annotations

import hashlib
import re
from typing import Any

from invoice_engine.gstin import validate as validate_gstin
from invoice_engine.models import Evidence, ExtractedInvoice, FieldStatus, Method
from sqlalchemy import select
from sqlalchemy.orm import Session as DbSession

from . import audit
from .db import Company, LearningRule, User

PARTY_FIELDS = ("legal_name", "trade_name", "state", "pincode")
ITEM_FIELDS = ("hsn_sac", "uom")
KIND_PREFIX = "fc"


def _norm(s: Any) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(s or "").lower()).strip()


def _supplier_key(inv: ExtractedInvoice) -> str | None:
    g = inv.supplier.gstin.effective
    if g and validate_gstin(str(g)).valid:
        return str(g).upper()
    return None


def _kind(field: str, match: str) -> str:
    return f"{KIND_PREFIX}:{field}:{hashlib.sha1(match.encode(), usedforsecurity=False).hexdigest()[:12]}"


def _active(db: DbSession, company_id: str, supplier: str) -> list[LearningRule]:
    q = select(LearningRule).where(
        LearningRule.company_id == company_id,
        LearningRule.scope == "supplier",
        LearningRule.scope_key == supplier,
        LearningRule.active.is_(True),
    )
    return list(db.execute(q).scalars())


def corrections(inv: ExtractedInvoice) -> list[tuple[str, str, str, str]]:
    """(field, match, original, corrected) for every learnable user correction on this invoice."""
    out = []
    for side in ("supplier", "buyer"):
        party = getattr(inv, side)
        for name in PARTY_FIELDS:
            f = getattr(party, name)
            if f.user_value is not None and _norm(f.user_value) != _norm(f.value):
                out.append((f"{side}.{name}", _norm(f.value), str(f.value or ""), str(f.user_value)))
    for item in inv.items:
        if item.removed or item.added_by_user:  # nothing was read there to learn a correction from
            continue
        desc = _norm(item.description.effective)
        if not desc:
            continue
        for name in ITEM_FIELDS:
            f = getattr(item, name)
            if f.user_value is not None and _norm(f.user_value) != _norm(f.value):
                out.append((f"items.{name}", f"{desc}|{_norm(f.value)}", str(f.value or ""), str(f.user_value)))
    return out


def learn_from(db: DbSession, inv: ExtractedInvoice, company: Company, user: User, doc_id: str) -> int:
    """Record or confirm rules from an approved invoice. Returns the number of rules created or confirmed."""
    supplier = _supplier_key(inv)
    if supplier is None:
        return 0  # rules are keyed by a valid supplier GSTIN only
    n = 0
    for field, match, original, corrected in corrections(inv):
        kind = _kind(field, match)
        versions = list(
            db.execute(
                select(LearningRule)
                .where(
                    LearningRule.company_id == company.id,
                    LearningRule.scope == "supplier",
                    LearningRule.scope_key == supplier,
                    LearningRule.kind == kind,
                )
                .order_by(LearningRule.version.desc())
            ).scalars()
        )
        latest = versions[0] if versions else None
        if latest and latest.active and latest.payload.get("value") == corrected:
            latest.payload = {**latest.payload, "confirmations": int(latest.payload.get("confirmations", 1)) + 1}
            n += 1
            continue
        for r in versions:
            r.active = False
        rule = LearningRule(
            company_id=company.id,
            scope="supplier",
            scope_key=supplier,
            kind=kind,
            version=(latest.version + 1) if latest else 1,
            created_by=user.id,
            payload={
                "field": field,
                "match": match,
                "original": original,
                "value": corrected,
                "confirmations": 1,
                "learned_from_document": doc_id,
            },
        )
        db.add(rule)
        db.flush()
        audit.record(
            db,
            "learning.rule_learned",
            user=user,
            entity="learning_rule",
            entity_id=rule.id,
            details={"field": field, "supplier": supplier, "version": rule.version},
        )
        n += 1
    return n


def apply_rules(db: DbSession, inv: ExtractedInvoice, company_id: str) -> list[str]:
    """Apply active rules to a freshly extracted invoice. Returns the ids of the rules applied."""
    supplier = _supplier_key(inv)
    if supplier is None:
        return []
    applied: list[str] = []
    for rule in _active(db, company_id, supplier):
        p = rule.payload
        field, match, value = str(p.get("field", "")), str(p.get("match", "")), str(p.get("value", ""))
        targets = []
        if field.startswith(("supplier.", "buyer.")):
            side, name = field.split(".", 1)
            f = getattr(getattr(inv, side), name, None)
            if f is not None and _norm(f.value) == match:
                targets.append(f)
        elif field.startswith("items."):
            name = field.split(".", 1)[1]
            desc_match, _, old = match.partition("|")
            for item in inv.active_items:
                f = getattr(item, name, None)
                if f is not None and _norm(item.description.effective) == desc_match and _norm(f.value) == old:
                    targets.append(f)
        for f in targets:
            if f.user_value is not None:
                continue
            page = f.evidence.page if f.evidence else None
            bbox = f.evidence.bbox if f.evidence else None
            raw = f.raw if f.raw is not None else (str(f.value) if f.value is not None else None)
            f.value = value
            f.evidence = Evidence(method=Method.LEARNED, page=page, bbox=bbox, raw_text=raw, rule=f"learned:{rule.id}")
            f.status = FieldStatus.OK
            f.messages.append(
                f"Set from a rule learned from an earlier review (confirmed {p.get('confirmations', 1)} time(s)); "
                f"the document reads {raw!r}."
            )
            applied.append(rule.id)
    return applied


def rule_out(r: LearningRule) -> dict[str, Any]:
    p = r.payload
    return {
        "id": r.id,
        "supplier_gstin": r.scope_key,
        "field": p.get("field"),
        "original": p.get("original"),
        "value": p.get("value"),
        "confirmations": p.get("confirmations", 1),
        "version": r.version,
        "active": r.active,
        "created_at": r.created_at.isoformat(),
        "created_by": r.created_by,
    }
