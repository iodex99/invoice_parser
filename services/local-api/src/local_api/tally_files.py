"""A company's TallyPrime exports: reading them, keeping what matters, and recognising bills already in Tally.

The masters say what exists in the client's Tally, the transactions how it is used. Both are read on the firm's server
and only a little is kept: master names, what each ledger is for, the units and GST rates of stock items, and one line
per bill (party, number, date, total) so that a bill coming in again is noticed. Vouchers themselves are not kept.
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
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
    TallyData,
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
from tally_templates.transactions import (
    BookedBill,
    Habit,
    Learned,
    LedgerBook,
    Renames,
    rename_bill,
    renames,
    replaced,
    still_counted,
    with_earlier,
)
from tally_templates.vouchers import LedgerMapping, name_key, party_ledger, rupees

from .db import Company, TallyBill, utcnow

IN_TALLY = "already_in_tally"
_KEY_LEN = 80
_INSERT_ROWS = 2000
_MAX_GONE = 2000
_LEARNED_COUNTS = ("vouchers", "bills", "suppliers_learned", "bills_before")


@dataclass
class Before:
    """What is known before the files are read."""

    # kept from masters read before: for this company, or a moment ago in the same form
    masters: dict[str, Any] | None = None
    # what the company itself has saved (names are compared with it to see what was renamed in Tally)
    saved: dict[str, Any] | None = None
    tds_parties: Iterable[str] = ()
    bills: Sequence[BookedBill] = ()  # the company's past bills (``stored_bills``)
    # transactions read a moment ago in the same form and not saved yet: they stay, beside those read now
    pending: dict[str, Any] | None = None
    added: Iterable[str] = ()  # ledgers added by hand since the masters were read …
    added_godowns: Iterable[str] = ()  # … and godowns


def read_company_files(
    files: list[BinaryIO], names: list[str], before: Before
) -> tuple[Suggestion, dict[str, Any], Learned | None]:
    """Read the files chosen together. Returns the suggestion for the company form, what to keep when it is saved, and
    how the company books as far as its bills show: those read now and every one read before."""
    data = read_tally(*files, names=names)
    now = utcnow().isoformat()
    kept = before.masters or {}
    names_kept = kept.get("names") or {}
    if data.has_masters:
        ids = data.masters.ids
    else:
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
        ids = kept.get("ids") or {}
    ids = {**(kept.get("ids") or {}), **{k: v for k, v in ids.items() if v}}  # a file of some kinds only
    saved = before.saved or {}
    renamed = renames(saved.get("ids") or {}, ids)

    pending = before.pending or {}
    waiting = [BookedBill.model_validate(b) for b in pending.get("bills") or []]
    if data.has_masters and waiting:  # those transactions were read beside older masters
        waiting = [rename_bill(b, renames(kept.get("ids") or {}, ids)) for b in waiting]
    reads = reads_of(pending)
    earlier = [rename_bill(b, renamed) for b in before.bills]
    for r in reads:
        earlier = still_counted(earlier, set(r["kinds"]), (r["date_from"], r["date_to"]))
    earlier += waiting

    learned: Learned | None = None
    notes: list[str] = []
    if data.has_masters:
        has_ledgers = bool(data.masters.ledgers) or not (kept.get("book") and names_kept.get("Ledger"))
        if has_ledgers:
            book = ledger_book(data.masters)
            parties = [led.name for led in data.masters.ledgers if led.tds_applicable]
        else:  # Inventory Masters on their own: the ledgers read before stand
            book = LedgerBook.model_validate({**kept["book"], "ledgers": names_kept["Ledger"]})
            parties = list(kept.get("tds_parties") or [])
        read_names = master_names(data.masters)
        names_now = {k: v or names_kept.get(k) or [] for k, v in read_names.items()}
        book.godowns = names_now["Godown"]
        learned = learn_from(data, book, parties, earlier) if data.voucher_count else _recalled(earlier, book)
        sug = suggest(data.masters, learned)
        keep: dict[str, Any] = {
            "imported_at": now,
            "counts": _counts(sug.counts, kept, read_names),
            "names": names_now,
            "gst_rates": gst_rates(data.masters),
            "item_units": item_units(data.masters),
            "book": book.model_dump(mode="json", exclude={"ledgers", "godowns"}),  # these are under "names"
            "tds_parties": parties,
            "ids": ids,
        }
        if not read_names["Stock item"] and names_kept.get("Stock item"):  # Accounting Masters on their own
            keep["item_units"] = kept.get("item_units") or {}
            keep["gst_rates"] = _with_item_rates(keep["gst_rates"], kept.get("gst_rates") or {})
        keep["gone"] = _gone(saved, keep["names"], renamed)
        new_owner = replaced(saved.get("ids") or {}, ids)
        keep["replaced"] = _still_replaced(saved.get("replaced") or {}, renamed, new_owner)
        for old_now, name in (new_owner.get("Ledger") or {}).items():
            notes.append(
                f"“{name}” is called “{old_now}” in Tally now, and there is a new “{name}”. Bills go on to the new "
                f"“{name}”. If they belong in “{old_now}”, change it in the ledger settings."
            )
    else:
        book = LedgerBook.model_validate(
            {
                **kept["book"],
                "ledgers": [*names_kept["Ledger"], *before.added],
                "godowns": [*(names_kept.get("Godown") or []), *before.added_godowns]
                if names_kept.get("Godown")
                else [],
            }
        )
        parties = [*(kept.get("tds_parties") or []), *before.tds_parties]
        learned = learn_from(data, book, parties, earlier)
        sug = suggest_later(book, learned, names_kept.get("Godown") or [], tds_set=bool(parties))
        sug.sources = data.masters.sources
        keep = {k: v for k, v in kept.items() if k not in _ONLY_WHILE_READING}
        if new := _unknown_ledgers(data, book):
            read_on = indian_date(str(kept.get("imported_at") or "")[:10])
            some = ", ".join(f"“{n}”" for n in new[:3]) + (f" and {len(new) - 3} more" if len(new) > 3 else "")
            notes.append(
                f"These transactions use {len(new)} ledger{'' if len(new) == 1 else 's'} that Tally's masters did not "
                f"have when they were read on {read_on}: {some}. Read the masters again too, so that bills with "
                f"{'it' if len(new) == 1 else 'them'} count."
            )
    sug.notes = [*notes, *sug.notes]
    if renamed:
        keep["renamed"] = renamed
    if data.voucher_count and learned is not None:
        kinds = {b.category for b in learned.bills}
        left = still_counted(waiting, kinds, data.period)
        read: dict[str, Any] = {"kinds": sorted(kinds), "date_from": learned.date_from, "date_to": learned.date_to}
        keep["bills"] = [b.model_dump(mode="json", exclude_defaults=True) for b in (*left, *learned.bills)]
        keep["reads"] = [*reads, read]
        facts = _facts(learned, now)
        if left:  # two periods read one after the other in the same form
            facts["vouchers"] += (pending.get("transactions") or {}).get("vouchers", 0)
            facts["bills"] = len(left) + len(learned.bills)
            facts["bills_before"] = max(0, learned.earlier - len(left))
            days = [d for r in keep["reads"] for d in (r["date_from"], r["date_to"]) if d]
            facts["date_from"], facts["date_to"] = min(days), max(days)
        keep["transactions"] = facts
    elif waiting:
        keep |= {"transactions": pending["transactions"], "reads": reads}
        keep["bills"] = [b.model_dump(mode="json", exclude_defaults=True) for b in waiting]
    return sug, keep, learned


_COUNTS_OF = {
    "Ledger": ("ledgers", "parties_linked"),
    "Stock item": ("stock_items", "stock_item_rates"),
    "Unit": ("units",),
    "Godown": ("godowns",),
    "Voucher type": ("voucher_types",),
}


def _counts(read: Mapping[str, int], kept: Mapping[str, Any], names: Mapping[str, list[str]]) -> dict[str, int]:
    """How many of each kind Tally has. A kind the file does not hold keeps its count, as it keeps its names."""
    out = {k: v for k, v in read.items() if k not in _LEARNED_COUNTS}
    was, had = kept.get("counts") or {}, kept.get("names") or {}
    for kind, keys in _COUNTS_OF.items():
        if not names.get(kind) and had.get(kind):
            out |= {k: was[k] for k in keys if k in was}
    return out


def _with_item_rates(read: Mapping[str, dict[str, str]], kept: Mapping[str, Any]) -> dict[str, dict[str, str]]:
    """The GST rates of the ledgers just read, with the item rates read before. An HSN they disagree on is left out."""
    new, old = read.get("hsn") or {}, kept.get("hsn") or {}
    hsn = {h: r for h, r in {**old, **new}.items() if old.get(h, r) == new.get(h, r)}
    return {"items": dict(kept.get("items") or {}), "hsn": dict(sorted(hsn.items()))}


def _gone(saved: Mapping[str, Any], names: Mapping[str, list[str]], renamed: Renames) -> dict[str, list[str]]:
    """Names Tally had at an earlier reading and does not have now (deleted there, or renamed before ids were kept)."""
    out: dict[str, list[str]] = {}
    for kind, now in names.items():
        if not now:
            continue
        has = {name_key(n) for n in now}
        old = [*((saved.get("gone") or {}).get(kind) or []), *((saved.get("names") or {}).get(kind) or [])]
        lost = [n for n in dict.fromkeys(old) if name_key(n) not in has and n not in renamed.get(kind, {})]
        if lost:
            out[kind] = lost[-_MAX_GONE:]
    return out


def _still_replaced(old: Renames, renamed: Renames, new: Renames) -> Renames:
    out: Renames = {}
    for kind in {*old, *new}:
        now = renamed.get(kind, {})
        out[kind] = {now.get(a, a): now.get(b, b) for a, b in old.get(kind, {}).items()} | new.get(kind, {})
    return out


# used while the company form is open, and gone once it is saved
_ONLY_WHILE_READING = ("bills", "reads", "renamed", "suggested", "open")


def reads_of(kept: Mapping[str, Any]) -> list[dict[str, Any]]:
    """The transactions files read in this form: the kinds of bill and the period each is the record for."""
    if kept.get("reads"):
        return list(kept["reads"])
    facts = kept.get("transactions") or {}
    if kept.get("bills") is None or not facts:
        return []
    kinds = sorted({b["category"] for b in kept["bills"]})
    return [{"kinds": kinds, "date_from": facts.get("date_from"), "date_to": facts.get("date_to")}]


def _unknown_ledgers(data: TallyData, book: LedgerBook) -> list[str]:
    known = {name_key(n) for n in book.ledgers}
    used = Counter(n for v in data.vouchers for n, _ in v.entries if name_key(n) not in known)
    return [n for n, _ in used.most_common()]


def _recalled(bills: Sequence[BookedBill], book: LedgerBook) -> Learned | None:
    """How the company booked, from bills read before alone (masters read again without transactions)."""
    out = with_earlier(Learned(), bills, book=book)
    return out if out.earlier else None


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
        "bills_before": learned.earlier,
    }


MAX_PERIODS = 60


@dataclass
class Attached:
    """What the files just read bring to a company when it is saved."""

    masters: dict[str, Any]  # what the company keeps (``Company.tally_masters``)
    bills: list[dict[str, Any]] | None  # the bills to store (None: no transactions were read)
    reads: list[dict[str, Any]]  # the kinds and periods those bills are the record for
    renamed: dict[str, dict[str, str]]  # names changed in Tally since the last reading
    suggested: dict[str, Any]  # the settings the files suggested
    open: list[str]  # the settings under a question they left open


def attach(current: dict[str, Any] | None, imported: dict[str, Any]) -> Attached:
    """Reading the masters again does not forget the transactions read before, nor the periods they covered."""
    data = {k: v for k, v in imported.items() if k not in _ONLY_WHILE_READING}
    reads = reads_of(imported)
    was = current or {}
    if imported.get("bills") is None and was.get("transactions"):
        data["transactions"] = was["transactions"]
    periods = list(was.get("periods") or [])
    if not periods and (tx := was.get("transactions")) and tx.get("date_from"):
        periods = [{"date_from": tx["date_from"], "date_to": tx["date_to"]}]  # kept by a version before 0.7
    for r in reads:
        p = {"date_from": r["date_from"], "date_to": r["date_to"]}
        if p["date_from"] and p not in periods:
            periods.append(p)
    data["periods"] = periods[-MAX_PERIODS:]
    return Attached(
        masters=data,
        bills=imported.get("bills"),
        reads=reads,
        renamed=imported.get("renamed") or {},
        suggested=imported.get("suggested") or {},
        open=imported.get("open") or [],
    )


def store_bills(db: DbSession, company_id: str, bills: list[dict[str, Any]], reads: list[dict[str, Any]]) -> None:
    """Keep the bills of the transactions read. For the kinds and period it covers a file is the record: earlier rows
    go, so a bill deleted or corrected in Tally is not remembered wrongly."""
    for r in reads:
        if r["kinds"] and r["date_from"] and r["date_to"]:
            db.execute(
                delete(TallyBill).where(
                    TallyBill.company_id == company_id,
                    TallyBill.category.in_(r["kinds"]),
                    TallyBill.booked_on >= r["date_from"],
                    TallyBill.booked_on <= r["date_to"],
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
            "habit": b.get("habit"),
        }
        for b in bills
    ]
    for i in range(0, len(rows), _INSERT_ROWS):
        db.execute(insert(TallyBill), rows[i : i + _INSERT_ROWS])


def stored_bills(db: DbSession, company_id: str) -> list[BookedBill]:
    """The company's bills read before, with how each was booked (bills kept by older versions have no habit and are
    left out: they only serve to notice duplicates)."""
    rows = db.execute(
        select(
            TallyBill.category, TallyBill.party, TallyBill.gstin, TallyBill.date, TallyBill.booked_on, TallyBill.habit
        ).where(TallyBill.company_id == company_id, TallyBill.habit.is_not(None))
    ).all()
    out: list[BookedBill] = []
    ways: dict[str, Habit | None] = {}  # most bills are booked like many others: each way is read once
    for category, party, gstin, day, booked_on, habit in rows:
        way = str(habit)
        if way not in ways:
            try:
                ways[way] = Habit.model_validate(habit)
            except ValueError:  # a row written by hand or by a future version: not counted
                ways[way] = None
        if ways[way] is not None:
            out.append(
                BookedBill.model_construct(
                    category=category,
                    party=party,
                    gstin=gstin,
                    date=day,
                    booked_on=booked_on,
                    amount="0",
                    habit=ways[way],
                )
            )
    return out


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
