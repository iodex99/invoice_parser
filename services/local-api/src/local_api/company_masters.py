"""Masters added by hand: ledgers (and items, units, voucher types, godowns) created in the client's TallyPrime after
its masters file was read.

The masters file is read once when the company is set up. A ledger or two created in Tally later does not need a new
file: it is added here by name, and exports then count it as present in Tally. Reading the file again makes the file
the record again: an added name the new file holds is dropped from the hand-added list.

Only names are kept, with the ledger's group and GSTIN when given, so a person can see what was added and why. Nothing
here checks Tally: an added name is what a person said exists there.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from invoice_engine import gstin as gstin_mod
from pydantic import Field

from .routes_auth import Strict

# the kinds of master an export names, as ``tally_templates.masters.master_names`` keys them
MasterKind = Literal["Ledger", "Voucher type", "Stock item", "Unit", "Godown"]
# the group a ledger is created under in Tally, for the person reading the list later; "Other" for any other group
LedgerGroup = Literal[
    "Sundry Creditors",
    "Sundry Debtors",
    "Purchase Accounts",
    "Sales Accounts",
    "Direct Expenses",
    "Indirect Expenses",
    "Indirect Incomes",
    "Duties & Taxes",
    "Other",
]
MAX_ADDED = 2000
MAX_NAME = 256


class MasterError(ValueError):
    pass


class AddedMasterIn(Strict):
    kind: MasterKind = "Ledger"
    name: str = Field(min_length=1, max_length=MAX_NAME)
    under: LedgerGroup | None = None
    gstin: str | None = Field(default=None, max_length=20)
    # when an entry already in the list was first added, sent back so an edited (renamed) entry keeps it; kept only
    # if it is the date of an entry the company already has, so a date cannot be made up
    added_at: str | None = Field(default=None, max_length=40)


def name_key(name: str) -> str:
    """Tally compares master names without case (as ``missing_masters`` does)."""
    return name.strip().casefold()


def _file_keys(file_names: dict[str, Any] | None, kind: str) -> set[str]:
    names = (file_names or {}).get(kind) or []
    return {name_key(n) for n in names if isinstance(n, str)}


def clean_added(
    entries: list[AddedMasterIn],
    *,
    existing: list[dict[str, Any]] | None,
    file_names: dict[str, Any] | None,
    user_id: str,
    now: datetime,
) -> list[dict[str, Any]]:
    """The hand-added list as it is saved: names checked, one entry per kind and name, none the file already holds.

    An entry that was already in the list keeps when and by whom it was added, also when it was edited: it is then
    found by the ``added_at`` it was sent back with."""
    kept = [e for e in existing or [] if isinstance(e, dict)]
    before = {(e.get("kind"), name_key(str(e.get("name", "")))): e for e in kept}
    by_date = {e["added_at"]: e for e in kept if isinstance(e.get("added_at"), str)}
    out: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for e in entries:
        name = e.name.strip()
        if not name or any(ord(c) < 32 for c in name):
            raise MasterError(f"“{name[:60]}” is not a name Tally can have.")
        gstin = None
        if e.gstin and e.gstin.strip():
            if e.kind != "Ledger":
                raise MasterError("Only a ledger has a GSTIN.")
            gstin = e.gstin.strip().upper().replace(" ", "")
            chk = gstin_mod.validate(gstin)
            if not chk.valid:
                raise MasterError(f"{gstin} is not a valid GSTIN ({chk.reason or 'checksum failed'}).")
        key = (e.kind, name_key(name))
        if key in seen or key[1] in _file_keys(file_names, e.kind):
            continue
        seen.add(key)
        old = before.get(key) or (by_date.get(e.added_at, {}) if e.added_at else {})
        out.append(
            {
                "kind": e.kind,
                "name": name,
                "under": e.under if e.kind == "Ledger" else None,
                "gstin": gstin,
                "added_at": old.get("added_at") or now.isoformat(),
                "added_by": old.get("added_by") or user_id,
            }
        )
    if len(out) > MAX_ADDED:
        raise MasterError(f"At most {MAX_ADDED:,} masters can be added by hand. Read the client's Tally file again.")
    return out


def prune_added(added: list[dict[str, Any]] | None, file_names: dict[str, Any] | None) -> list[dict[str, Any]]:
    """The hand-added entries the (new) Tally file does not hold."""
    return [
        e
        for e in added or []
        if isinstance(e, dict) and name_key(str(e.get("name", ""))) not in _file_keys(file_names, str(e.get("kind")))
    ]


def known_names(tally_masters: dict[str, Any] | None, added: list[dict[str, Any]] | None) -> dict[str, list[str]]:
    """The names an export is checked against: the Tally file's, plus those added by hand.

    A hand-added name counts only for a kind the file was read for: a kind the file did not record is not checked at
    all (see ``missing_masters``), and one added name must not make every other name of that kind look missing."""
    names: dict[str, list[str]] = {
        k: list(v) for k, v in ((tally_masters or {}).get("names") or {}).items() if isinstance(v, list)
    }
    for e in added or []:
        if isinstance(e, dict) and e.get("kind") in names and isinstance(e.get("name"), str):
            names[str(e["kind"])].append(e["name"])
    return names


def added_out(added: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    """What the app shows: the person who added an entry is kept on the server only (see the audit trail)."""
    return [
        {k: e.get(k) for k in ("kind", "name", "under", "gstin", "added_at")}
        for e in added or []
        if isinstance(e, dict)
    ]
