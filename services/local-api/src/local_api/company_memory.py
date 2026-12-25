"""What the app remembers about how a company books, and what it does with it.

Three sources, in this order of weight: what a person chose on purpose (``Company.decided``), how the client's bills
were booked in Tally (``TallyBill.habit``), and what the masters say. Here they are kept in step when names change in
Tally, protected when files are read again, shown to a person with the evidence, and put to use in review.

Names are client data: they are answered to people who may see the company, and never written to the audit trail.
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable, Mapping
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation
from typing import Any
from zoneinfo import ZoneInfo

from invoice_engine.models import Issue
from sqlalchemy import func, or_, select, update
from sqlalchemy.orm import Session as DbSession
from tally_templates.masters import Suggestion
from tally_templates.transactions import (
    REMEMBER_DAYS,
    BookedBill,
    Change,
    Habit,
    Learned,
    LedgerBook,
    Renames,
    dominant,
    rename_habit,
    with_earlier,
)
from tally_templates.vouchers import LedgerMapping, Voucher, name_key, rupees

from .company_masters import known_names
from .db import Company, Document, TallyBill

IST = ZoneInfo("Asia/Kolkata")
UNUSUAL_TOTAL = "unusual_total"
LEDGER_GONE = "gone_from_tally"
_ENOUGH_BILLS = 5  # a supplier's usual size of bill is known from this many
_FAR_OUT = 5  # a total this many times the largest bill so far is worth a look
_LAST = 3
_MAX_SUPPLIERS = 500
_OLD_DAYS = 120  # files read longer ago than this are due to be read again

# ------------------------------------------------------------------------------------------ the settings
# settings kept by name -> the kind of master their names and their values are (None: not a name in Tally)
BY_NAME: dict[str, tuple[str | None, str | None]] = {
    "overrides": (None, "Ledger"),
    "purchase_ledger_by_sac": (None, "Ledger"),
    "purchase_ledger_by_party": ("Ledger", "Ledger"),
    "party_ledger_by_gstin": (None, "Ledger"),
    "party_ledger_by_name": (None, "Ledger"),
    "tds_nature_by_ledger": ("Ledger", None),
    "godown_by_party": ("Ledger", "Godown"),
    "stock_item_by_description": (None, "Stock item"),
    "voucher_type_names": (None, "Voucher type"),
    "unit_aliases": (None, "Unit"),
}
_NAMED_ONLY = {"tds_parties": "Ledger", "foreign_currency_ledgers": "Ledger"}  # their values are facts, not choices
LEDGER_FIELDS = tuple(
    k
    for k in LedgerMapping.model_fields
    if k not in BY_NAME
    and k not in _NAMED_ONLY
    and k != "tds_natures"
    and (k.endswith("_ledger") or "_ledger_" in k or k.startswith(("input_", "output_")))
)
FOLLOWABLE = (
    "use_inventory",
    "godown",
    "bill_by_bill",
    "deduct_tds",
    "voucher_type_names",
    "purchase_ledger_by_party",
)  # what the bills in Tally can settle on their own (``follow_tally``)
ONE_VALUE = ("use_inventory", "godown", "bill_by_bill", "deduct_tds", *LEDGER_FIELDS)

_KINDS = {"sales": "Sales", "purchase": "Purchases", "credit_note": "Credit notes", "debit_note": "Debit notes"}
_NATURES = {
    "local": "within the state",
    "interstate": "to other states",
    "exempt": "without GST",
    "export": "outside India",
}
_ORDER = {"use_inventory": 0, "godown": 1, "bill_by_bill": 2, "deduct_tds": 3}


def _get(m: Mapping[str, Any], name: str) -> Any:
    """The entry for a name, compared as Tally compares names."""
    if name in m:
        return m[name]
    k = name_key(name)
    return next((v for n, v in m.items() if name_key(n) == k), None)


def said(key: str, name: str | None, v: Any) -> str:
    """A setting's value in plain words."""
    if key == "use_inventory":
        return "goods bills with stock items" if v else "goods bills as amounts only"
    if key == "godown":
        return f"stock in “{v}”"
    if key == "bill_by_bill":
        return "bills raised bill by bill" if v else "bills on account, not bill by bill"
    if key == "deduct_tds":
        return "TDS deducted on the bill" if v else "TDS not deducted on the bill"
    if key == "voucher_type_names":
        what = _KINDS.get(name or "", name)
        return f"{what} as “{v}” vouchers" if v else f"{what} as usual"
    if key == "purchase_ledger_by_party":
        if not v:
            return f"{name}: {'several ledgers on one bill' if v == '' else 'no ledger of its own'}"
        return f"{name}: bills to {'the purchase ledger' if v == '*' else f'“{v}”'}"
    if key == "godown_by_party":
        return f"{name}: goods to “{v}”" if v else f"{name}: goods to the usual godown"
    if key == "party_ledger_by_gstin":
        return f"GSTIN {name} as the party “{v}”" if v else f"GSTIN {name} matched by name"
    if key == "overrides" and name and ":" in name:  # "purchase_interstate:18"
        use, rate = name.split(":", 1)
        return f"{use.replace('_', ' ')} at {rate}% to “{v}”" if v else f"{use.replace('_', ' ')} at {rate}% as usual"
    if ":" in key:  # a sales or purchase ledger, by what the bill is
        side, nature = key.split(":", 1)
        return f"{side} {_NATURES.get(nature, nature)} to “{v}”"
    what = f"{key.replace('_', ' ')}{f' ({name})' if name else ''}"
    return f"{what}: “{v}”" if v else f"{what}: not set"


# ------------------------------------------------------------------------------------------ choices made on purpose
def today() -> date:
    return datetime.now(IST).date()


def decide(c: Company, key: str, name: str | None = None) -> None:
    """Note that a person chose ``key`` (for ``name``, in a setting kept by name) on purpose today."""
    day = today().isoformat()
    d = dict(c.decided or {})
    if name is None:
        d[key] = day
    else:
        d[key] = {**{k: v for k, v in (d.get(key) or {}).items() if name_key(k) != name_key(name)}, name: day}
    c.decided = d


def undecide(c: Company, key: str, name: str | None = None) -> bool:
    """Forget that ``key`` was chosen on purpose. Returns whether it was."""
    d = dict(c.decided or {})
    if key not in d:
        return False
    if name is None or not isinstance(d[key], dict):
        del d[key]
    else:
        left = {k: v for k, v in d[key].items() if name_key(k) != name_key(name)}
        if len(left) == len(d[key]):
            return False
        d[key] = left
        if not left:
            del d[key]
    c.decided = d or None
    return True


def chosen_on(decided: Mapping[str, Any] | None, key: str, name: str | None = None) -> str | None:
    v = (decided or {}).get(key)
    if name is not None:
        v = _get(v, name) if isinstance(v, dict) else None
    return v if isinstance(v, str) else None


def note_hand_changes(
    c: Company,
    before: Mapping[str, Any],
    after: Mapping[str, Any],
    suggested: Mapping[str, Any] | None,
    *,
    standing: Iterable[str] = (),
    answered: Iterable[str] = (),
) -> None:
    """Settings a person changed themselves in the company form are choices made on purpose. ``suggested``: what the
    Tally files read in the same form say; a setting that follows them is Tally's way again, not a choice, and one
    that was put back against them is a choice too, though it is as it was before (or as every company starts).

    ``standing``: settings under a question the files leave open, where the form keeps the company's answer by itself.
    ``answered``: settings a person gave where the files had no answer to propose."""
    usual = LedgerMapping().model_dump(mode="json")
    old = {**usual, **before}
    # in the form they are saved in, and only what the files said
    whole = LedgerMapping.model_validate(dict(suggested or {})).model_dump(mode="json")
    read: dict[str, Any] = {}
    for key, v in (suggested or {}).items():
        if key in BY_NAME and isinstance(v, dict):
            read[key] = {n: x for n, x in (whole.get(key) or {}).items() if n in v}
        elif key in whole:
            read[key] = whole[key]
    kept, given = set(standing), set(answered)
    for key in ONE_VALUE:
        new = after.get(key)
        if key in read and read[key] == new:
            if new != old.get(key):
                undecide(c, key)
        elif new != old.get(key) or (key in read and key not in kept) or key in given:
            decide(c, key)
    for key in BY_NAME:
        was, now, said_by_tally = old.get(key) or {}, after.get(key) or {}, read.get(key) or {}
        for name in dict.fromkeys([*was, *now, *said_by_tally]):
            new, theirs = _get(now, name), _get(said_by_tally, name)
            declined = theirs is not None and theirs != new and key not in kept
            if not declined and (new == _get(was, name) or (new is None and key not in before)):
                continue  # as it was, or a standard name that was never set here
            if new is not None and theirs == new:
                undecide(c, key, name)
            else:
                decide(c, key, name)


def suggested_settings(sug: Suggestion) -> dict[str, Any]:
    """The settings the files suggest, with the answers chosen beforehand for the questions they leave open."""
    out = dict(sug.ledger_mapping)
    for q in sug.questions:
        for k, v in (q.options[q.default].apply if q.default is not None else {}).items():
            out[k] = {**(out.get(k) or {}), **v} if isinstance(v, dict) else v
    return out


def combined(current: Mapping[str, Any], add: Mapping[str, Any]) -> dict[str, Any]:
    """The settings with a suggestion taken over, as the company form does it (``lib/tally.ts mergeMapping``)."""
    by_name = {*BY_NAME, *_NAMED_ONLY, "tds_natures"}
    out = dict(current)
    for k, v in add.items():
        old = out.get(k)
        out[k] = {**old, **v} if k in by_name and isinstance(old, dict) and isinstance(v, dict) else v
    return out


def open_settings(sug: Suggestion) -> set[str]:
    """The settings the questions left open are about."""
    return {k for q in sug.questions for o in q.options for k in o.apply}


def as_applied(current: Mapping[str, Any], sug: Suggestion, *, keep_answers: bool) -> dict[str, Any]:
    """The settings the company form shows after a reading (``lib/tally.ts applyReading``). ``keep_answers``: where a
    question is open the company's present answer stands, as it does once Tally files were read for it."""

    def holds(apply: Mapping[str, Any]) -> bool:
        for k, v in apply.items():
            cur = current.get(k)
            if isinstance(v, dict):
                if not isinstance(cur, dict) or any(cur.get(n) != x for n, x in v.items()):
                    return False
            elif k not in current or cur != v:
                return False
        return True

    out = combined(current, sug.ledger_mapping)
    for q in sug.questions:
        pick = next((i for i, o in enumerate(q.options) if keep_answers and holds(o.apply)), q.default)
        if pick is None:
            continue
        for o in q.options:
            for k, v in o.apply.items():
                if isinstance(v, dict) and isinstance(out.get(k), dict):
                    out[k] = {n: x for n, x in out[k].items() if n not in v or v[n] != x}
        out = combined(out, q.options[pick].apply)
    return out


def say_usual_ways(sug: Suggestion, current: Mapping[str, Any], learned: Learned | None) -> None:
    """Where the bills in Tally went back to the usual way (the purchase ledger, the usual godown, one ledger for every
    rate), say so in the suggestion: it can only add and overwrite, so leaving the old rule out would keep that rule."""
    if learned is None:
        return
    m = sug.ledger_mapping
    for name, rule in (current.get("purchase_ledger_by_party") or {}).items():
        if rule != "*" and dominant(_get(learned.by_supplier, name) or {}) == "*":
            m["purchase_ledger_by_party"] = {**(m.get("purchase_ledger_by_party") or {}), name: "*"}
    for name, rule in (current.get("godown_by_party") or {}).items():
        top = _get(learned.supplier_godowns, name)
        if top and top != rule and _get(m.get("godown_by_party") or {}, name) is None:
            m["godown_by_party"] = {**(m.get("godown_by_party") or {}), name: top}
    top = dominant(learned.godowns)
    if top and "godown" not in m and current.get("godown") not in (None, top):
        m["godown"] = top
    old = current.get("overrides") or {}
    for key, counts in learned.ledgers_by_rate.items():
        side, nature, rate = key.split(":", 2)
        rate_key = f"{side}{'' if nature == 'local' else f'_{nature}'}:{rate}"
        top = dominant(counts)
        if top and rate_key in old and old[rate_key] != top and rate_key not in (m.get("overrides") or {}):
            m["overrides"] = {**(m.get("overrides") or {}), rate_key: top}


def keep_replaced(sug: Suggestion, current: Mapping[str, Any], replaced: Renames) -> None:
    """At a year end a ledger may be renamed and a new one made under its name. Past bills are then under last year's
    ledger, but bills to come belong in the new one. A setting that names last year's ledger already stays with it."""

    def onward(kind: str | None, mine: Any, theirs: Any) -> Any:
        new = replaced.get(kind or "", {}).get(theirs) if isinstance(theirs, str) else None
        return theirs if new is None or mine == theirs else new

    m = sug.ledger_mapping
    for key in ONE_VALUE:
        kind = "Godown" if key == "godown" else "Ledger" if key in LEDGER_FIELDS else None
        if key in m:
            m[key] = onward(kind, current.get(key), m[key])
    for key, (_, kind) in BY_NAME.items():
        if isinstance(m.get(key), dict):
            mine = current.get(key) or {}
            m[key] = {n: onward(kind, _get(mine, n), v) for n, v in m[key].items()}


def keep_decisions(
    sug: Suggestion,
    current: Mapping[str, Any],
    decided: Mapping[str, Any],
    names: Mapping[str, Iterable[str]] | None = None,
) -> None:
    """Leave out of ``sug`` what would change a setting a person chose on purpose, and say where the files differ.

    The files show how bills were booked until now; a person's choice is about the bills to come, and stands. Only a
    choice that names something Tally no longer has gives way (``names``: what it has now, with what was added by hand;
    None when these files do not say)."""
    m = sug.ledger_mapping
    has = {kind: {name_key(n) for n in ns} for kind, ns in (names or {}).items()}

    def gone(kind: str | None, v: Any) -> bool:
        return bool(kind and has.get(kind) and isinstance(v, str) and v not in ("", "*") and "{" not in v) and (
            name_key(v) not in has[str(kind)]
        )

    def hold(key: str, name: str | None, mine: Any, theirs: Any, kind: str | None) -> bool:
        if gone(kind, mine):
            sug.notes.append(f"“{mine}” was chosen here but is no longer in Tally. Now: {said(key, name, theirs)}.")
            return False
        how = (
            "click “Follow Tally” under What the app knows" if key in FOLLOWABLE else "change it in the ledger settings"
        )
        sug.notes.append(
            f"Kept as chosen: {said(key, name, mine)}. The Tally files show {said(key, name, theirs)}; if that is the "
            f"way now, {how}."
        )
        return True

    for key in ONE_VALUE:
        if key in decided and key in m and m[key] != current.get(key):
            kind = "Godown" if key == "godown" else "Ledger" if key in LEDGER_FIELDS else None
            if hold(key, None, current.get(key), m[key], kind):
                del m[key]
    for key in LEDGER_FIELDS:
        mine = current.get(key)
        if key in decided and mine and not gone("Ledger", mine) and _drop_rates(m, key, current):
            note = f"Kept as chosen: {said(key, None, mine)}, for every GST rate, though Tally has a ledger for some."
            sug.notes.append(note)
    for key, (_, kind) in BY_NAME.items():
        chosen, read = decided.get(key), m.get(key)
        if not isinstance(chosen, dict) or not isinstance(read, dict):
            continue
        mine = current.get(key) or {}
        for name in chosen:
            k = next((x for x in read if name_key(x) == name_key(name)), None)
            if k is None or read[k] == _get(mine, name):
                continue
            if hold(key, name, _get(mine, name), read[k], kind):
                read = {x: v for x, v in read.items() if x != k}
        m[key] = read
        if not read:
            del m[key]
    # a question whose every answer is a choice already made is not asked again
    made = {k for k in ONE_VALUE if k in decided}
    sug.questions = [q for q in sug.questions if not (keys := {k for o in q.options for k in o.apply}) or keys - made]


def _drop_rates(m: dict[str, Any], key: str, current: Mapping[str, Any]) -> bool:
    """New per-rate ledgers of the same use would win over the ledger a person chose for every rate. Returns whether
    there were any."""
    use = key.replace("_ledger", "", 1)
    old = current.get("overrides") or {}
    rates = m.get("overrides")
    if not isinstance(rates, dict):
        return False
    left = {k: v for k, v in rates.items() if k in old or k.split(":", 1)[0] != use}
    if len(left) == len(rates):
        return False
    m["overrides"] = left
    if not left:
        del m["overrides"]
    return True


# settings whose change by a reading is told one by one; the others follow the masters (tax ledgers of a party, units …)
_TOLD = ("voucher_type_names", "purchase_ledger_by_party", "godown_by_party", "party_ledger_by_gstin", "overrides")
# told even when the setting was as every company starts: how bills are entered is never a mere standard name
_WAYS = ("use_inventory", "bill_by_bill", "deduct_tds", "godown", "voucher_type_names")
_TOLD_AT_MOST = 8


def tell_changes(
    sug: Suggestion,
    current: Mapping[str, Any] | None,
    learned: Learned | None,
    *,
    keep_answers: bool = True,
    replaced: Renames | None = None,
) -> None:
    """Say what taking the suggestion over changes in the company's settings, and which ways of booking changed lately.
    ``current``: the settings now (None: a new company, with nothing to change yet). ``keep_answers``: as in
    ``as_applied``. ``replaced``: ledgers whose name a new one took over (``keep_replaced``)."""
    after = as_applied(current or {}, sug, keep_answers=keep_answers)
    onward = (replaced or {}).get("Ledger", {})
    told: set[tuple[str, str | None]] = set()
    notes: list[str] = []
    early: list[str] = []
    for ch in learned.changes if learned else []:
        field = ch.key
        if ":" in field:
            side, nature = field.split(":", 1)
            field = f"{side}_ledger" + ("" if nature == "local" else f"_{nature}")
        now = after.get(field)
        if ch.name is not None:
            now = _get(now or {}, ch.name)
            if field == "purchase_ledger_by_party" and now is None:
                now = "*"
            elif field == "godown_by_party" and now is None:
                now = after.get("godown")
        if ch.now == "" or (now == ch.now and not ch.followed):
            continue  # several ledgers on one bill, or the setting is that way already
        if isinstance(ch.now, str) and ch.now in onward and onward[ch.now] == now:
            continue  # last year's ledger: bills to come go to the one that took its name
        told.add((ch.key, name_key(ch.name) if ch.name is not None else None))
        if now == ch.now:
            if current is None or _get(current.get(field) or {}, ch.name or "") != ch.now:
                notes.append(f"{change_text(ch)} The new way is used.")
        elif ch.early:
            early.append(
                f"{change_text(ch)} That is too little to go by, so the setting is not changed. If this is the way for "
                "good, change it in the ledger settings."
            )
        else:
            notes.append(f"{change_text(ch)} The setting is not changed. If this is the way for good, change it.")
    if current is not None:
        usual = LedgerMapping().model_dump(mode="json")
        for key in (*ONE_VALUE, *_TOLD):
            old, new, first = current.get(key), after.get(key), usual.get(key)
            if key in ONE_VALUE:
                pairs: list[tuple[str | None, Any, Any]] = [(None, old, new)] if old != first or key in _WAYS else []
            else:
                pairs = [
                    (n, v, (new or {}).get(n))
                    for n, v in (old or {}).items()
                    if v != (first or {}).get(n) or key in _WAYS
                ]
            for name, was, now in pairs:
                if was != now and (key, name_key(name) if name is not None else None) not in told:
                    notes.append(f"Changed by these files: {said(key, name, now)}. Before: {said(key, name, was)}.")
    notes += early  # what did change comes first
    if len(notes) > _TOLD_AT_MOST:
        more = len(notes) - _TOLD_AT_MOST
        notes = [*notes[:_TOLD_AT_MOST], f"{more} more: see What the app knows after saving."]
    sug.notes[:0] = notes


# ------------------------------------------------------------------------------------------ names gone from Tally
def gone_names(c: Company) -> dict[str, set[str]]:
    """Names Tally had at an earlier reading and no longer has, by kind (compared without case)."""
    gone = (c.tally_masters or {}).get("gone") or {}
    has = known_names(c.tally_masters, c.added_masters)
    out = {k: {name_key(n) for n in ns} - {name_key(n) for n in has.get(k, [])} for k, ns in gone.items()}
    return {k: v for k, v in out.items() if v}


def gone_in_use(mapping: Mapping[str, Any], gone: Mapping[str, set[str]]) -> list[str]:
    """The settings that still use a name Tally no longer has, in plain words."""

    def lost(kind: str | None, v: Any) -> bool:
        return isinstance(v, str) and name_key(v) in gone.get(kind or "", set())

    out = [said(k, None, mapping[k]) for k in LEDGER_FIELDS if lost("Ledger", mapping.get(k))]
    if lost("Godown", mapping.get("godown")):
        out.append(said("godown", None, mapping["godown"]))
    for key, (_, kind) in BY_NAME.items():
        out += [said(key, n, v) for n, v in (mapping.get(key) or {}).items() if lost(kind, v)]
    for nature, t in (mapping.get("tds_natures") or {}).items():
        if isinstance(t, dict) and lost("Ledger", t.get("ledger")):
            out.append(f"TDS on {nature} to “{t['ledger']}”")
    return out


def ledger_gone(c: Company, voucher: Voucher | None) -> Issue | None:
    """A bill about to be booked with a name that is gone from Tally is held for a person."""
    gone = gone_names(c)
    if voucher is None or not gone:
        return None
    used: list[tuple[str, str | None]] = [("Ledger", e.ledger) for e in voucher.entries]
    used += [("Voucher type", voucher.voucher_type_name)]
    used += [("Godown", a.godown) for e in voucher.entries for a in e.items]
    lost = list(dict.fromkeys(n for kind, n in used if n and name_key(n) in gone.get(kind, set())))
    if not lost:
        return None
    names = ", ".join(f"“{n}”" for n in lost)
    return Issue(
        code=LEDGER_GONE,
        severity="warning",
        message=(
            f"This bill would use {names}, which Tally no longer has. Choose another here, or change it in the "
            "company's ledger settings."
        ),
        fields=[],
    )


def change_text(ch: Change) -> str:
    now, was = said(ch.key, ch.name, ch.now), said(ch.key, ch.name, ch.was)
    d = ch.since
    return f"Changed since {d[8:10]}-{d[5:7]}-{d[:4]}, the last {ch.bills} bills: {now}. Before that: {was}."


# ------------------------------------------------------------------------------------------ names changed in Tally
def rename_mapping(m: Mapping[str, Any], names: Renames) -> dict[str, Any]:
    """The ledger settings with the names Tally has now (the company form does the same, ``lib/tally.ts``)."""
    out = dict(m)

    def new(kind: str | None, v: Any) -> Any:
        return names.get(kind, {}).get(v, v) if kind and isinstance(v, str) else v

    for key in LEDGER_FIELDS:
        if key in out:
            out[key] = new("Ledger", out[key])
    if "godown" in out:
        out["godown"] = new("Godown", out["godown"])
    for key, (of_name, of_value) in BY_NAME.items():
        if isinstance(out.get(key), dict):
            out[key] = {new(of_name, k): new(of_value, v) for k, v in out[key].items()}
    for key, of_name in _NAMED_ONLY.items():
        if isinstance(out.get(key), dict):
            out[key] = {new(of_name, k): v for k, v in out[key].items()}
    if isinstance(out.get("tds_natures"), dict):
        out["tds_natures"] = {
            k: {**v, "ledger": new("Ledger", v.get("ledger"))} if isinstance(v, dict) else v
            for k, v in out["tds_natures"].items()
        }
    if isinstance(out.get("batch_items"), list):
        out["batch_items"] = [new("Stock item", v) for v in out["batch_items"]]
    return out


def rename_decided(decided: Mapping[str, Any] | None, names: Renames) -> dict[str, Any] | None:
    if not decided:
        return None
    out = dict(decided)
    for key, (of_name, _) in BY_NAME.items():
        if of_name and isinstance(out.get(key), dict):
            out[key] = {names.get(of_name, {}).get(k, k): v for k, v in out[key].items()}
    return out


def rename_kept(db: DbSession, c: Company, names: Renames) -> int:
    """Carry names changed in Tally into what is kept: past bills, choices made on purpose, and the ledger chosen on
    bills not exported yet. The ledger settings come renamed from the company form. Returns how many names changed."""
    if not names:
        return 0
    c.decided = rename_decided(c.decided, names)
    led = names.get("Ledger", {})
    bills = db.execute(select(TallyBill.id, TallyBill.party, TallyBill.habit).where(TallyBill.company_id == c.id))
    ways: dict[str, dict[str, Any] | None] = {}  # most bills are booked like many others: each way is renamed once
    changed: list[dict[str, Any]] = []
    for row_id, party, habit in bills.all():
        way = str(habit)
        if way not in ways:
            ways[way] = _rename_habit(habit, names)
        if led.get(party, party) != party or ways[way] != habit:
            changed.append({"id": row_id, "party": led.get(party, party), "habit": ways[way]})
    if changed:
        db.execute(update(TallyBill), changed)
    if led:
        q = select(Document).where(Document.company_id == c.id, Document.book_ledger.in_(list(led)))
        for doc in db.execute(q).scalars():
            if doc.status != "exported" and doc.book_ledger:
                doc.book_ledger = led[doc.book_ledger]
    return sum(len(v) for v in names.values())


def _rename_habit(habit: dict[str, Any] | None, names: Renames) -> dict[str, Any] | None:
    if habit is None:
        return None
    try:
        old = Habit.model_validate(habit)
    except ValueError:  # written by a future version: kept as it is, not counted
        return habit
    new = rename_habit(old, names)
    return habit if new == old else new.model_dump(mode="json", exclude_defaults=True)


# ------------------------------------------------------------------------------------------ what the app knows
def recall(c: Company, bills: list[BookedBill]) -> Learned:
    """How the company books, from every bill read so far."""
    tm = c.tally_masters or {}
    names = [*((tm.get("names") or {}).get("Ledger") or [])]
    names += [e["name"] for e in c.added_masters or [] if e.get("kind") == "Ledger"]
    places = known_names(c.tally_masters, c.added_masters).get("Godown") or []
    book = LedgerBook.model_validate({**(tm.get("book") or {}), "ledgers": names, "godowns": places})
    return with_earlier(Learned(), bills, book=book)


def tds_way(seen: Learned) -> bool | None:
    """Whether TDS is deducted on the bill. One bill with it shows that it is: those without may be under the limit."""
    return True if seen.tds_on_bill else False if seen.tds_not_on_bill >= 3 else None


def memory_view(db: DbSession, c: Company, bills: list[BookedBill]) -> dict[str, Any]:
    """Everything the app knows about how this company books: each setting, what the bills in Tally show and how many
    of them, and what a person chose. ``bills``: ``tally_files.stored_bills``."""
    mapping = LedgerMapping.model_validate(c.ledger_mapping or {}).model_dump(mode="json")
    seen = recall(c, bills)
    changes = {(ch.key, ch.name): ch for ch in seen.changes}
    habits: list[dict[str, Any]] = []

    def add(
        key: str,
        name: str | None,
        counts: Mapping[Any, int],
        setting: Any = ...,
        *,
        can_follow: bool = True,
        value: Any = ...,
    ) -> None:
        total = sum(counts.values())
        if value is ...:
            top = dominant({str(k): n for k, n in counts.items()})
            value = next((k for k in counts if str(k) == top), None) if top is not None else None
        if setting is ...:
            setting = mapping.get(key) if name is None else _get(mapping.get(key) or {}, name)
        chosen = chosen_on(c.decided, key, name)
        if not total and chosen is None:
            return
        ch = changes.get((key, name))
        same = None if value is None else (name_key(str(value)) == name_key(str(setting)))
        habits.append(
            {
                "key": key,
                "name": name,
                "setting": said(key, name, setting),
                "tally": said(key, name, value) if value is not None else None,
                "bills": counts[value] if value is not None else 0,
                "of": total,
                "agrees": same,
                "chosen_on": chosen,
                "changed": change_text(ch) if ch else None,
                "can_follow": can_follow and value not in (None, "") and same is False,
            }
        )

    add("use_inventory", None, {True: seen.with_items, False: seen.without_items})
    if mapping.get("use_inventory"):
        add("godown", None, seen.godowns)
    add("bill_by_bill", None, {True: seen.bill_wise, False: seen.not_bill_wise})
    add("deduct_tds", None, {True: seen.tds_on_bill, False: seen.tds_not_on_bill}, value=tds_way(seen))
    for kind in _KINDS:
        if seen.voucher_types.get(kind) or chosen_on(c.decided, "voucher_type_names", kind):
            add("voucher_type_names", kind, seen.voucher_types.get(kind, {}))
    for use, counts in seen.ledgers.items():
        side, nature = use.split(":", 1)
        field = f"{side}_ledger" + ("" if nature == "local" else f"_{nature}")
        if field not in mapping or (len(counts) > 1 and dominant(counts) is None):
            continue  # one ledger for each rate: shown in the ledger settings
        if mapping[field] is None or "{" in str(mapping[field]):
            continue
        add(use, None, counts, mapping[field], can_follow=False)
        habits[-1]["chosen_on"] = chosen_on(c.decided, field)

    # suppliers: what their bills in Tally went to, beside the rule in the settings
    rules = mapping.get("purchase_ledger_by_party") or {}
    chosen = (c.decided or {}).get("purchase_ledger_by_party") or {}
    last: dict[str, str] = {}
    for b in bills:
        if b.category == "purchase":
            last[name_key(b.party)] = max(last.get(name_key(b.party), ""), b.booked_on)
    suppliers = []
    parties = {name_key(p): p for p in [*seen.by_supplier, *rules, *chosen]}
    for key, party in parties.items():
        counts = _get(seen.by_supplier, party) or {}
        rule = _get(rules, party)
        top = dominant(counts) if counts else None
        ch = changes.get(("purchase_ledger_by_party", party))
        differs = top not in (None, "") and name_key(str(top)) != name_key(str(rule or "*"))
        suppliers.append(
            {
                "party": party,
                "ledger": rule,
                "bills": sum(counts.values()),
                "seen": [{"ledger": n, "bills": k} for n, k in sorted(counts.items(), key=lambda t: (-t[1], t[0]))],
                "last": last.get(key),
                "chosen_on": chosen_on(c.decided, "purchase_ledger_by_party", party),
                "changed": change_text(ch) if ch else None,
                "can_follow": differs,
            }
        )
    suppliers.sort(key=lambda s: (-int(s["bills"]), name_key(s["party"])))

    stored = db.execute(select(func.count(), func.count(TallyBill.habit)).where(TallyBill.company_id == c.id)).one()
    return {
        "coverage": coverage(c.tally_masters, today()),
        "bills": {"kept": stored[0], "counted": seen.learned_from, "without_ways": stored[0] - stored[1]},
        "habits": habits,
        "gone": gone_in_use(mapping, gone_names(c)),
        "suppliers": suppliers[:_MAX_SUPPLIERS],
        "suppliers_total": len(suppliers),
    }


def coverage(tally_masters: Mapping[str, Any] | None, now: date) -> dict[str, Any]:
    """Which months of the client's books were read, which are missing between them, and whether it is time to read
    newer files. A month counts as read when a file holds vouchers from around it."""
    tm = tally_masters or {}
    tx = tm.get("transactions") or {}
    periods = [p for p in tm.get("periods") or [] if p.get("date_from") and p.get("date_to")]
    if not periods and tx.get("date_from") and tx.get("date_to"):
        periods = [{"date_from": tx["date_from"], "date_to": tx["date_to"]}]
    months: set[str] = set()
    for p in periods:
        y, m = int(p["date_from"][:4]), int(p["date_from"][5:7])
        while f"{y:04d}-{m:02d}" <= p["date_to"][:7]:
            months.add(f"{y:04d}-{m:02d}")
            y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    gaps: list[str] = []
    if months:
        first, newest = max(min(months), f"{now.year - 1:04d}-{now.month:02d}"), max(months)
        y, m = int(first[:4]), int(first[5:7])
        while f"{y:04d}-{m:02d}" < newest:
            if f"{y:04d}-{m:02d}" not in months:
                gaps.append(f"{y:04d}-{m:02d}")
            y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    upto = max((p["date_to"] for p in periods), default=None)
    return {
        "masters_at": tm.get("imported_at"),
        "transactions_at": tx.get("read_at"),
        "date_from": min((p["date_from"] for p in periods), default=None),
        "date_to": upto,
        "missing_months": gaps,
        "due": bool(tm) and (upto is None or (now - date.fromisoformat(upto)).days > _OLD_DAYS),
    }


def follow_tally(c: Company, bills: list[BookedBill], key: str, name: str | None) -> bool:
    """Set one setting to the way the bills in Tally show, and forget it was chosen here. False: they do not say."""
    seen = recall(c, bills)
    mapping = LedgerMapping.model_validate(c.ledger_mapping or {}).model_dump(mode="json")
    value: Any
    if name is None:
        counts = {
            "use_inventory": {"yes": seen.with_items, "no": seen.without_items},
            "bill_by_bill": {"yes": seen.bill_wise, "no": seen.not_bill_wise},
            "godown": seen.godowns,
        }.get(key)
        value = dominant(counts) if counts else None
        if key == "deduct_tds":
            value = {True: "yes", False: "no", None: None}[tds_way(seen)]
        if value is None:
            return False
        mapping[key] = value if key == "godown" else value == "yes"
    else:
        by_name = {"voucher_type_names": seen.voucher_types, "purchase_ledger_by_party": seen.by_supplier}
        value = dominant(_get(by_name.get(key, {}), name) or {})
        if not value:
            return False
        rules = {k: v for k, v in (mapping.get(key) or {}).items() if name_key(k) != name_key(name)}
        rules[name] = value  # "*", the purchase ledger, too: without a rule the bill's SAC would decide
        mapping[key] = rules
    c.ledger_mapping = LedgerMapping.model_validate(mapping).model_dump(mode="json")
    undecide(c, key, name)
    return True


# ------------------------------------------------------------------------------------------ in review
def party_bills(
    db: DbSession, c: Company, category: str, ledger: str | None, gstin: str | None, day: date | None = None
) -> list[TallyBill]:
    """The party's bills of one kind in Tally, newest first: those within a year of ``day``, the date of the bill
    looked at, or over the year up to its newest when that date is not known."""
    # SQLite lowers A to Z only: a name in another script is found as it is written
    same = [TallyBill.party == ledger, func.lower(TallyBill.party) == ledger.lower()] if ledger else []
    if gstin:
        same.append(TallyBill.gstin == gstin)
    if not same:
        return []
    q = select(TallyBill).where(TallyBill.company_id == c.id, TallyBill.category == category, or_(*same))
    rows = list(db.execute(q.order_by(TallyBill.booked_on.desc(), TallyBill.id.desc())).scalars())
    if not rows:
        return []
    middle = day or date.fromisoformat(rows[0].booked_on)
    year = timedelta(days=REMEMBER_DAYS)
    try:
        since, until = (middle - year).isoformat(), (middle + year).isoformat()
    except OverflowError:  # a date misread as the year 1 or 9999
        return []
    return [r for r in rows if since <= r.booked_on <= until]


def _day(iso: str) -> str:
    return f"{iso[8:10]}-{iso[5:7]}-{iso[:4]}"


def _span(rows: list[TallyBill]) -> tuple[str, str]:
    return _day(min(r.date for r in rows)), _day(max(r.date for r in rows))


def _amounts(rows: Iterable[TallyBill]) -> list[Decimal]:
    out = []
    for r in rows:
        try:
            out.append(Decimal(r.amount))
        except InvalidOperation:
            continue
    return out


def party_history(rows: list[TallyBill], now: Mapping[str, Iterable[str]]) -> dict[str, Any] | None:
    """What a reviewer sees of the party's past: its latest bills, where they went, and their usual size.
    ``now``: the names Tally has now; a ledger or item that is gone is not offered."""
    if not rows:
        return None
    has = {kind: {name_key(n) for n in ns} for kind, ns in now.items()}
    ledgers: Counter[str] = Counter()
    items: Counter[str] = Counter()
    for r in rows:
        h = r.habit or {}
        led = "*" if h.get("trade") else h.get("expense") or h.get("journal")
        if led and (led == "*" or name_key(led) in has.get("Ledger", {name_key(led)})):
            ledgers[led] += 1
        items.update(i for i in h.get("stock") or [] if name_key(i) in has.get("Stock item", {name_key(i)}))
    amounts = _amounts(rows)
    return {
        "bills": len(rows),
        "last": [{"number": r.number, "date": _day(r.date), "amount": r.amount} for r in rows[:_LAST]],
        "date_from": _span(rows)[0],
        "date_to": _span(rows)[1],
        "ledgers": [{"ledger": n, "bills": k} for n, k in ledgers.most_common(5)],
        "items": [n for n, _ in items.most_common(10)],
        "low": f"{min(amounts):.2f}" if amounts else None,
        "high": f"{max(amounts):.2f}" if amounts else None,
    }


def unusual_total(rows: list[TallyBill], total: Decimal | None) -> Issue | None:
    """A total far above every bill of the party so far: often a decimal point or digit misread. The value is left
    as it was read; a person looks at it."""
    amounts = [a for a in _amounts(rows) if a > 0]
    if total is None or not total.is_finite() or len(amounts) < _ENOUGH_BILLS or total <= max(amounts) * _FAR_OUT:
        return None
    return Issue(
        code=UNUSUAL_TOTAL,
        severity="warning",
        message=(
            f"The total {rupees(total)} is far above this party's {len(amounts)} bills in Tally from {_span(rows)[0]} "
            f"to {_span(rows)[1]} (largest {rupees(max(amounts))}). Check the total against the bill."
        ),
        fields=["totals.grand_total"],
    )
