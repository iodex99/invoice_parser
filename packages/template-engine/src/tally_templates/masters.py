"""Read a company's TallyPrime exports (JSON) and suggest its details and ledger settings from them.

Two files tell the app about a company. The masters say what exists; the transactions say how it is used (see
``transactions``). Both are read together, in any order, and each is recognised by what it holds.

In TallyPrime: Export → Masters → All Masters, format JSON. The file is a list of ``tallymessage`` objects, one per
master (group, ledger, stock item, unit, voucher type, GST registration and more), usually UTF-16 with a BOM.

Tally also exports the masters in parts (Accounting, Inventory, Statutory and Payroll Masters). Several files can be
read together: they are merged, and a master that appears in more than one file (voucher types and currencies are in
every part) is taken once. Each file is described in ``sources`` so the reviewer sees what was read.

The files are the firm's own data but are still read as untrusted input: size and count limits, no evaluation, every
name length-checked, one message held in memory at a time. Suggestions are taken only from what the files contain.
Where they leave a choice (two ledgers that could both be "the" sales ledger) the company's own vouchers decide if
they agree; if not, it becomes one of a few ``questions`` for the person, who decides instead of the app guessing.
"""

from __future__ import annotations

import codecs
import io
import json
import re
from collections import defaultdict
from collections.abc import Iterable, Iterator, Mapping
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from typing import Any, BinaryIO

from invoice_engine import gstin as gstin_mod
from invoice_engine.models import ExtractedInvoice, Issue
from pydantic import BaseModel, Field

from .transactions import (
    MAX_VOUCHERS,
    BookedBill,
    Learned,
    LedgerBook,
    VoucherFact,
    condense,
    dominant,
    learn,
    with_earlier,
)
from .vouchers import LedgerMapping, TallyItem, fmt_rate, name_key

MAX_EXPORT_BYTES = 512 * 1024 * 1024  # all the files read together; a voucher is about 30 KB in the file
MAX_MESSAGE_CHARS = 64 * 1024 * 1024
MAX_FILES = 10
MAX_MASTERS = 200_000
MAX_NAME = 256
MAX_ID = 100

# Tally's reserved groups that decide what a ledger is used for. A renamed reserved group keeps its reservedname.
SALES, PURCHASE, TAXES = "Sales Accounts", "Purchase Accounts", "Duties & Taxes"
DEBTORS, CREDITORS = "Sundry Debtors", "Sundry Creditors"
FIXED_ASSETS = "Fixed Assets"
_KEY_GROUPS = {SALES, PURCHASE, TAXES, DEBTORS, CREDITORS, FIXED_ASSETS}
_TYPE_LABELS = {
    "sales": "sales bills",
    "purchase": "purchase bills",
    "credit_note": "credit notes",
    "debit_note": "debit notes",
}
_VOUCHER_PARENTS = {"sales": "Sales", "purchase": "Purchase", "credit_note": "Credit Note", "debit_note": "Debit Note"}


class TallyMastersError(ValueError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class GstRegistration(BaseModel):
    gstin: str
    state: str | None = None


class LedgerInfo(BaseModel):
    name: str
    group: str | None = None  # immediate parent
    under: str | None = None  # the reserved group that decides its use (Sales Accounts, Sundry Debtors, …)
    gstin: str | None = None
    mailing_name: str | None = None
    duty_head: str | None = None  # CGST, SGST/UTGST, IGST, Cess for GST duty ledgers
    rate: Decimal | None = None  # GST rate set on the ledger in Tally (or its GST classification), if any
    hsn: str | None = None  # HSN/SAC set on the ledger (or its GST classification)
    tax_type: str | None = None  # GST, TDS, Others …
    tds_applicable: bool = False
    tds_nature: str | None = None  # an expense ledger's TDS nature of payment
    tds_rate_name: str | None = None  # a TDS duty ledger's nature of payment
    tds_deductee: str | None = None  # a party's deductee type ("Firm - Resident")
    pan: str | None = None
    currency: str | None = None  # the ledger's currency symbol when it is not the rupee
    bill_wise: bool | None = None  # "Maintain balances bill-by-bill"; None when the file does not say


class StockItemInfo(BaseModel):
    name: str
    unit: str | None = None
    hsn: str | None = None
    parent: str | None = None  # stock group
    rate: Decimal | None = None  # GST rate: the item's own, its GST classification's, or its stock group's
    batch_wise: bool = False  # "Maintain in batches": Tally wants a batch on every line of it


class StockGroupInfo(BaseModel):
    name: str
    parent: str | None = None
    rate: Decimal | None = None
    hsn: str | None = None
    rate_link: str | None = "^"  # where else the rate comes from: "^" the parent group, "=Name" a classification
    hsn_link: str | None = "^"


class GstClassInfo(BaseModel):
    """A GST classification: a named rate and HSN/SAC that stock items and ledgers can use."""

    name: str
    rate: Decimal | None = None
    hsn: str | None = None


class TdsRateInfo(BaseModel):
    """A TDS Rate master (nature of payment) with its rates and exemption limit."""

    name: str
    section: str | None = None
    rate: Decimal | None = None
    other_rate: Decimal | None = None
    no_pan_rate: Decimal | None = None
    limit: Decimal | None = None


class UnitInfo(BaseModel):
    name: str
    uqc: str | None = None


class VoucherTypeInfo(BaseModel):
    name: str
    parent: str | None = None
    active: bool = True
    numbering: str | None = None  # "Automatic", "Manual" … (the default numbering series)


class SourceInfo(BaseModel):
    """One file read: what it looks like (from the kinds of master in it) and how many of each."""

    label: str
    masters: int
    kinds: dict[str, int] = Field(default_factory=dict)
    used: int = 0  # masters of a kind the app uses (ledgers, groups, items, units, voucher types, GST registration)
    repeated: int = 0  # already read from an earlier file (or earlier in this one)
    vouchers: int = 0  # transactions in it


class TallyMasters(BaseModel):
    sources: list[SourceInfo] = Field(default_factory=list)
    gst_registrations: list[GstRegistration] = Field(default_factory=list)
    ledgers: list[LedgerInfo] = Field(default_factory=list)
    stock_items: list[StockItemInfo] = Field(default_factory=list)
    stock_groups: list[StockGroupInfo] = Field(default_factory=list)
    gst_classes: list[GstClassInfo] = Field(default_factory=list)
    tds_rates: list[TdsRateInfo] = Field(default_factory=list)
    units: list[UnitInfo] = Field(default_factory=list)
    voucher_types: list[VoucherTypeInfo] = Field(default_factory=list)
    godowns: list[str] = Field(default_factory=list)
    # kind (as in ``master_names``) -> Tally's own id of a master -> its name: the id stays when the name changes
    ids: dict[str, dict[str, str]] = Field(default_factory=dict)
    groups: int = 0
    skipped: int = 0  # entries without a usable name
    repeated: int = 0  # masters already read from an earlier file


class Choice(BaseModel):
    label: str
    detail: str | None = None
    apply: dict[str, Any] = Field(default_factory=dict)  # the ledger settings this answer sets


class Question(BaseModel):
    """Something the files leave open, asked once when the company is set up. ``default`` is used until answered."""

    id: str
    text: str
    help: str | None = None
    options: list[Choice]
    default: int | None = None


class Suggestion(BaseModel):
    sources: list[SourceInfo] = Field(default_factory=list)
    gstins: list[str] = Field(default_factory=list)
    state_code: str | None = None
    pans: list[str] = Field(default_factory=list)
    ledger_mapping: dict[str, Any] = Field(default_factory=dict)  # only the fields the file decided
    questions: list[Question] = Field(default_factory=list)
    notes: list[str] = Field(default_factory=list)
    counts: dict[str, int] = Field(default_factory=dict)


# ------------------------------------------------------------------------------------------ reading
_LIST = re.compile(r'"tallymessage"\s*:\s*\[', re.I)
_CHUNK = 1 << 20


def _encoding(head: bytes) -> str:
    if head.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        return "utf-16"
    if head.startswith(codecs.BOM_UTF8):
        return "utf-8-sig"
    if len(head) > 1 and head[1] == 0 and head[0] != 0:
        return "utf-16-le"
    if len(head) > 1 and head[0] == 0 and head[1] != 0:
        return "utf-16-be"
    return "utf-8"


def _messages(f: BinaryIO) -> Iterator[Any]:
    """The entries of the file's ``tallymessage`` list (at the top or inside Tally's envelope), one at a time.

    A year of vouchers is hundreds of megabytes, so the file is decoded in pieces and each entry is parsed on its
    own and let go."""
    head = f.read(_CHUNK)
    if not head.strip():
        raise TallyMastersError("empty", "The file is empty.")
    decoder = codecs.getincrementaldecoder(_encoding(head))()
    not_json = TallyMastersError("not_json", "This file is not a TallyPrime JSON export.")

    def text(raw: bytes) -> str:
        try:
            return decoder.decode(raw, final=not raw)
        except UnicodeDecodeError as e:
            raise TallyMastersError("not_text", "This file is not a TallyPrime JSON export.") from e

    buf = text(head).lstrip("\ufeff")
    if buf.lstrip().startswith("<"):
        raise TallyMastersError(
            "xml_export", "This is an XML export. In TallyPrime choose the JSON format and export again."
        )
    ended = False
    step = _CHUNK

    def more() -> bool:
        nonlocal buf, ended, step
        if ended:
            return False
        raw = f.read(step)
        ended = not raw
        buf += text(raw)
        step = min(step * 2, 1 << 26)  # a long entry is retried a few times, not once per piece
        return True

    start = _LIST.search(buf)
    while start is None:
        if len(buf) > MAX_MESSAGE_CHARS or not more():
            try:
                json.loads(buf)
            except (ValueError, RecursionError) as e:
                raise not_json from e
            raise TallyMastersError(
                "not_masters", "No Tally data found. In TallyPrime export Masters or Transactions as JSON."
            )
        start = _LIST.search(buf)
    parse = json.JSONDecoder().raw_decode
    at = start.end()
    while True:
        while at < len(buf) and buf[at] in " \t\r\n,":
            at += 1
        if at >= len(buf):
            buf, at = "", 0
            if not more():
                raise not_json
            continue
        if buf[at] == "]":
            return
        try:
            entry, at = parse(buf, at)
        except ValueError as e:
            buf, at = buf[at:], 0
            if len(buf) > MAX_MESSAGE_CHARS or not more():
                raise not_json from e
            continue
        except RecursionError as e:
            raise not_json from e
        step = _CHUNK
        if at > _CHUNK:
            buf, at = buf[at:], 0
        yield entry


def _name(m: dict[str, Any]) -> str | None:
    meta = m.get("metadata")
    n = meta.get("name") if isinstance(meta, dict) else None
    if not isinstance(n, str) or not n.strip():
        n = m.get("name")
    if not isinstance(n, str):
        return None
    n = n.strip()
    return n if 0 < len(n) <= MAX_NAME and not any(ord(c) < 32 for c in n) else None


def _kind(m: dict[str, Any]) -> str:
    meta = m.get("metadata")
    t = meta.get("type") if isinstance(meta, dict) else None
    return t if isinstance(t, str) else ""


def _text(v: Any) -> str | None:
    """Tally marks special values with a \\x04 prefix (e.g. "\\x04 Not Applicable")."""
    if not isinstance(v, str):
        return None
    v = v.replace("\x04", "").strip()
    return v or None


def _last(v: Any) -> dict[str, Any]:
    """The latest entry of a Tally date-wise list (``…details`` lists are ordered by ``applicablefrom``)."""
    if isinstance(v, list):
        for x in reversed(v):
            if isinstance(x, dict):
                return x
    return {}


def _ledger_rate(m: dict[str, Any]) -> Decimal | None:
    for state in _last(m.get("gstdetails")).get("statewisedetails") or []:
        if not isinstance(state, dict):
            continue
        for r in state.get("ratedetails") or []:
            if isinstance(r, dict) and r.get("gstratedutyhead") == "IGST" and r.get("gstrate") not in (None, ""):
                try:
                    return Decimal(str(r["gstrate"]).strip())
                except InvalidOperation:
                    return None
    return None


_SPECIFIED = "specify details here"
Link = str | None  # where a value not set on the master itself comes from: "^" parent group, "=Name" classification


def _gst(m: dict[str, Any]) -> tuple[Decimal | None, Link]:
    """A stock item's, stock group's, classification's or ledger's GST rate in Tally, and where else to look.

    Tally keeps the rate where ``srcofgstdetails`` is "Specify Details Here". "Use GST Classification" names the
    classification (``hsnmastername``) that holds it. "As per Company/Stock Group" (or no details at all) means the
    group above decides. Any other source gives no rate, so no rate is borrowed from the wrong place."""
    d = _last(m.get("gstdetails"))
    src = (_text(d.get("srcofgstdetails")) or "").casefold()
    taxability = (_text(d.get("taxability")) or "").casefold()
    if "classification" in src:
        cls = _text(d.get("hsnmastername"))
        return None, f"={cls}" if cls else None
    if src == _SPECIFIED or (not src and d):
        if taxability in ("exempt", "nil rated"):
            return Decimal(0), None
        rate = _ledger_rate(m)
        return rate, "^" if rate is None and not src else None
    if not src or "group" in src:
        return None, "^"
    return None, None


def _hsn(m: dict[str, Any]) -> tuple[str | None, Link]:
    d = _last(m.get("hsndetails"))
    code = _text(d.get("hsncode"))
    if code:
        return code.replace(" ", ""), None
    src = (_text(d.get("srcofhsndetails")) or "").casefold()
    if "classification" in src:
        cls = _text(d.get("hsnclassificationname"))
        return None, f"={cls}" if cls else None
    return None, "^" if not src or "group" in src else None


def _dec(v: Any) -> Decimal | None:
    t = _text(v)
    if t is None:
        return None
    try:
        return Decimal(t.replace(",", ""))
    except InvalidOperation:
        return None


_PAN = re.compile(r"[A-Z]{5}\d{4}[A-Z]")
_RUPEE = {"₹", "inr", "rs", "rs."}


def _valid_gstin(v: Any) -> str | None:
    g = _text(v)
    if not g:
        return None
    g = g.upper().replace(" ", "")
    return g if gstin_mod.validate(g).valid else None


def _ledger(name: str, m: dict[str, Any]) -> LedgerInfo:
    """A ledger as its entry has it; ``under`` and values taken from elsewhere follow once everything is read."""
    reg = _last(m.get("ledgstregdetails"))
    gstin = _valid_gstin(m.get("partygstin")) or _valid_gstin(reg.get("gstin"))
    tax_type = _text(m.get("taxtype"))
    pan = (_text(m.get("incometaxnumber")) or "").upper().replace(" ", "")
    currency = _text(m.get("currencyname"))
    return LedgerInfo(
        name=name,
        group=_text(m.get("parent")),
        gstin=gstin,
        mailing_name=_text(_last(m.get("ledmailingdetails")).get("mailingname")),
        duty_head=_text(m.get("gstdutyhead")) if tax_type == "GST" else None,
        rate=_gst(m)[0],
        hsn=_hsn(m)[0],
        tax_type=tax_type,
        tds_applicable=m.get("istdsapplicable") is True,
        tds_nature=_text(_last(m.get("tdscategorydetails")).get("categoryname")),
        tds_rate_name=_text(m.get("tdsratename")) if tax_type == "TDS" else None,
        tds_deductee=_text(m.get("tdsdeducteetype")),
        pan=pan if _PAN.fullmatch(pan) else (gstin[2:12] if gstin else None),
        currency=currency if currency and currency.casefold() not in _RUPEE else None,
        bill_wise=m["isbillwiseon"] is True if "isbillwiseon" in m else None,
    )


def _take(
    m: Any,
    out: TallyMasters,
    item_links: dict[str, tuple[Link, Link]],
    groups: dict[str, tuple[str | None, str | None]],
    ledger_links: dict[str, tuple[Link, Link]],
    taken: set[tuple[str, str]],
) -> str:
    """Take one master. Returns "used", "repeated" or "other" (skipped, or a kind the app does not use)."""
    if not isinstance(m, dict):
        out.skipped += 1
        return "other"
    kind, name = _kind(m), _name(m)
    if name is None:
        out.skipped += 1
        return "other"
    key = (kind, name.casefold())  # Tally names are unique per kind, compared without case
    if key in taken:
        out.repeated += 1
        return "repeated"
    taken.add(key)
    if kind not in _USED:
        return "other"
    guid = m.get("guid")
    if kind in _WITH_ID and isinstance(guid, str) and 0 < len(guid) <= MAX_ID:
        ids = out.ids.setdefault(_WITH_ID[kind], {})
        ids[guid] = name if guid not in ids else ""  # an id on two masters says nothing (dropped in ``read_tally``)
    if kind == "Group":
        meta = m.get("metadata") or {}
        groups[name] = (_text(m.get("parent")), _text(meta.get("reservedname")) if isinstance(meta, dict) else None)
    elif kind == "Ledger":
        out.ledgers.append(_ledger(name, m))
        ledger_links[name] = (_gst(m)[1], _hsn(m)[1])
    elif kind == "Stock Item":
        rate, rate_link = _gst(m)
        hsn, hsn_link = _hsn(m)
        out.stock_items.append(
            StockItemInfo(
                name=name,
                unit=_text(m.get("baseunits")),
                hsn=hsn,
                parent=_text(m.get("parent")),
                rate=rate,
                batch_wise=m.get("isbatchwiseon") is True,
            )
        )
        item_links[name] = (rate_link, hsn_link)  # resolved once every file is read
    elif kind == "Stock Group":
        rate, rate_link = _gst(m)
        hsn, hsn_link = _hsn(m)
        out.stock_groups.append(
            StockGroupInfo(
                name=name, parent=_text(m.get("parent")), rate=rate, hsn=hsn, rate_link=rate_link, hsn_link=hsn_link
            )
        )
    elif kind == "GSTClassification":
        out.gst_classes.append(GstClassInfo(name=name, rate=_gst(m)[0], hsn=_hsn(m)[0]))
    elif kind in ("TDS Rate", "TDS Nature Of Payment"):
        d = _last(m.get("categorydetails"))
        out.tds_rates.append(
            TdsRateInfo(
                name=name,
                section=_text(d.get("tdsratesection")),
                rate=_dec(d.get("rateoftax")),
                other_rate=_dec(d.get("otherrate")),
                no_pan_rate=_dec(d.get("nopanrateoftax")),
                limit=_dec(d.get("exemptionlimit")),
            )
        )
    elif kind == "Unit":
        uqc = _text(_last(m.get("reportinguqcdetails")).get("reportinguqcname"))
        out.units.append(UnitInfo(name=name, uqc=uqc.split("-")[0].strip().upper() if uqc else None))
    elif kind == "Voucher Type":
        series = m.get("vouchernumberseries")
        default = (
            next(
                (s for s in series if isinstance(s, dict) and s.get("name") == "Default"),
                _last(series) if isinstance(series, list) else {},
            )
            if isinstance(series, list)
            else {}
        )
        out.voucher_types.append(
            VoucherTypeInfo(
                name=name,
                parent=_text(m.get("parent")),
                active=m.get("isactive") is not False,
                numbering=_text(default.get("numberingmethod") if isinstance(default, dict) else None)
                or _text(m.get("numberingmethod")),
            )
        )
    elif kind == "Godown":
        out.godowns.append(name)
    elif kind == "TaxUnit":
        g = _valid_gstin(m.get("gstregnumber"))
        if g and all(r.gstin != g for r in out.gst_registrations):
            state = _text(_last(m.get("gstregistrationdetails")).get("state"))
            out.gst_registrations.append(GstRegistration(gstin=g, state=state))
    return "used"


# what each part of Tally's masters export holds; used only to describe a file to the reviewer
_ACCOUNTING = {"Group", "Ledger"}
_INVENTORY = {"Stock Item", "Stock Group", "Stock Category", "Godown"}
_STATUTORY = {
    "TaxUnit",
    "IncomeTaxClassification",
    "IncomeTaxSlab",
    "TDS Nature Of Payment",
    "TDS Rate",
    "TCS Nature Of Goods",
    "GSTClassification",
}
_PAYROLL = {"Employee", "Employee Group", "Pay Head", "Attendance Type"}
_TRANSACTIONS = {"Voucher", "Attendance Voucher"}
# the kinds whose names go into an export, as ``master_names`` keys them
_WITH_ID = {
    "Ledger": "Ledger",
    "Stock Item": "Stock item",
    "Godown": "Godown",
    "Voucher Type": "Voucher type",
    "Unit": "Unit",
}
# the kinds read for invoices and exports; everything else in a file is counted but not used
_USED = {
    "Group",
    "Ledger",
    "Stock Item",
    "Stock Group",
    "Unit",
    "Voucher Type",
    "TaxUnit",
    "GSTClassification",
    "TDS Rate",
    "TDS Nature Of Payment",
    "Godown",
}


def _label(kinds: dict[str, int]) -> str:
    has = set(kinds)
    if has and has <= _TRANSACTIONS | {"Other"}:
        return "Transactions"
    accounting, inventory = "Ledger" in has, bool(has & _INVENTORY)
    if accounting and inventory and has & _STATUTORY:
        return "All Masters"
    if accounting:
        return "Accounting Masters"
    if inventory:
        return "Inventory Masters"
    if has & _STATUTORY:
        return "Statutory Masters"
    if has & _PAYROLL or "Group" in has:
        return "Payroll Masters"
    return "Masters"


@dataclass
class TallyData:
    """Everything read from the files chosen together."""

    masters: TallyMasters = field(default_factory=TallyMasters)
    has_masters: bool = False
    vouchers: list[VoucherFact] = field(default_factory=list)
    voucher_count: int = 0  # every voucher, also the ones nothing is learned from
    voucher_kinds: dict[str, int] = field(default_factory=dict)
    period: tuple[str, str] | None = None


def _size(f: BinaryIO) -> int:
    size = f.seek(0, io.SEEK_END)
    f.seek(0)
    return size


def read_tally(*files: bytes | BinaryIO, names: list[str] | None = None) -> TallyData:
    """Read masters and transactions exports of the same Tally company, in any order.

    ``names`` (the file names) only label errors."""
    if not files:
        raise TallyMastersError("empty", "Choose the files exported from Tally.")
    if len(files) > MAX_FILES:
        raise TallyMastersError("too_many_files", f"Choose at most {MAX_FILES} files at a time.")
    streams = [io.BytesIO(f) if isinstance(f, bytes) else f for f in files]
    if sum(_size(f) for f in streams) > MAX_EXPORT_BYTES:
        raise TallyMastersError(
            "too_large", "The files are larger than 512 MB in all. Export fewer months of transactions and try again."
        )
    data = TallyData()
    out = data.masters
    groups: dict[str, tuple[str | None, str | None]] = {}  # name -> (parent, reservedname)
    taken: set[tuple[str, str]] = set()
    item_links: dict[str, tuple[Link, Link]] = {}  # stock item -> where its rate and HSN come from
    ledger_links: dict[str, tuple[Link, Link]] = {}
    voucher_ids: set[str] = set()
    masters = 0
    for i, f in enumerate(streams):
        kinds: dict[str, int] = defaultdict(int)
        src = SourceInfo(label="", masters=0)
        try:
            for m in _messages(f):
                kind = _kind(m) if isinstance(m, dict) else ""
                if isinstance(m, dict):
                    kinds[kind or "Other"] += 1
                if kind in _TRANSACTIONS:
                    src.vouchers += 1
                    if data.voucher_count + 1 > MAX_VOUCHERS:
                        raise TallyMastersError("too_many", f"The files have more than {MAX_VOUCHERS:,} vouchers.")
                    if _take_voucher(m, data, voucher_ids):
                        src.used += 1
                    continue
                masters += 1
                if masters > MAX_MASTERS:
                    raise TallyMastersError("too_many", f"The files have more than {MAX_MASTERS:,} masters.")
                src.masters += 1
                took = _take(m, out, item_links, groups, ledger_links, taken)
                if took == "used":
                    src.used += 1
                elif took == "repeated":
                    src.repeated += 1
        except TallyMastersError as e:
            if len(streams) == 1:
                raise
            label = names[i] if names and i < len(names) and names[i] else f"File {i + 1}"
            raise TallyMastersError(e.code, f"{label}: {e}") from e
        src.label, src.kinds = _label(kinds), dict(sorted(kinds.items()))
        out.sources.append(src)
    out.groups = len(groups)
    out.ids = {kind: {g: n for g, n in ids.items() if n} for kind, ids in out.ids.items()}
    data.has_masters = any(s.label != "Transactions" for s in out.sources)

    def under(group: str | None) -> str | None:
        seen: set[str] = set()
        while group and group not in seen:
            if group in _KEY_GROUPS:
                return group
            seen.add(group)
            parent, reserved = groups.get(group, (None, None))
            if reserved in _KEY_GROUPS:
                return reserved
            group = parent
        return None

    for led in out.ledgers:
        led.under = under(led.group)
    _resolve(out, item_links, ledger_links)
    return data


def _take_voucher(m: dict[str, Any], data: TallyData, seen: set[str]) -> bool:
    """Take one voucher. Returns whether it is posted and may teach something."""
    guid = m.get("guid")
    if isinstance(guid, str) and guid:  # the same voucher in two files (overlapping periods) counts once
        if guid in seen:
            return False
        seen.add(guid)
    data.voucher_count += 1
    name = _text(m.get("vouchertypename")) or _kind(m)
    data.voucher_kinds[name[:MAX_NAME]] = data.voucher_kinds.get(name[:MAX_NAME], 0) + 1
    fact = condense(m)
    if fact is None:
        return False
    data.vouchers.append(fact)
    lo, hi = data.period or (fact.date, fact.date)
    data.period = (min(lo, fact.date), max(hi, fact.date))
    return True


def read_masters(*raws: bytes, names: list[str] | None = None) -> TallyMasters:
    """Read masters exports only; a transactions export alone is refused."""
    data = read_tally(*raws, names=names)
    if not data.has_masters:
        raise TallyMastersError(
            "transactions_export", "This file holds vouchers, not masters. In TallyPrime export Masters as well."
        )
    return data.masters


def _resolve(
    out: TallyMasters, item_links: dict[str, tuple[Link, Link]], ledger_links: dict[str, tuple[Link, Link]]
) -> None:
    """Give stock items and ledgers the GST rate and HSN/SAC their classification or stock group sets."""
    groups = {g.name.casefold(): g for g in out.stock_groups}
    classes = {c.name.casefold(): c for c in out.gst_classes}

    def follow(link: Link, parent: str | None, attr: str) -> Any:
        seen: set[str] = set()
        while link:
            if link.startswith("="):
                c = classes.get(link[1:].casefold())
                return getattr(c, attr) if c else None
            if not parent or parent.casefold() in seen:  # "^": the parent stock group
                return None
            seen.add(parent.casefold())
            g = groups.get(parent.casefold())
            if g is None:
                return None
            if getattr(g, attr) is not None:
                return getattr(g, attr)
            link, parent = getattr(g, f"{attr}_link"), g.parent
        return None

    for item in out.stock_items:
        rate_link, hsn_link = item_links.get(item.name, (None, None))
        if item.rate is None:
            item.rate = follow(rate_link, item.parent, "rate")
        if item.hsn is None:
            item.hsn = follow(hsn_link, item.parent, "hsn")
    for led in out.ledgers:  # ledgers take a classification's values only; account groups are not read for GST
        rate_link, hsn_link = ledger_links.get(led.name, (None, None))
        if led.rate is None and rate_link and rate_link.startswith("="):
            led.rate = follow(rate_link, None, "rate")
        if led.hsn is None and hsn_link and hsn_link.startswith("="):
            led.hsn = follow(hsn_link, None, "hsn")


# ------------------------------------------------------------------------------------------ suggesting
_RATE_IN_NAME = re.compile(r"(?<![\d.])(\d{1,2}(?:\.\d{1,2})?)\s*%")
_INTERSTATE = re.compile(r"inter[\s-]?state|\binter\b|\bigst\b|outside|out of state|central", re.I)
_EXEMPT = re.compile(r"exempt|nil[\s-]?rated|non[\s-]?gst|\bnil\b", re.I)
_INPUT = re.compile(r"\binput\b|\bitc\b|purchase|receivable", re.I)
_OUTPUT = re.compile(r"\boutput\b|sales|payable", re.I)
_ROUND = re.compile(r"round", re.I)
_EXPORT = re.compile(r"export|\blut\b|\bbond\b", re.I)


def _rate_in(name: str) -> Decimal | None:
    found = _RATE_IN_NAME.findall(name)
    return Decimal(found[0]) if len(found) == 1 else None


def _quote(names: list[str]) -> str:
    shown = ", ".join(f"“{n}”" for n in sorted(names)[:3])
    return shown + (f" and {len(names) - 3} more" if len(names) > 3 else "")


def _n(count: int, what: str) -> str:
    return f"{count} {what}{'' if count == 1 else 's'}"


def _safe(name: str) -> bool:
    """Scalar ledger settings are format templates; a name with braces can only go in as an override."""
    return "{" not in name and "}" not in name


_HEADS = {"CGST": "cgst", "SGST/UTGST": "sgst", "SGST": "sgst", "UTGST": "utgst", "IGST": "igst", "Cess": "cess"}
MAX_OPTIONS = 12


def ledger_book(m: TallyMasters) -> LedgerBook:
    """What the masters say each ledger is for, kept so that transactions can also be read on a later day."""
    uses: dict[str, list[str]] = defaultdict(list)
    groups = {
        SALES: "sales",
        PURCHASE: "purchase",
        DEBTORS: "debtor",
        CREDITORS: "creditor",
        FIXED_ASSETS: "asset",
    }
    for led in m.ledgers:
        use = groups.get(led.under or "")
        if led.under == TAXES:
            use = "tds" if led.tax_type == "TDS" else _HEADS.get(led.duty_head or "")
        if use is None and _ROUND.search(led.name):
            use = "round_off"
        if use:
            uses[use].append(led.name)
    return LedgerBook(
        uses=dict(uses),
        ledgers=[led.name for led in m.ledgers],
        voucher_types={v.name: v.parent for v in m.voucher_types if v.parent},
    )


def masters_from_book(book: LedgerBook, godowns: list[str] | None = None) -> TallyMasters:
    """The masters as far as ``suggest`` needs them to weigh transactions read later."""
    groups = {"sales": SALES, "purchase": PURCHASE, "debtor": DEBTORS, "creditor": CREDITORS, "asset": FIXED_ASSETS}
    heads = {v: k for k, v in _HEADS.items() if k != "SGST/UTGST"}
    out = TallyMasters(
        voucher_types=[VoucherTypeInfo(name=n, parent=p) for n, p in book.voucher_types.items()],
        godowns=list(godowns or []),
    )
    for use, names in book.uses.items():
        for name in names:
            out.ledgers.append(
                LedgerInfo(
                    name=name,
                    under=groups.get(use) or (TAXES if use in heads or use == "tds" else None),
                    duty_head=heads.get(use),
                    tax_type="TDS" if use == "tds" else "GST" if use in heads else None,
                )
            )
    return out


def _narrow(names: list[str], used: Mapping[str, int]) -> list[str]:
    """Of several ledgers that could serve, those the company's own bills go to."""
    booked = {n: used[n] for n in names if n in used}
    if not booked:
        return names
    plain = {n: c for n, c in booked.items() if _rate_in(n) is None}
    rated = [n for n in names if _rate_in(n) is not None]
    if not plain:
        return rated  # rate-wise ledgers are used; a plain one beside them is not
    top = dominant(plain)
    return [top] if top else [*plain, *(rated if any(n in booked for n in rated) else [])]


class _Mapper:
    def __init__(self) -> None:
        self.mapping: dict[str, Any] = {}
        self.overrides: dict[str, str] = {}
        self.notes: list[str] = []
        self.questions: list[Question] = []

    def set_rateless(self, field: str, key: str, name: str) -> None:
        if _safe(name):
            self.mapping[field] = name
        else:
            self.overrides[key] = name

    def ask_ledger(
        self, field: str, key: str, label: str, names: list[str], used: Mapping[str, int] | None = None
    ) -> None:
        """Several ledgers fit and nothing decides. The most used one stands until the person answers."""
        counts = used or {}
        ordered = sorted(names, key=lambda n: (-counts.get(n, 0), n.casefold()))[:MAX_OPTIONS]
        self.questions.append(
            Question(
                id=f"ledger:{key}",
                text=f"Which ledger do {label} go to?",
                options=[
                    Choice(
                        label=n,
                        detail=_n(counts[n], "bill") + " in Tally" if counts.get(n) else None,
                        apply={field: n} if _safe(n) else {"overrides": {key: n}},
                    )
                    for n in ordered
                ],
                default=0 if counts.get(ordered[0]) else None,
            )
        )
        if counts.get(ordered[0]):
            self.set_rateless(field, key, ordered[0])

    def place(
        self,
        field: str,
        key: str,
        label: str,
        names: list[str],
        *,
        half: bool = False,
        used: Mapping[str, int] | None = None,
        by_rate_used: Mapping[str, Mapping[str, int]] | None = None,
    ) -> bool:
        """Put ledgers of one use (e.g. local sales) into the mapping. Returns whether anything was set.

        ``used``: how many bills went to each; ``by_rate_used``: the same per GST rate."""
        names = _narrow(names, used or {})
        rateless = [n for n in names if _rate_in(n) is None]
        by_rate: dict[Decimal, list[str]] = defaultdict(list)
        for n in names:
            r = _rate_in(n)
            if r is not None:
                by_rate[(r * 2) if half else r].append(n)
        done = False
        if len(rateless) == 1:
            self.set_rateless(field, key, rateless[0])
            done = True
        elif len(rateless) > 1:
            per_rate = {r: top for r, c in (by_rate_used or {}).items() if (top := dominant(c))}
            if per_rate and len(per_rate) == len(by_rate_used or {}) and len(set(per_rate.values())) > 1:
                # e.g. 5% bills always in one ledger and 18% bills in another, though neither name says so
                self.overrides.update({f"{key}:{r}": n for r, n in per_rate.items()})
            self.ask_ledger(field, key, label, rateless, used)
            done = field in self.mapping or key in self.overrides
        if by_rate:
            # "Sales @5%", "Sales @18%" → the template "Sales @{rate}%" covers every rate, including new ones
            placeholder = "{half}" if half else "{rate}"
            templates = {
                _RATE_IN_NAME.sub(lambda mt: mt.group(0).replace(mt.group(1), placeholder), n)
                for ns in by_rate.values()
                for n in ns
            }
            unique = all(len(ns) == 1 for ns in by_rate.values())
            if not done and unique and len(templates) == 1 and all(_safe(n) for ns in by_rate.values() for n in ns):
                self.mapping[field] = templates.pop()
                done = True
            else:
                for r, ns in sorted(by_rate.items()):
                    if len(ns) == 1:
                        self.overrides[f"{key}:{fmt_rate(r)}"] = ns[0]
                        done = True
                    else:
                        self.notes.append(f"Several ledgers for {label} at {fmt_rate(r)}% ({_quote(ns)}): choose one.")
        return done


_NATURES = {"local": "", "interstate": "_interstate", "exempt": "_exempt", "export": "_export"}


def suggest(m: TallyMasters, learned: Learned | None = None) -> Suggestion:
    """A company's details and ledger settings: what its masters hold, as its vouchers (if read) show it is used."""
    s = Suggestion(sources=m.sources)
    seen = learned or Learned()
    s.gstins = [r.gstin for r in m.gst_registrations]
    s.state_code = s.gstins[0][:2] if s.gstins else None
    s.pans = list(dict.fromkeys(g[2:12] for g in s.gstins))
    mp = _Mapper()

    # sales and purchase ledgers: local, interstate, exempt
    for key, group, label in (("sales", SALES, "sales"), ("purchase", PURCHASE, "purchases")):
        local: list[str] = []
        inter: list[str] = []
        exempt: list[str] = []
        general: list[str] = []  # used on bills without GST so far, though nothing says it is only for those
        export: list[str] = []
        used = {n: seen.ledgers.get(f"{key}:{n}", {}) for n in _NATURES}
        buckets = {"local": local, "interstate": inter, "exempt": exempt, "export": export}
        for led in m.ledgers:
            if led.under != group:
                continue
            booked = [n for n, c in used.items() if led.name in c and (key == "sales" or n != "export")]
            if booked:  # what the company does with it beats what its name suggests
                for n in booked:
                    buckets[n].append(led.name)
                if booked == ["exempt"] and not _EXEMPT.search(led.name) and led.rate != 0:
                    general.append(led.name)
                continue
            if key == "sales" and _EXPORT.search(led.name):
                export.append(led.name)
                continue
            rate = led.rate if led.rate is not None else _rate_in(led.name)
            if _EXEMPT.search(led.name) or rate == 0:
                exempt.append(led.name)
            elif _INTERSTATE.search(led.name):
                inter.append(led.name)
            else:
                local.append(led.name)

        if not local and not inter:
            local = general

        def by_rate(nature: str, side: str = key) -> dict[str, dict[str, int]]:
            head = f"{side}:{nature}:"
            return {k[len(head) :]: c for k, c in seen.ledgers_by_rate.items() if k.startswith(head)}

        found_local = mp.place(
            f"{key}_ledger", key, f"{label} within the state", local, used=used["local"], by_rate_used=by_rate("local")
        )
        found_inter = mp.place(
            f"{key}_ledger_interstate",
            f"{key}_interstate",
            f"interstate {label}",
            inter,
            used=used["interstate"],
            by_rate_used=by_rate("interstate"),
        )
        if found_local and not found_inter and not inter:
            # one ledger for every sale/purchase: interstate entries use it too
            mp.mapping[f"{key}_ledger_interstate"] = None
        exempt = _narrow(exempt, used["exempt"])
        if len(exempt) == 1:
            mp.set_rateless(f"{key}_ledger_exempt", f"{key}_exempt", exempt[0])
        elif exempt:
            mp.ask_ledger(
                f"{key}_ledger_exempt", f"{key}_exempt", f"exempt and nil-rated {label}", exempt, used["exempt"]
            )
        elif "{" not in mp.mapping.get(f"{key}_ledger", "{"):
            # no ledger kept for exempt bills, and one ledger for every rate: exempt bills go there too
            mp.mapping[f"{key}_ledger_exempt"] = mp.mapping[f"{key}_ledger"]
        if not local and not inter:
            mp.notes.append(f"No {key} ledger under {group}; the standard names stay until you set them.")
        export = _narrow(export, used["export"])
        if len(export) == 1 and _safe(export[0]):
            mp.mapping["sales_ledger_export"] = export[0]
        elif export:
            mp.ask_ledger("sales_ledger_export", "sales_export", "export sales", export, used["export"])

    # GST duty ledgers, split by input/output when the name says so
    duty: dict[tuple[str, str], list[str]] = defaultdict(list)  # (direction|"both", head) -> names
    for led in m.ledgers:
        if led.under != TAXES:
            continue
        head = _HEADS.get(led.duty_head or "")
        if head is None:
            continue
        if head == "sgst" and re.search(r"utgst", led.name, re.I):
            head = "utgst"
        direction = "input" if _INPUT.search(led.name) else "output" if _OUTPUT.search(led.name) else "both"
        duty[(direction, head)].append(led.name)
    for direction in ("input", "output"):
        for head in ("cgst", "sgst", "utgst", "igst", "cess"):
            names = duty.get((direction, head)) or duty.get(("both", head)) or []
            if head == "utgst" and not names:
                names = duty.get((direction, "sgst")) or duty.get(("both", "sgst")) or []
            if not names:
                continue
            if head == "cess":
                if len(names) == 1:
                    mp.set_rateless(f"{direction}_cess", f"{direction}_cess", names[0])
                continue
            mp.place(
                f"{direction}_{head}",
                f"{direction}_{head}",
                f"{direction} {head.upper()} amounts",
                names,
                half=head in ("cgst", "sgst", "utgst"),
            )
    if not any(k[1] in ("cgst", "igst") for k in duty):
        mp.notes.append("No CGST/SGST/IGST ledgers under Duties & Taxes; the default tax ledger names stay.")

    # round off
    rounding = [led.name for led in m.ledgers if _ROUND.search(led.name)]
    if len(rounding) == 1:
        mp.set_rateless("round_off_ledger", "round_off", rounding[0])
    elif len(rounding) > 1:
        mp.ask_ledger("round_off_ledger", "round_off", "round-off amounts", rounding)
    else:
        mp.notes.append(
            "No round-off ledger in Tally. If a bill needs one, “Round Off” is in the masters file to import."
        )

    # parties: link each GSTIN (and a distinct mailing name) to the exact Tally ledger
    by_gstin: dict[str, set[str]] = defaultdict(set)
    by_mailing: dict[str, set[str]] = defaultdict(set)
    for led in m.ledgers:
        if led.under in (SALES, PURCHASE, TAXES):
            continue
        if led.gstin:
            by_gstin[led.gstin].add(led.name)
        if led.under in (DEBTORS, CREDITORS) and led.mailing_name and led.mailing_name != led.name:
            by_mailing[led.mailing_name].add(led.name)
    parties = {g: next(iter(ns)) for g, ns in by_gstin.items() if len(ns) == 1}
    for g, name in seen.party_gstins.items():  # a GSTIN only the vouchers have, or the ledger in use of several
        if g not in by_gstin or name in by_gstin[g]:
            parties[g] = name
    clashes = [g for g, ns in by_gstin.items() if len(ns) > 1 and g not in parties]
    if parties:
        mp.mapping["party_ledger_by_gstin"] = dict(sorted(parties.items()))
    by_name = {n: next(iter(ls)) for n, ls in by_mailing.items() if len(ls) == 1}
    if by_name:
        mp.mapping["party_ledger_by_name"] = dict(sorted(by_name.items()))
    if clashes:
        mp.notes.append(
            f"{_n(len(clashes), 'GSTIN')} on more than one ledger, e.g. {clashes[0]}. Parties with such a GSTIN are not linked."
        )

    # suppliers whose bills always go to one expense ledger
    if seen.supplier_ledgers:
        mp.mapping["purchase_ledger_by_party"] = dict(seen.supplier_ledgers)

    # services bought: a purchase line's SAC leads to the expense ledger that has that SAC in Tally
    by_sac: dict[str, set[str]] = defaultdict(set)
    for led in m.ledgers:
        if led.under is None and led.hsn and led.hsn.startswith("99"):
            by_sac[led.hsn].add(led.name)
    sac_map = {code: next(iter(ns)) for code, ns in by_sac.items() if len(ns) == 1}
    if sac_map:
        mp.mapping["purchase_ledger_by_sac"] = dict(sorted(sac_map.items()))
    for code, ns in sorted(by_sac.items()):
        if len(ns) > 1:
            mp.notes.append(
                f"SAC {code} is on several ledgers ({_quote(list(ns))}); bills with it use the purchase ledger."
            )

    # TDS: each nature of payment with its TDS ledger and rate, the expense ledgers that carry one, and the parties
    rates = {r.name.casefold(): r for r in m.tds_rates}
    duty_by_nature: dict[str, list[str]] = defaultdict(list)
    for led in m.ledgers:
        if led.tax_type == "TDS" and led.tds_rate_name:
            duty_by_nature[led.tds_rate_name.casefold()].append(led.name)
    natures: dict[str, dict[str, Any]] = {}
    for key, leds in duty_by_nature.items():
        r = rates.get(key)
        if r is None or r.rate is None:
            mp.notes.append(f"TDS ledger {_quote(leds)} names a nature of payment with no TDS rate in the file.")
        elif len(leds) > 1:
            mp.notes.append(f"Several TDS ledgers for “{r.name}” ({_quote(leds)}): TDS on it is not deducted.")
        else:
            natures[r.name] = {
                "ledger": leds[0],
                "section": r.section,
                "rate": fmt_rate(r.rate),
                "other_rate": fmt_rate(r.other_rate) if r.other_rate is not None else None,
                "no_pan_rate": fmt_rate(r.no_pan_rate) if r.no_pan_rate is not None else None,
                "limit": f"{r.limit:f}" if r.limit is not None else None,
            }
    canonical = {n.casefold(): n for n in natures}
    tds_ledgers = {
        led.name: canonical[led.tds_nature.casefold()]
        for led in m.ledgers
        if led.tds_applicable and led.tds_nature and led.tds_nature.casefold() in canonical
    }
    for expense, nature in seen.tds_natures.items():  # natures chosen in the voucher, not set on the ledger
        if nature.casefold() in canonical:
            tds_ledgers.setdefault(expense, canonical[nature.casefold()])
    tds_parties = {
        led.name: {"deductee": led.tds_deductee, "has_pan": bool(led.pan)}
        for led in m.ledgers
        if led.tds_applicable and led.under in (DEBTORS, CREDITORS)
    }
    if natures and tds_ledgers and tds_parties:
        mp.mapping.update(
            deduct_tds=True,
            tds_natures=natures,
            tds_nature_by_ledger=dict(sorted(tds_ledgers.items())),
            tds_parties=dict(sorted(tds_parties.items())),
        )
        if not seen.tds_on_bill:
            never = seen.tds_not_on_bill >= 3
            mp.mapping["deduct_tds"] = not never
            if not never:
                mp.questions.append(
                    Question(
                        id="tds",
                        text="When does this company deduct TDS?",
                        help=f"TDS is on for {_n(len(tds_parties), 'supplier')} in Tally. Rates and limits come from there.",
                        options=[
                            Choice(
                                label="On the bill",
                                detail="The bill is booked with TDS deducted",
                                apply={"deduct_tds": True},
                            ),
                            Choice(
                                label="When paying",
                                detail="The bill is booked in full; TDS is entered in Tally at payment",
                                apply={"deduct_tds": False},
                            ),
                        ],
                        default=0,
                    )
                )

    # party ledgers kept in a foreign currency cannot be written by the template (no currency columns)
    foreign = {led.name: led.currency for led in m.ledgers if led.currency and led.under in (DEBTORS, CREDITORS)}
    if foreign:
        mp.mapping["foreign_currency_ledgers"] = dict(sorted(foreign.items()))
        mp.notes.append(
            f"{'1 party' if len(foreign) == 1 else f'{len(foreign)} parties'} in a foreign currency "
            f"({_quote(list(foreign))}). Enter their invoices in Tally: they are not exported."
        )

    # units: Tally's UQC (NOS) and the unit's own name both lead to the unit
    aliases: dict[str, str] = {}
    for u in m.units:
        for k in (u.uqc, u.name.upper().strip(".")):
            if k and k not in aliases:
                aliases[k] = u.name
    if aliases:
        # the usual spellings stay for units Tally does not name, so nothing that worked before stops working
        for k, v in LedgerMapping().unit_aliases.items():
            aliases.setdefault(k, v)
        mp.mapping["unit_aliases"] = aliases

    # voucher types: the active type under each reserved parent (the reserved one when it is active)
    vt: dict[str, str] = {}
    for cat, parent in _VOUCHER_PARENTS.items():
        active = [v.name for v in m.voucher_types if v.parent == parent and v.active]
        counts = {n: c for n, c in seen.voucher_types.get(cat, {}).items() if n in active or n == parent}
        in_use = dominant(counts)
        if in_use:
            vt[cat] = in_use
        elif parent in active and not counts:
            vt[cat] = parent
        elif len(active) == 1:
            vt[cat] = active[0]
        elif len(active) > 1:
            ordered = sorted(active, key=lambda n: (-counts.get(n, 0), n.casefold()))[:MAX_OPTIONS]
            mp.questions.append(
                Question(
                    id=f"voucher_type:{cat}",
                    text=f"Which voucher type is used for {_TYPE_LABELS[cat]}?",
                    options=[
                        Choice(
                            label=n,
                            detail=_n(counts[n], "voucher") + " in Tally" if counts.get(n) else None,
                            apply={"voucher_type_names": {cat: n}},
                        )
                        for n in ordered
                    ],
                    default=0 if counts.get(ordered[0]) else None,
                )
            )
            if counts.get(ordered[0]):
                vt[cat] = ordered[0]
    if vt:
        mp.mapping["voucher_type_names"] = vt
        auto = [
            name
            for name in dict.fromkeys(vt.values())
            if any(v.name == name and (v.numbering or "").casefold().startswith("auto") for v in m.voucher_types)
        ]
        if auto:
            mp.notes.append(
                f"Tally numbers {_quote(auto)} vouchers automatically, so the invoice numbers in an export are "
                "replaced by Tally's own on import. To keep them, set Method of Voucher Numbering to Manual in "
                "those voucher types."
            )

    _suggest_stock(m, seen, mp)

    # bills are raised by reference only where the parties are kept bill by bill: as the bills in Tally were
    # entered, else as the party ledgers are set
    way = dominant({"yes": seen.bill_wise, "no": seen.not_bill_wise})
    parties_kept = [led.bill_wise for led in m.ledgers if led.under in (DEBTORS, CREDITORS)]
    if way:
        mp.mapping["bill_by_bill"] = way == "yes"
    elif False in parties_kept and True not in parties_kept:
        mp.mapping["bill_by_bill"] = False

    # batch-wise stock items: the template carries no batch the invoice could give, so say which they are
    batch = sorted(i.name for i in m.stock_items if i.batch_wise)
    if batch:
        mp.mapping["batch_items"] = batch
        mp.notes.append(
            f"{_n(len(batch), 'stock item')} kept in batches ({_quote(batch)}). The export has no batch, so Tally may "
            "hold those vouchers until one is given."
        )

    if mp.overrides:
        mp.mapping["overrides"] = dict(sorted(mp.overrides.items()))
    labels = {src.label for src in m.sources}
    if not m.ledgers:
        mp.notes.append(
            "No ledgers read: the ledger settings come from Accounting Masters (or All Masters). Add that file."
        )
    if not s.gstins:
        mp.notes.append(
            "No GST registration in the file(s); enter the company's GSTIN yourself, or add the All Masters export."
        )
    if not m.stock_items and not labels & {"All Masters", "Inventory Masters"}:
        mp.notes.append("No inventory masters read; add Inventory Masters if this company keeps stock items in Tally.")
    s.ledger_mapping = mp.mapping
    s.notes = mp.notes
    s.questions = mp.questions
    s.counts = {
        "files": len(m.sources),
        "gst_registrations": len(m.gst_registrations),
        "ledgers": len(m.ledgers),
        "parties_linked": len(parties),
        "stock_items": len(m.stock_items),
        "stock_item_rates": sum(1 for i in m.stock_items if i.rate is not None),
        "gst_classifications": len(m.gst_classes),
        "tds_natures": len(m.tds_rates),
        "units": len(m.units),
        "voucher_types": len(m.voucher_types),
        "godowns": len(m.godowns),
        "groups": m.groups,
    }
    if learned is not None:
        s.counts |= {
            "vouchers": learned.vouchers,
            "bills": len(learned.bills),
            "suppliers_learned": len(learned.supplier_ledgers),
            "bills_before": learned.earlier,  # bills from files read before, counted with these
        }
    return s


def _suggest_stock(m: TallyMasters, seen: Learned, mp: _Mapper) -> None:
    """Whether bills are entered with stock items, and the godown their lines go to."""
    yes = Choice(
        label="With stock items",
        detail="Item, quantity and rate; stock goes up and down",
        apply={"use_inventory": True},
    )
    no = Choice(label="Amounts only", detail="Only the ledgers; stock is not touched", apply={"use_inventory": False})
    booked = {"with": seen.with_items, "without": seen.without_items}
    total = seen.with_items + seen.without_items
    way = dominant(booked)
    if way:
        mp.mapping["use_inventory"] = way == "with"
    elif total or m.stock_items:
        # no bills to go by: a company that keeps stock items uses them
        mostly = seen.with_items > seen.without_items if total else True
        if total:
            mp.mapping["use_inventory"] = mostly
        mp.questions.append(
            Question(
                id="stock",
                text="How are goods bills entered in Tally?",
                help=(
                    f"In Tally, {_n(seen.with_items, 'bill')} with stock items and {seen.without_items} without."
                    if total
                    else f"Tally has {_n(len(m.stock_items), 'stock item')}."
                ),
                options=[yes, no],
                default=0 if mostly else 1,
            )
        )
    if not m.godowns or mp.mapping.get("use_inventory") is False:
        return
    # every stock line carries a godown (the same file layout for every company). The primary one is "Main
    # Location" unless it was renamed
    main = next((g for g in m.godowns if g.casefold() == "main location"), None)
    used = {g: c for g, c in seen.godowns.items() if g in m.godowns}
    top = dominant(used) or (m.godowns[0] if len(m.godowns) == 1 else None)
    usual = top or (max(used, key=lambda g: (used[g], g)) if used else main)
    elsewhere = {p: g for p, g in seen.supplier_godowns.items() if g != usual and g in m.godowns}
    if elsewhere:
        mp.mapping["godown_by_party"] = elsewhere
    if top:
        if top != main:
            mp.mapping["godown"] = top
        return
    ordered = sorted(m.godowns, key=lambda g: (-used.get(g, 0), g != main, g.casefold()))[:MAX_OPTIONS]
    if used and ordered[0] != main:
        mp.mapping["godown"] = ordered[0]
    mp.questions.append(
        Question(
            id="godown",
            text="Which godown do stock lines go to?",
            help="You can move stock between godowns in Tally later.",
            options=[
                Choice(label=g, detail=_n(used[g], "bill") + " in Tally" if used.get(g) else None, apply={"godown": g})
                for g in ordered
            ],
            default=0 if used or main else None,
        )
    )


# what transactions alone can settle for a company whose masters were read before
_FROM_VOUCHERS = {
    "overrides",
    "voucher_type_names",
    "party_ledger_by_gstin",
    "purchase_ledger_by_party",
    "use_inventory",
    "godown",
    "godown_by_party",
    "bill_by_bill",
    *(f"{side}_ledger{suffix}" for side in ("sales", "purchase") for suffix in _NATURES.values()),
}


def suggest_later(book: LedgerBook, learned: Learned, godowns: list[str], *, tds_set: bool) -> Suggestion:
    """What transactions add to a company whose masters were read before: only what the vouchers themselves show."""
    s = suggest(masters_from_book(book, godowns), learned)
    for k in list(s.ledger_mapping):
        if k not in _FROM_VOUCHERS:
            del s.ledger_mapping[k]
    # with nothing in the vouchers for a ledger, what was chosen when the masters were read stands
    for side in ("sales", "purchase"):
        for nature, suffix in _NATURES.items():
            if not learned.ledgers.get(f"{side}:{nature}"):
                s.ledger_mapping.pop(f"{side}_ledger{suffix}", None)
    if not learned.voucher_types:
        s.ledger_mapping.pop("voucher_type_names", None)
    if not learned.godowns:
        s.ledger_mapping.pop("godown", None)
    if tds_set and learned.tds_on_bill:
        s.ledger_mapping["deduct_tds"] = True
    elif tds_set and learned.tds_not_on_bill >= 3:
        s.ledger_mapping["deduct_tds"] = False
    s.questions = [q for q in s.questions if q.default is not None and (q.id != "godown" or learned.godowns)]
    s.notes = []
    s.counts = {
        k: v for k, v in s.counts.items() if k in ("files", "vouchers", "bills", "suppliers_learned", "bills_before")
    }
    return s


def learn_from(
    data: TallyData, book: LedgerBook, tds_parties: Iterable[str] = (), earlier: Iterable[BookedBill] = ()
) -> Learned:
    """What the vouchers read teach, with the file's totals for the person to check. ``earlier``: the company's bills
    read from other files before; they count too (see ``with_earlier``)."""
    out = learn(data.vouchers, book, tds_parties=tds_parties)
    out.vouchers = data.voucher_count
    out.skipped = data.voucher_count - len(data.vouchers)
    out.by_type = dict(sorted(data.voucher_kinds.items(), key=lambda kv: (-kv[1], kv[0])))
    if data.period:
        out.date_from, out.date_to = data.period
    return with_earlier(out, earlier, data.period, book)


# ------------------------------------------------------------------------------------------ checking an export
def master_names(m: TallyMasters) -> dict[str, list[str]]:
    """What is kept with the company to check later exports: names only, by the kinds ``masters_required`` uses."""
    return {
        "Voucher type": sorted({v.name for v in m.voucher_types}),
        "Ledger": sorted({led.name for led in m.ledgers}),
        "Stock item": sorted({i.name for i in m.stock_items}),
        "Unit": sorted({u.name for u in m.units}),
        "Godown": sorted(set(m.godowns)),
    }


def item_units(m: TallyMasters) -> dict[str, str | None]:
    """Each stock item's unit in Tally, kept with the company: an item is written in the unit Tally counts it in."""
    return {i.name: i.unit for i in m.stock_items}


def items_by_key(units: Mapping[str, str | None]) -> dict[str, TallyItem]:
    return {name_key(n): TallyItem(n, u) for n, u in units.items()}


def gst_rates(m: TallyMasters) -> dict[str, dict[str, str]]:
    """The GST rate Tally holds for each stock item, and for each HSN where every item with it agrees.

    Kept with the company so an invoice line's printed rate can be compared with Tally's (``rate_mismatches``).
    Rates are strings (JSON) and names are keyed without case, as Tally compares them."""
    items = {_key(i.name): fmt_rate(i.rate) for i in m.stock_items if i.rate is not None}
    by_hsn: dict[str, set[Decimal]] = defaultdict(set)
    pairs = [(i.hsn, i.rate) for i in m.stock_items] + [(led.hsn, led.rate) for led in m.ledgers]
    for code, rate in pairs:
        if code and rate is not None:
            by_hsn[code].add(rate)
    hsn = {h: fmt_rate(next(iter(rs))) for h, rs in sorted(by_hsn.items()) if len(rs) == 1}
    return {"items": dict(sorted(items.items())), "hsn": hsn}


RATE_MISMATCH = "tally_rate_mismatch"


_key = name_key


def rate_mismatches(
    inv: ExtractedInvoice, rates: dict[str, Any], stock_item_by_description: dict[str, str] | None = None
) -> list[Issue]:
    """Lines whose GST rate differs from the rate Tally holds for the same stock item (or HSN).

    A line is matched only exactly: its description, or the stock item the ledger settings map it to, is a Tally
    stock item name (ignoring case and spacing), else its HSN is one whose items all share a rate. Nothing is
    changed: a difference is a warning for the reviewer, who knows whether the invoice or Tally is right."""
    items, hsns = rates.get("items") or {}, rates.get("hsn") or {}
    if not isinstance(items, dict) or not isinstance(hsns, dict) or not (items or hsns):
        return []
    by_desc = stock_item_by_description or {}
    out: list[Issue] = []
    for pos, it in enumerate(inv.items):
        actual = it.gst_rate.effective
        if it.removed or actual is None:
            continue
        desc = it.description.effective
        name = by_desc.get(desc, desc) if desc else None
        hsn = (it.hsn_sac.effective or "").replace(" ", "")
        expected, what = None, ""
        if name and _key(name) in items:
            expected, what = items[_key(name)], f"the stock item “{name}”"
        elif hsn and hsn in hsns:
            expected, what = hsns[hsn], f"HSN {hsn}"
        try:
            differs = expected is not None and Decimal(str(expected)) != Decimal(actual)
        except InvalidOperation:
            differs = False
        if differs:
            out.append(
                Issue(
                    code=RATE_MISMATCH,
                    severity="warning",
                    message=f"Line {it.index}: GST {fmt_rate(Decimal(actual))}% on the invoice, but Tally has "
                    f"{expected}% for {what}.",
                    fields=[f"items.{pos}.gst_rate"],
                    expected=str(expected),
                    actual=fmt_rate(Decimal(actual)),
                )
            )
    return out


def missing_masters(required: dict[str, list[str]], known: dict[str, list[str]]) -> dict[str, list[str]]:
    """Masters an export needs that are not in the imported Tally masters. Tally compares names without case."""
    out: dict[str, list[str]] = {}
    for kind, names in required.items():
        if kind not in known:  # masters read before this kind was kept
            continue
        have = {n.casefold() for n in known[kind]}
        miss = [n for n in names if n.casefold() not in have]
        if miss:
            out[kind] = miss
    return out
