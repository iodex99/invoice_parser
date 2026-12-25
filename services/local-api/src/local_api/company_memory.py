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
from tally_templates.vouchers import LedgerMapping, name_key, rupees

from .db import Company, Document, TallyBill

IST = ZoneInfo("Asia/Kolkata")
UNUSUAL_TOTAL = "unusual_total"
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
    c: Company, before: Mapping[str, Any], after: Mapping[str, Any], suggested: Mapping[str, Any] | None
) -> None:
    """Settings a person changed themselves in the company form are choices made on purpose. ``suggested``: what the
    Tally files read in the same form say; a setting that follows them is Tally's way again, not a choice."""
    usual = LedgerMapping().model_dump(mode="json")
    old, read = {**usual, **before}, suggested or {}
    for key in ONE_VALUE:
        new = after.get(key)
        if new == old.get(key):
            continue
        if key in read and read[key] == new:
            undecide(c, key)
        else:
            decide(c, key)
    for key in BY_NAME:
        was, now, said_by_tally = old.get(key) or {}, after.get(key) or {}, read.get(key) or {}
        for name in dict.fromkeys([*was, *now]):
            new = _get(now, name)
            if new == _get(was, name) or (new is None and key not in before):
                continue  # as it was, or a standard name that was never set here
            if new is not None and _get(said_by_tally, name) == new:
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


def keep_decisions(
    sug: Suggestion,
    current: Mapping[str, Any],
    decided: Mapping[str, Any],
    names: Mapping[str, Iterable[str]] | None = None,
) -> None:
    """Leave out of ``sug`` what would change a setting a person chose on purpose, and say where the files differ.

    The files show how bills were booked until now; a person's choice is about the bills to come, and stands. Only a
    choice that names something Tally no longer has (``names``: what it has now) gives way."""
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
        sug.notes.append(
            f"Kept as chosen: {said(key, name, mine)}. The Tally files show {said(key, name, theirs)}; if that is the "
            "way now, click “Follow Tally” under What the app knows, or change it in the ledger settings."
        )
        return True

    for key in ONE_VALUE:
        if key in decided and key in m and m[key] != current.get(key):
            kind = "Godown" if key == "godown" else "Ledger" if key in LEDGER_FIELDS else None
            if hold(key, None, current.get(key), m[key], kind):
                del m[key]
                _drop_rates(m, key, current)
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


def _drop_rates(m: dict[str, Any], key: str, current: Mapping[str, Any]) -> None:
    """New per-rate ledgers of the same use would win over the ledger a person chose for every rate."""
    use = key.replace("_ledger", "", 1)
    old = current.get("overrides") or {}
    if isinstance(m.get("overrides"), dict):
        m["overrides"] = {k: v for k, v in m["overrides"].items() if k in old or k.split(":", 1)[0] != use}
        if not m["overrides"]:
            del m["overrides"]


def tell_changes(sug: Suggestion, learned: Learned | None) -> None:
    """Say which ways of booking the latest bills changed, where the suggestion follows the change."""
    for ch in learned.changes if learned else []:
        now = sug.ledger_mapping.get(ch.key)
        if ch.name is not None and isinstance(now, dict):
            now = _get(now, ch.name)
        if ch.now == "" or (":" not in ch.key and now is None and ch.now != "*"):
            continue  # nothing was set from it, or a person's choice stands
        sug.notes.append(f"{change_text(ch)} The new way is used.")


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
    book = LedgerBook.model_validate({**(tm.get("book") or {}), "ledgers": names})
    return with_earlier(Learned(), bills, book=book)


def memory_view(db: DbSession, c: Company, bills: list[BookedBill]) -> dict[str, Any]:
    """Everything the app knows about how this company books: each setting, what the bills in Tally show and how many
    of them, and what a person chose. ``bills``: ``tally_files.stored_bills``."""
    mapping = LedgerMapping.model_validate(c.ledger_mapping or {}).model_dump(mode="json")
    seen = recall(c, bills)
    changes = {(ch.key, ch.name): ch for ch in seen.changes}
    habits: list[dict[str, Any]] = []

    def add(
        key: str, name: str | None, counts: Mapping[Any, int], setting: Any = ..., *, can_follow: bool = True
    ) -> None:
        total = sum(counts.values())
        by_text = {str(k): n for k, n in counts.items()}
        top = dominant(by_text)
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
    add("deduct_tds", None, {True: seen.tds_on_bill, False: seen.tds_not_on_bill})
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
            "deduct_tds": {"yes": seen.tds_on_bill, "no": seen.tds_not_on_bill},
            "godown": seen.godowns,
        }.get(key)
        value = dominant(counts) if counts else None
        if value is None:
            return False
        mapping[key] = value if key == "godown" else value == "yes"
    else:
        by_name = {"voucher_type_names": seen.voucher_types, "purchase_ledger_by_party": seen.by_supplier}
        value = dominant(_get(by_name.get(key, {}), name) or {})
        if not value:
            return False
        rules = {k: v for k, v in (mapping.get(key) or {}).items() if name_key(k) != name_key(name)}
        if value != "*":  # "*" is the purchase ledger: no rule of its own is needed
            rules[name] = value
        mapping[key] = rules
    c.ledger_mapping = LedgerMapping.model_validate(mapping).model_dump(mode="json")
    undecide(c, key, name)
    return True


# ------------------------------------------------------------------------------------------ in review
def party_bills(db: DbSession, c: Company, category: str, ledger: str | None, gstin: str | None) -> list[TallyBill]:
    """The party's bills of one kind in Tally over the year up to its newest, newest first."""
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
    since = (date.fromisoformat(rows[0].booked_on) - timedelta(days=REMEMBER_DAYS)).isoformat()
    return [r for r in rows if r.booked_on >= since]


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
        "last": [
            {"number": r.number, "date": f"{r.date[8:10]}-{r.date[5:7]}-{r.date[:4]}", "amount": r.amount}
            for r in rows[:_LAST]
        ],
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
            f"The total {rupees(total)} is far above this party's {len(amounts)} bills in Tally over the last year "
            f"(largest {rupees(max(amounts))}). Check the total against the bill."
        ),
        fields=["totals.grand_total"],
    )
