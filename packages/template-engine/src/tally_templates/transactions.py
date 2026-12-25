"""Learn how a company books its bills from the vouchers in a TallyPrime transactions export (JSON).

The masters say which ledgers exist. Only the vouchers say how the firm uses them: which of two sales ledgers takes
interstate sales, which expense a supplier's bills go to, whether bills are entered with stock items, whether TDS is
deducted on the bill, and which bills are in Tally already.

Two steps. ``condense`` keeps the few facts needed from each voucher while the file is being read (a voucher is about
30 KB in the file, so a year of them is never held in memory). ``learn`` then counts what was done and states a habit
only where the vouchers agree (``AGREE`` of them); anything else is left for the person to decide.

What is counted is kept with each bill (its ``Habit``), so a company's ways come from every bill read so far: a file of
one month adds to the year read before instead of replacing it (``with_earlier``, ``summarize``). A firm also changes
its ways: when a supplier's bills of the latest ``CHANGED`` days or more, over a month or longer, all go to a ledger that
was rare before, that is its ledger now (``_change``); from ``EARLY`` bills on it is told. A company-wide way is never switched on such evidence; the change
is only reported (``Change``) for the person to see.

Not learned from: cancelled, optional, memorandum and reversing vouchers, orders, notes of goods moved, stock and
payroll vouchers. Narrations, bank details and addresses are not read at all.
"""

from __future__ import annotations

import itertools
import re
from collections import Counter, defaultdict
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation
from typing import Any

from invoice_engine import gstin as gstin_mod
from pydantic import BaseModel, Field

MAX_VOUCHERS = 300_000
MAX_NAME = 256
MAX_STOCK = 50  # stock items remembered of one bill
AGREE = Decimal("0.8")  # the share of vouchers that must agree before something counts as the firm's way
CHANGED = 5  # bills of this many different days, the latest ones, all done another way than before …
CHANGED_DAYS = 30  # … over at least this many days: the way changed (a batch entered together does not count)
EARLY = 3  # a supplier's latest bills, this many, all another way than before: told, not followed yet
REMEMBER_DAYS = 366  # bills read before count while booked within this many days of the newest bill read

# what a ledger is for, as far as booking a bill goes; a ledger in none of these is an expense, asset, bank …
USES = ("sales", "purchase", "debtor", "creditor", "cgst", "sgst", "utgst", "igst", "cess", "tds", "round_off", "asset")
_TAXES = {"cgst", "sgst", "utgst", "igst", "cess"}
_PARTIES = {"debtor", "creditor"}
CATEGORIES = {
    "sales": "sales",
    "purchase": "purchase",
    "credit note": "credit_note",
    "debit note": "debit_note",
    "journal": "journal",
}
_RATES = [Decimal(x) for x in ("0.1", "0.25", "1.5", "3", "5", "6", "12", "18", "28", "40")]
_INDIA = {"", "india"}


class LedgerBook(BaseModel):
    """What the masters say about ledgers and voucher types; kept with the company, so that transactions can also be
    read later, without its masters file."""

    uses: dict[str, list[str]] = Field(default_factory=dict)  # use -> ledger names (``USES``)
    ledgers: list[str] = Field(default_factory=list)  # every ledger name
    voucher_types: dict[str, str] = Field(default_factory=dict)  # voucher type -> the type it is under
    godowns: list[str] = Field(default_factory=list)  # every godown name, when known (to leave out those gone)


class Habit(BaseModel):
    """How one bill was booked in Tally. Kept with the bill, so that the firm's ways are counted from every bill read
    so far and not only from the latest file. Names as Tally has them only; no amounts, quantities or narrations."""

    type: str  # the voucher type
    party_ledger: bool = False  # the party is a debtor or creditor ledger
    nature: str | None = (
        None  # local | interstate | exempt | export: what the bill's sales or purchase ledger is used for
    )
    trade: list[str] = Field(default_factory=list)  # its sales or purchase ledgers
    rate: str | None = None  # the bill's GST rate, when it has one trade ledger
    items: bool = False  # entered with stock items
    stock: list[str] = Field(default_factory=list)  # which ones (at most MAX_STOCK)
    godowns: list[str] = Field(default_factory=list)
    expense: str | None = None  # a purchase not to a purchase ledger: the one ledger it went to ("" when several)
    journal: str | None = None  # a supplier's bill entered by journal: the ledger debited
    tds: list[list[str]] = Field(default_factory=list)  # [expense ledger, nature of payment]
    tds_on_bill: bool | None = None  # for parties with TDS on in Tally: whether it was deducted on the bill
    bill_wise: bool | None = None  # the party's amount was set against a bill (bill by bill), or not


class Change(BaseModel):
    """A way of booking that changed: the latest bills all go ``now``, those before them mostly went ``was``.

    For one supplier the new way is counted (``followed``). For the whole company it is only told: the latest bills
    may be of another kind, and a setting that touches every bill is a person's to change."""

    key: str  # the ledger setting it is about, or "sales:local" … for a sales or purchase ledger
    name: str | None = None  # the supplier or kind of voucher, in a setting kept by name
    was: Any = None
    now: Any = None
    since: str  # YYYY-MM-DD: the first bill of the new way
    bills: int  # how many bills in a row
    followed: bool = False
    early: bool = False  # a supplier's: too few bills, or too close together, to follow yet


class BookedBill(BaseModel):
    """One bill already entered in Tally, to recognise it when it comes in again."""

    category: str  # purchase | sales | credit_note | debit_note
    party: str  # the party's ledger in Tally
    gstin: str | None = None
    number: str | None = None  # the supplier's number on purchases, the voucher number on sales
    date: str  # YYYY-MM-DD: the supplier's invoice date when Tally has it, else the voucher date
    booked_on: str  # YYYY-MM-DD: the voucher date
    amount: str  # the bill's total, before any TDS
    habit: Habit | None = None  # how it was booked (bills kept by versions before 0.6 have none)


@dataclass(slots=True)
class VoucherFact:
    type_name: str
    date: str
    number: str | None
    reference: str | None
    reference_date: str | None
    party: str | None
    party_gstin: str | None
    foreign: bool
    entries: list[tuple[str, Decimal]]  # ledger, signed amount: credit positive, debit negative (as Tally has it)
    has_items: bool
    godowns: tuple[str, ...]
    new_refs: tuple[str, ...]  # bill names newly raised on the party
    stock: tuple[str, ...]  # stock items on its lines
    billed: frozenset[str]  # ledgers (casefolded) whose amount was set against bills
    tds: tuple[tuple[str, str], ...]  # (expense ledger, nature of payment)


class Learned(BaseModel):
    """How the company books, from its vouchers. Empty fields mean the vouchers do not settle it."""

    vouchers: int = 0  # all vouchers in the file
    learned_from: int = 0  # posted sales, purchases, notes and suppliers' bills entered by journal
    earlier: int = 0  # of those, bills read from other files before
    skipped: int = 0  # cancelled, optional or memorandum
    date_from: str | None = None
    date_to: str | None = None
    by_type: dict[str, int] = Field(default_factory=dict)
    # "sales:local" / "purchase:interstate" / "…:exempt" / "sales:export" -> ledger -> bills
    ledgers: dict[str, dict[str, int]] = Field(default_factory=dict)
    # the same per GST rate: "sales:local:18" -> ledger -> bills
    ledgers_by_rate: dict[str, dict[str, int]] = Field(default_factory=dict)
    supplier_ledgers: dict[str, str] = Field(default_factory=dict)  # party ledger -> the expense ledger of its bills
    suppliers_mixed: list[str] = Field(default_factory=list)  # bills go to more than one ledger
    with_items: int = 0  # sales and purchase bills entered with stock items …
    without_items: int = 0  # … and to the same ledgers without any
    godowns: dict[str, int] = Field(default_factory=dict)
    supplier_godowns: dict[str, str] = Field(default_factory=dict)  # suppliers whose goods all go to one godown
    voucher_types: dict[str, dict[str, int]] = Field(default_factory=dict)  # category -> type name -> vouchers
    tds_on_bill: int = 0
    tds_not_on_bill: int = 0  # bills of parties with TDS on in Tally, entered without it
    tds_natures: dict[str, str] = Field(default_factory=dict)  # expense ledger -> nature of payment
    party_gstins: dict[str, str] = Field(default_factory=dict)  # GSTIN -> party ledger
    bill_wise: int = 0  # sales and purchase bills set against a bill of the party …
    not_bill_wise: int = 0  # … and those entered on account
    # every ledger each supplier's bills went to ("*": the purchase ledger, "": several on one bill)
    by_supplier: dict[str, dict[str, int]] = Field(default_factory=dict)
    changes: list[Change] = Field(default_factory=list)
    bills: list[BookedBill] = Field(default_factory=list)


# ------------------------------------------------------------------------------------------ reading one voucher
def _text(v: Any) -> str | None:
    if not isinstance(v, str):
        return None
    v = " ".join(v.replace("\x04", "").split())
    return v[:MAX_NAME] or None


def _true(v: Any) -> bool:
    return v is True or (isinstance(v, str) and v.strip().casefold() == "yes")


def _list(v: Any) -> list[dict[str, Any]]:
    return [x for x in v if isinstance(x, dict)] if isinstance(v, list) else []


_NUMBER = re.compile(r"-?[\d,]*\.?\d+")


def amount_of(v: Any) -> Decimal | None:
    """A Tally amount. A foreign-currency one ("-$4640.00 @ ₹ 83.50/$ = -₹ 387440.00") gives its rupee value."""
    t = _text(v)
    if t is None:
        return None
    if "=" in t:
        t = t.rsplit("=", 1)[1]
    t = re.sub(r"[^\d.,\-]", "", t)
    m = _NUMBER.search(t)
    if not m:
        return None
    try:
        return Decimal(m.group(0).replace(",", ""))
    except InvalidOperation:
        return None


def _iso(v: Any) -> str | None:
    t = _text(v)
    if not t:
        return None
    try:
        return datetime.strptime(t[:8], "%Y%m%d").date().isoformat()
    except ValueError:
        return None


def posted(m: Mapping[str, Any]) -> bool:
    """In the books: not cancelled, deleted, optional or (by its own flag) void."""
    return not any(_true(m.get(k)) for k in ("iscancelled", "isdeleted", "isoptional", "isvoid"))


def condense(m: Mapping[str, Any]) -> VoucherFact | None:
    """The facts kept from one voucher, or None when it is not posted or has nothing to learn from."""
    if not posted(m):
        return None
    meta = m.get("metadata")
    kind = _text(m.get("vouchertypename")) or (_text(meta.get("vchtype")) if isinstance(meta, dict) else None)
    date = _iso(m.get("date"))
    if not kind or not date:
        return None
    entries: list[tuple[str, Decimal]] = []
    godowns: dict[str, None] = {}
    refs: dict[str, None] = {}
    billed: set[str] = set()
    items: dict[str, None] = {}
    tds: dict[tuple[str, str], None] = {}
    has_items = False
    party = _text(m.get("partyledgername"))

    def take(e: dict[str, Any]) -> None:
        name, amount = _text(e.get("ledgername")), amount_of(e.get("amount"))
        if name and amount is not None:
            entries.append((name, amount))

    def stock(lines: list[dict[str, Any]]) -> None:
        nonlocal has_items
        for line in lines:
            if not _text(line.get("stockitemname")):
                continue
            has_items = True
            items[str(_text(line.get("stockitemname")))] = None
            for b in _list(line.get("batchallocations")):
                g = _text(b.get("godownname"))
                if g:
                    godowns[g] = None

    for e in _list(m.get("ledgerentries")) or _list(m.get("allledgerentries")):
        take(e)
        for b in _list(e.get("billallocations")):
            name, how = _text(b.get("name")), _text(b.get("billtype"))
            if name and how == "New Ref":
                refs[name] = None
            if how and (ledger := _text(e.get("ledgername"))):
                billed.add(ledger.casefold())
        for t in _list(e.get("taxobjectallocations")):
            expense, nature = _text(t.get("expenses")), _text(t.get("category"))
            if _text(t.get("taxtype")) == "TDS" and expense and nature:
                tds[(expense, nature)] = None
        stock(_list(e.get("inventoryallocations")))  # "as voucher" entry: the ledger's amount already holds them
    lines = _list(m.get("allinventoryentries")) or _list(m.get("inventoryentries"))
    for line in lines:
        for a in _list(line.get("accountingallocations")):
            take(a)
    stock(lines)
    if not entries:
        return None
    g = (_text(m.get("partygstin")) or "").upper().replace(" ", "")
    return VoucherFact(
        type_name=kind,
        date=date,
        number=_text(m.get("vouchernumber")),
        reference=_text(m.get("reference")),
        reference_date=_iso(m.get("referencedate")),
        party=party,
        party_gstin=g if g and gstin_mod.validate(g).valid else None,
        foreign=(_text(m.get("countryofresidence")) or "").casefold() not in _INDIA,
        entries=entries,
        has_items=has_items,
        godowns=tuple(godowns),
        new_refs=tuple(refs),
        stock=tuple(items),
        billed=frozenset(billed),
        tds=tuple(tds),
    )


# ------------------------------------------------------------------------------------------ learning
def dominant(counts: Mapping[str, int]) -> str | None:
    """The one that ``AGREE`` of the vouchers use, or None."""
    total = sum(counts.values())
    if not total:
        return None
    name, n = max(counts.items(), key=lambda kv: (kv[1], kv[0]))
    return name if Decimal(n) / total >= AGREE else None


def _snap(rate: Decimal) -> Decimal | None:
    best = min(_RATES, key=lambda r: abs(r - rate))
    return best if abs(best - rate) <= Decimal("0.15") else None


def _fmt(r: Decimal) -> str:
    s = f"{r.normalize():f}"
    return s.rstrip("0").rstrip(".") if "." in s else s


def category_of(type_name: str, book: LedgerBook) -> str | None:
    """Sales, purchase, note or journal: the voucher type itself, or the type it was created under."""
    types = {k.casefold(): v for k, v in book.voucher_types.items()}
    seen: set[str] = set()
    name: str = type_name.casefold()
    while name and name not in seen:
        if name in CATEGORIES:
            return CATEGORIES[name]
        seen.add(name)
        name = types.get(name, "").casefold()
    return None


Vote = tuple[str, tuple[str, ...]]  # when the bill was booked, and the name(s) it went to


@dataclass
class _Tally:
    """The votes, in the order the bills were booked."""

    nature: dict[str, list[Vote]] = field(default_factory=lambda: defaultdict(list))
    by_rate: dict[str, list[Vote]] = field(default_factory=lambda: defaultdict(list))
    types: dict[str, list[Vote]] = field(default_factory=lambda: defaultdict(list))
    supplier: dict[str, list[Vote]] = field(default_factory=lambda: defaultdict(list))
    by_journal: dict[str, list[Vote]] = field(default_factory=lambda: defaultdict(list))
    gstins: dict[str, list[Vote]] = field(default_factory=lambda: defaultdict(list))
    natures: dict[str, list[Vote]] = field(default_factory=lambda: defaultdict(list))
    godown_of: dict[str, list[Vote]] = field(default_factory=lambda: defaultdict(list))
    godowns: list[Vote] = field(default_factory=list)
    items: list[Vote] = field(default_factory=list)
    bill_wise: list[Vote] = field(default_factory=list)
    tds: list[Vote] = field(default_factory=list)


_STOCK = "*"  # a supplier's vote for the purchase ledger itself (as in ``LedgerMapping.purchase_ledger_by_party``)
_YES, _NO = "yes", "no"


def _counts(votes: list[Vote]) -> Counter[str]:
    return Counter(n for _, names in votes for n in names if n)


def _change(votes: list[Vote], *, early: bool = False) -> Change | None:
    """A way the latest bills went that was rare before them, while the count of all does not say so yet.

    A batch entered together, or a busy week, is not a change: it takes ``CHANGED`` different days spread over
    ``CHANGED_DAYS`` or more, with no bill the old way among them. Bills of one day have no order.
    ``early``: say also when ``EARLY`` bills or more went the new way, though that is not enough yet."""
    by_day: dict[str, list[tuple[str, ...]]] = {}
    for day, names in votes:
        if names:
            by_day.setdefault(day, []).append(names)
    days = sorted(by_day, reverse=True)
    if len(days) < 2 or len(by_day[days[0]][0]) != 1:
        return None
    now = by_day[days[0]][0][0]
    if not now or dominant(_counts(votes)) == now:
        return None
    run = list(itertools.takewhile(lambda d: all(v == (now,) for v in by_day[d]), days))
    before = [v for d in days[len(run) :] for v in by_day[d]]
    bills = sum(len(by_day[d]) for d in run)
    settled = len(run) >= CHANGED and ((date.fromisoformat(run[0]) - date.fromisoformat(run[-1])).days >= CHANGED_DAYS)
    if not settled and not (early and bills >= EARLY):
        return None
    if not before or Decimal(sum(now in v for v in before)) / len(before) > 1 - AGREE:
        return None
    was = Counter(n for v in before for n in v).most_common(1)[0][0]
    return Change(key="", was=was, now=now, since=run[-1], bills=bills, early=not settled)


def learn(facts: Iterable[VoucherFact], book: LedgerBook, *, tds_parties: Iterable[str] = ()) -> Learned:
    """Count how bills were booked. ``tds_parties``: party ledgers with TDS applicable in Tally."""
    use = {n.casefold(): u for u, names in book.uses.items() for n in names}
    known = {n.casefold(): n for n in book.ledgers}
    with_tds = {n.casefold() for n in tds_parties}
    bills: list[BookedBill] = []
    for v in facts:
        cat = category_of(v.type_name, book)
        if cat is None:
            continue
        b = _journal(v, use, known) if cat == "journal" else _bill(v, cat, use, known, with_tds)
        if b is not None:
            bills.append(b)
    out = summarize(bills)
    out.bills = bills
    return out


def still_counted(
    earlier: Iterable[BookedBill], kinds: set[str], period: tuple[str | None, str | None] | None
) -> list[BookedBill]:
    """The earlier bills that newer ones of ``kinds`` over ``period`` do not replace. For the period it covers a file is
    the record (as when its bills are stored), so a bill changed or deleted in Tally since counts as it is now."""
    lo, hi = period or (None, None)
    if not (kinds and lo and hi):
        return list(earlier)
    return [b for b in earlier if not (b.category in kinds and lo <= b.booked_on <= hi)]


def recent(bills: Iterable[BookedBill], newest: str) -> list[BookedBill]:
    """The bills with a ``Habit`` booked within ``REMEMBER_DAYS`` before ``newest`` (YYYY-MM-DD): a firm that changes
    its ways is followed within a year, and older bills stop counting (they are still kept, to notice duplicates)."""
    try:
        since = (date.fromisoformat(newest) - timedelta(days=REMEMBER_DAYS)).isoformat()
    except ValueError:
        since = ""
    return [b for b in bills if b.habit is not None and b.booked_on >= since]


def with_earlier(
    learned: Learned,
    earlier: Iterable[BookedBill],
    period: tuple[str, str] | None = None,
    book: LedgerBook | None = None,
) -> Learned:
    """What ``learned`` (one file's bills, or none) teaches together with the company's bills read from other files
    before. Earlier bills the file replaces (``still_counted``) and those over a year older than the newest bill read
    (``recent``) are left out, and with ``book`` also names Tally no longer has (``in_tally_now``)."""
    kept = still_counted(earlier, {b.category for b in learned.bills}, period)
    newest = max((b.booked_on for b in (*kept, *learned.bills)), default="")
    before = recent(kept, newest)
    if book is not None:
        before = in_tally_now(before, book)
    if not before:
        return learned
    out = summarize([*before, *learned.bills])
    out.earlier = len(before)
    for k in ("vouchers", "skipped", "date_from", "date_to", "by_type", "bills"):
        setattr(out, k, getattr(learned, k))
    return out


def _bill(
    v: VoucherFact, cat: str, use: Mapping[str, str], known: Mapping[str, str], with_tds: set[str]
) -> BookedBill | None:
    """A sales, purchase or note voucher: the bill, and how it was booked."""
    party_key = (v.party or "").casefold()
    mine = [(n, a) for n, a in v.entries if n.casefold() == party_key]
    rest = [(n, a) for n, a in v.entries if n.casefold() != party_key]
    if not v.party or not mine or not rest:
        return None
    party = known.get(party_key, v.party)
    is_party = use.get(party_key) in _PARTIES
    h = Habit(type=v.type_name, party_ledger=is_party)
    h.tds = [[known.get(expense.casefold(), expense), nature] for expense, nature in v.tds]
    if is_party and cat in ("sales", "purchase"):
        h.bill_wise = party_key in v.billed

    taxes = {use[n.casefold()] for n, a in rest if a and use.get(n.casefold()) in _TAXES}
    tax = abs(sum((a for n, a in rest if use.get(n.casefold()) in _TAXES - {"cess"}), Decimal(0)))
    tds_total = abs(sum((a for n, a in rest if use.get(n.casefold()) == "tds"), Decimal(0)))
    base = [(n, a) for n, a in rest if use.get(n.casefold()) not in (*_TAXES, "tds", "round_off")]
    total = abs(sum((a for _, a in mine), Decimal(0))) + tds_total
    outward = cat in ("sales", "credit_note")
    number = v.number if outward else (v.reference or next(iter(v.new_refs), None))
    bill = BookedBill(
        category=cat,
        party=party,
        gstin=v.party_gstin,
        number=number,
        date=(None if outward else v.reference_date) or v.date,
        booked_on=v.date,
        amount=f"{total:.2f}",
        habit=h,
    )
    if cat not in ("sales", "purchase") or not base:
        return bill
    trade = [n for n, _ in base if use.get(n.casefold()) == cat]
    if trade:
        if v.foreign and outward:
            h.nature = "export"
        elif "igst" in taxes:
            h.nature = "interstate"
        elif taxes:
            h.nature = "local"
        else:
            h.nature = "exempt"
        base_total = abs(sum((a for _, a in base), Decimal(0)))
        rate = _snap(tax * 100 / base_total) if tax and base_total else None
        h.trade = list(dict.fromkeys(known.get(n.casefold(), n) for n in trade))
        if rate is not None and len(set(trade)) == 1:
            h.rate = _fmt(rate)
        h.items = v.has_items
        h.stock = list(v.stock[:MAX_STOCK])
        h.godowns = list(v.godowns)
    elif cat == "purchase" and is_party:
        others = {known.get(n.casefold(), n) for n, _ in base}
        one = len(others) == 1 and use.get(base[0][0].casefold()) != "asset"  # an asset bought once is no habit
        h.expense = others.pop() if one else ""
        if party_key in with_tds:
            h.tds_on_bill = bool(tds_total)
    return bill


def _journal(v: VoucherFact, use: Mapping[str, str], known: Mapping[str, str]) -> BookedBill | None:
    """A supplier's bill entered by journal: one party credited with a new bill, one expense debited."""
    credited = [(n, a) for n, a in v.entries if a > 0 and use.get(n.casefold()) in _PARTIES]
    if len(credited) != 1 or not v.new_refs:
        return None
    name, amount = credited[0]
    skip = (*_TAXES, *_PARTIES, "tds", "round_off", "asset")
    debited = {known.get(n.casefold(), n) for n, a in v.entries if a < 0 and use.get(n.casefold()) not in skip}
    if len(debited) != 1:
        return None
    tds = sum((a for n, a in v.entries if a > 0 and use.get(n.casefold()) == "tds"), Decimal(0))
    return BookedBill(
        category="purchase",
        party=known.get(name.casefold(), name),
        gstin=v.party_gstin,
        number=v.reference or v.new_refs[0],
        date=v.reference_date or v.date,
        booked_on=v.date,
        amount=f"{amount + tds:.2f}",
        habit=Habit(type=v.type_name, party_ledger=True, journal=debited.pop()),
    )


def summarize(bills: Iterable[BookedBill]) -> Learned:
    """The firm's ways, counted from how each bill was booked (bills without a ``Habit`` are passed over). Only the
    counts are filled: ``bills`` stays empty."""
    out = Learned()
    t = _Tally()
    for b in sorted((b for b in bills if b.habit is not None), key=lambda b: b.booked_on):
        h, day = b.habit, b.booked_on
        assert h is not None
        out.learned_from += 1
        if h.journal is not None:
            t.by_journal[b.party].append((day, (h.journal,)))
            continue
        if h.type:
            t.types[b.category].append((day, (h.type,)))
        if b.gstin and h.party_ledger:
            t.gstins[b.gstin].append((day, (b.party,)))
        for expense, nature in h.tds:
            t.natures[expense].append((day, (nature,)))
        if h.bill_wise is not None:
            t.bill_wise.append((day, (_YES if h.bill_wise else _NO,)))
        if h.trade and h.nature:
            t.nature[f"{b.category}:{h.nature}"].append((day, tuple(h.trade)))
            if h.rate is not None:
                t.by_rate[f"{b.category}:{h.nature}:{h.rate}"].append((day, tuple(h.trade)))
            t.items.append((day, (_YES if h.items else _NO,)))
            t.godowns.append((day, tuple(dict.fromkeys(h.godowns))))
            if b.category == "purchase" and h.party_ledger:
                t.godown_of[b.party].append((day, tuple(dict.fromkeys(h.godowns))))
                t.supplier[b.party].append((day, (_STOCK,)))
        elif h.expense is not None and h.party_ledger:
            t.supplier[b.party].append((day, (h.expense,)))
        if h.tds_on_bill is not None:
            t.tds.append((day, (_YES if h.tds_on_bill else _NO,)))

    def settle(
        votes: list[Vote], key: str, name: str | None = None, *, flag: bool = False, follow: bool = False
    ) -> Counter[str]:
        change = _change(votes, early=follow)
        if change is None:
            return _counts(votes)
        was, now = (change.was == _YES, change.now == _YES) if flag else (change.was, change.now)
        followed = follow and not change.early
        out.changes.append(
            change.model_copy(update={"key": key, "name": name, "was": was, "now": now, "followed": followed})
        )
        return Counter({change.now: change.bills}) if followed else _counts(votes)

    items = settle(t.items, "use_inventory", flag=True)
    out.with_items, out.without_items = items[_YES], items[_NO]
    wise = settle(t.bill_wise, "bill_by_bill", flag=True)
    out.bill_wise, out.not_bill_wise = wise[_YES], wise[_NO]
    # bills under the limit have no TDS and say nothing about the way: only counted, never a change
    tds = _counts(t.tds)
    out.tds_on_bill, out.tds_not_on_bill = tds[_YES], tds[_NO]
    out.godowns = dict(settle(t.godowns, "godown"))
    out.ledgers = {k: dict(settle(v, k)) for k, v in sorted(t.nature.items())}
    out.ledgers_by_rate = {k: dict(_counts(v)) for k, v in sorted(t.by_rate.items())}
    out.voucher_types = {k: dict(settle(v, "voucher_type_names", k)) for k, v in t.types.items()}

    for party, votes in t.by_journal.items():  # only for suppliers whose bills are never entered as purchases
        if party not in t.supplier:
            t.supplier[party] = votes
    for party, votes in sorted(t.supplier.items()):
        counts = settle(votes, "purchase_ledger_by_party", party, follow=True)
        out.by_supplier[party] = dict(counts)
        most = dominant(counts)
        if most and most != _STOCK:
            out.supplier_ledgers[party] = most
        elif most is None or len(counts) > 1:
            out.suppliers_mixed.append(party)
    out.supplier_godowns = {
        p: top
        for p, v in sorted(t.godown_of.items())
        if (top := dominant(settle(v, "godown_by_party", p, follow=True)))
    }
    out.party_gstins = {g: v[0][1][0] for g, v in sorted(t.gstins.items()) if len({n for _, n in v}) == 1}
    out.tds_natures = {e: top for e, v in sorted(t.natures.items()) if (top := dominant(_counts(v)))}
    return out


# ------------------------------------------------------------------------------------------ names that change in Tally
Renames = dict[str, dict[str, str]]  # kind of master -> the name read before -> its name now


def renames(before: Mapping[str, Mapping[str, str]], now: Mapping[str, Mapping[str, str]]) -> Renames:
    """Masters renamed in Tally between two readings. Tally keeps a master's id (``guid``) when its name changes."""
    out: Renames = {}
    for kind, ids in now.items():
        old = before.get(kind) or {}
        taken = _taken_over(old, ids)
        changed = {old[g]: name for g, name in ids.items() if g in old and old[g] != name and old[g] not in taken}
        if changed:
            out[kind] = changed
    return out


def _taken_over(old: Mapping[str, str], ids: Mapping[str, str]) -> set[str]:
    return {name for g, name in ids.items() if g not in old}


def replaced(before: Mapping[str, Mapping[str, str]], now: Mapping[str, Mapping[str, str]]) -> Renames:
    """Masters renamed while a new one took their name, as at a year end ("Purchase" became "Purchase 2025-26" and a
    new "Purchase" was made): kind -> the old master's name now -> the name that goes on with the new one. These are
    not renames to follow: bills to come belong to the name, not to last year's ledger."""
    out: Renames = {}
    for kind, ids in now.items():
        old = before.get(kind) or {}
        taken = _taken_over(old, ids)
        found = {name: old[g] for g, name in ids.items() if g in old and old[g] != name and old[g] in taken}
        if found:
            out[kind] = found
    return out


def rename_habit(h: Habit, names: Renames) -> Habit:
    """How a bill was booked, with the names its masters have now."""
    led, god = names.get("Ledger", {}), names.get("Godown", {})
    item, vt = names.get("Stock item", {}), names.get("Voucher type", {})
    return h.model_copy(
        update={
            "type": vt.get(h.type, h.type),
            "trade": [led.get(n, n) for n in h.trade],
            "godowns": [god.get(n, n) for n in h.godowns],
            "stock": [item.get(n, n) for n in h.stock],
            "expense": led.get(h.expense, h.expense) if h.expense else h.expense,
            "journal": led.get(h.journal, h.journal) if h.journal else h.journal,
            "tds": [[led.get(e, e), nature] for e, nature in h.tds],
        }
    )


def rename_bill(b: BookedBill, names: Renames) -> BookedBill:
    """The bill with the names its masters have now."""
    led = names.get("Ledger", {})
    h = None if b.habit is None else rename_habit(b.habit, names)
    return b.model_copy(update={"party": led.get(b.party, b.party), "habit": h})


def in_tally_now(bills: Iterable[BookedBill], book: LedgerBook) -> list[BookedBill]:
    """The bills without what they say about ledgers, voucher types and godowns Tally no longer has (deleted, or
    renamed before their ids were kept): a name that is gone must not come back as the company's way."""
    known = {n.casefold() for n in book.ledgers}
    types = {n.casefold() for n in book.voucher_types} | set(CATEGORIES)
    places = {n.casefold() for n in book.godowns}
    if not known:
        return list(bills)
    out: list[BookedBill] = []
    for b in bills:
        h = b.habit
        if h is None:
            continue
        party = b.party.casefold() in known
        if h.journal is not None:
            if party and h.journal.casefold() in known:
                out.append(b)
            continue
        kept = {
            "type": h.type if h.type.casefold() in types else "",
            "party_ledger": h.party_ledger and party,
            "trade": [n for n in h.trade if n.casefold() in known],
            "expense": h.expense if party and (not h.expense or h.expense.casefold() in known) else None,
            "tds": [[e, nature] for e, nature in h.tds if e.casefold() in known],
            "godowns": [g for g in h.godowns if not places or g.casefold() in places],
        }
        if any(getattr(h, k) != v for k, v in kept.items()):
            b = b.model_copy(update={"habit": h.model_copy(update=kept)})
        out.append(b)
    return out
