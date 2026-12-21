"""Learn how a company books its bills from the vouchers in a TallyPrime transactions export (JSON).

The masters say which ledgers exist. Only the vouchers say how the firm uses them: which of two sales ledgers takes
interstate sales, which expense a supplier's bills go to, whether bills are entered with stock items, whether TDS is
deducted on the bill, and which bills are in Tally already.

Two steps. ``condense`` keeps the few facts needed from each voucher while the file is being read (a voucher is about
30 KB in the file, so a year of them is never held in memory). ``learn`` then counts what was done and states a habit
only where the vouchers agree (``AGREE`` of them); anything else is left for the person to decide.

What is counted is kept with each bill (its ``Habit``), so a company's ways come from every bill read so far: a file of
one month adds to the year read before instead of replacing it (``learn(..., earlier=...)``, ``summarize``).

Not learned from: cancelled, optional, memorandum and reversing vouchers, orders, notes of goods moved, stock and
payroll vouchers. Narrations, bank details and addresses are not read at all.
"""

from __future__ import annotations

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
AGREE = Decimal("0.8")  # the share of vouchers that must agree before something counts as the firm's way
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


class Habit(BaseModel):
    """How one bill was booked in Tally. Kept with the bill, so that the firm's ways are counted from every bill read
    so far and not only from the latest file. Names of ledgers and godowns only; no amounts, narrations or items."""

    type: str  # the voucher type
    party_ledger: bool = False  # the party is a debtor or creditor ledger
    nature: str | None = (
        None  # local | interstate | exempt | export: what the bill's sales or purchase ledger is used for
    )
    trade: list[str] = Field(default_factory=list)  # its sales or purchase ledgers
    rate: str | None = None  # the bill's GST rate, when it has one trade ledger
    items: bool = False  # entered with stock items
    godowns: list[str] = Field(default_factory=list)
    expense: str | None = None  # a purchase not to a purchase ledger: the one ledger it went to ("" when several)
    journal: str | None = None  # a supplier's bill entered by journal: the ledger debited
    tds: list[list[str]] = Field(default_factory=list)  # [expense ledger, nature of payment]
    tds_on_bill: bool | None = None  # for parties with TDS on in Tally: whether it was deducted on the bill
    bill_wise: bool | None = None  # the party's amount was set against a bill (bill by bill), or not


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


@dataclass
class _Tally:
    nature: dict[str, Counter[str]] = field(default_factory=lambda: defaultdict(Counter))
    by_rate: dict[str, Counter[str]] = field(default_factory=lambda: defaultdict(Counter))
    types: dict[str, Counter[str]] = field(default_factory=lambda: defaultdict(Counter))
    supplier: dict[str, Counter[str]] = field(default_factory=lambda: defaultdict(Counter))
    by_journal: dict[str, Counter[str]] = field(default_factory=lambda: defaultdict(Counter))
    gstins: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))
    natures: dict[str, Counter[str]] = field(default_factory=lambda: defaultdict(Counter))
    godowns: Counter[str] = field(default_factory=Counter)
    godown_of: dict[str, Counter[str]] = field(default_factory=lambda: defaultdict(Counter))


_STOCK = "\x00stock purchase"  # a supplier's vote for the purchase ledger itself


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


def with_earlier(learned: Learned, earlier: Iterable[BookedBill], period: tuple[str, str] | None = None) -> Learned:
    """What ``learned`` (one file's bills, or none) teaches together with the company's bills read from other files
    before. Earlier bills the file replaces (``still_counted``) and those over a year older than the newest bill read
    (``recent``) are left out."""
    kept = still_counted(earlier, {b.category for b in learned.bills}, period)
    newest = max((b.booked_on for b in (*kept, *learned.bills)), default="")
    before = recent(kept, newest)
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
    bill_wise: Counter[str] = Counter()
    for b in bills:
        h = b.habit
        if h is None:
            continue
        out.learned_from += 1
        if h.journal is not None:
            t.by_journal[b.party][h.journal] += 1
            continue
        t.types[b.category][h.type] += 1
        if b.gstin and h.party_ledger:
            t.gstins[b.gstin].add(b.party)
        for expense, nature in h.tds:
            t.natures[expense][nature] += 1
        if h.bill_wise is not None:
            bill_wise["yes" if h.bill_wise else "no"] += 1
        if h.trade and h.nature:
            for name in h.trade:
                t.nature[f"{b.category}:{h.nature}"][name] += 1
                if h.rate is not None:
                    t.by_rate[f"{b.category}:{h.nature}:{h.rate}"][name] += 1
            if h.items:
                out.with_items += 1
            else:
                out.without_items += 1
            t.godowns.update(set(h.godowns))
            if b.category == "purchase" and h.party_ledger:
                t.godown_of[b.party].update(set(h.godowns))
                t.supplier[b.party][_STOCK] += 1
        elif h.expense is not None:
            t.supplier[b.party][h.expense] += 1
        if h.tds_on_bill is True:
            out.tds_on_bill += 1
        elif h.tds_on_bill is False:
            out.tds_not_on_bill += 1

    for party, votes in t.by_journal.items():  # only for suppliers whose bills are never entered as purchases
        if party not in t.supplier:
            t.supplier[party] = votes
    for party, votes in sorted(t.supplier.items()):
        most = dominant(votes)
        if most and most != _STOCK:
            out.supplier_ledgers[party] = most
        elif most is None or len(votes) > 1:
            out.suppliers_mixed.append(party)
    out.ledgers = {k: dict(c) for k, c in sorted(t.nature.items())}
    out.ledgers_by_rate = {k: dict(c) for k, c in sorted(t.by_rate.items())}
    out.voucher_types = {k: dict(c) for k, c in t.types.items()}
    out.godowns = dict(t.godowns)
    out.supplier_godowns = {p: top for p, c in sorted(t.godown_of.items()) if (top := dominant(c))}
    out.party_gstins = {g: next(iter(names)) for g, names in sorted(t.gstins.items()) if len(names) == 1}
    out.tds_natures = {e: top for e, c in sorted(t.natures.items()) if (top := dominant(c))}
    out.bill_wise, out.not_bill_wise = bill_wise["yes"], bill_wise["no"]
    return out
