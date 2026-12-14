"""Read a TallyPrime masters export (JSON) and suggest a company's details and ledger settings from it.

In TallyPrime: Export → Masters → All Masters, format JSON. The file is a list of ``tallymessage`` objects, one per
master (group, ledger, stock item, unit, voucher type, GST registration and more), usually UTF-16 with a BOM.

Tally also exports the masters in parts (Accounting, Inventory, Statutory and Payroll Masters). Several files can be
read together: they are merged, and a master that appears in more than one file (voucher types and currencies are in
every part) is taken once. Each file is described in ``sources`` so the reviewer sees what was read.

The file is the firm's own data but is still read as untrusted input: size and count limits, no evaluation, every
name length-checked. Suggestions are taken only from what the file contains. Where it is ambiguous (two ledgers that
could both be "the" sales ledger, one GSTIN on two party ledgers) nothing is chosen and a note says why, so the
reviewer decides instead of the app guessing.
"""

from __future__ import annotations

import codecs
import json
import re
from collections import defaultdict
from decimal import Decimal, InvalidOperation
from typing import Any

from invoice_engine import gstin as gstin_mod
from invoice_engine.models import ExtractedInvoice, Issue
from pydantic import BaseModel, Field

from .vouchers import LedgerMapping, fmt_rate

MAX_EXPORT_BYTES = 64 * 1024 * 1024  # all the files read together
MAX_FILES = 10
MAX_MASTERS = 200_000
MAX_NAME = 256

# Tally's reserved groups that decide what a ledger is used for. A renamed reserved group keeps its reservedname.
SALES, PURCHASE, TAXES = "Sales Accounts", "Purchase Accounts", "Duties & Taxes"
DEBTORS, CREDITORS = "Sundry Debtors", "Sundry Creditors"
_KEY_GROUPS = {SALES, PURCHASE, TAXES, DEBTORS, CREDITORS}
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
    groups: int = 0
    skipped: int = 0  # entries without a usable name
    repeated: int = 0  # masters already read from an earlier file


class Suggestion(BaseModel):
    sources: list[SourceInfo] = Field(default_factory=list)
    gstins: list[str] = Field(default_factory=list)
    state_code: str | None = None
    pans: list[str] = Field(default_factory=list)
    ledger_mapping: dict[str, Any] = Field(default_factory=dict)  # only the fields the file decided
    notes: list[str] = Field(default_factory=list)
    counts: dict[str, int] = Field(default_factory=dict)


# ------------------------------------------------------------------------------------------ reading
def _decode(raw: bytes) -> str:
    try:
        if raw.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
            return raw.decode("utf-16")
        if raw.startswith(codecs.BOM_UTF8):
            return raw[3:].decode("utf-8")
        if len(raw) > 1 and raw[1] == 0 and raw[0] != 0:
            return raw.decode("utf-16-le")
        if len(raw) > 1 and raw[0] == 0 and raw[1] != 0:
            return raw.decode("utf-16-be")
        return raw.decode("utf-8")
    except UnicodeDecodeError as e:
        raise TallyMastersError("not_text", "This file is not a TallyPrime JSON export.") from e


def _find_messages(data: Any) -> list[Any] | None:
    """The list under ``tallymessage``, at the top or inside Tally's envelope (a few levels down)."""
    todo: list[tuple[Any, int]] = [(data, 0)]
    while todo:
        node, depth = todo.pop()
        if isinstance(node, dict):
            for k, v in node.items():
                if isinstance(k, str) and k.lower() == "tallymessage" and isinstance(v, list):
                    return v
                if depth < 6:
                    todo.append((v, depth + 1))
    return None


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


def _take(
    m: Any,
    out: TallyMasters,
    item_links: dict[str, tuple[Link, Link]],
    groups: dict[str, tuple[str | None, str | None]],
    raw_ledgers: list[tuple[str, dict[str, Any]]],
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
    if kind == "Group":
        meta = m.get("metadata") or {}
        groups[name] = (_text(m.get("parent")), _text(meta.get("reservedname")) if isinstance(meta, dict) else None)
    elif kind == "Ledger":
        raw_ledgers.append((name, m))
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


def _messages(raw: bytes) -> list[Any]:
    if not raw.strip():
        raise TallyMastersError("empty", "The file is empty.")
    text = _decode(raw).lstrip("﻿")
    if text.lstrip().startswith("<"):
        raise TallyMastersError(
            "xml_export", "This is an XML export. In TallyPrime choose the JSON format and export again."
        )
    try:
        data = json.loads(text)
    except (ValueError, RecursionError) as e:
        raise TallyMastersError("not_json", "This file is not a TallyPrime JSON export.") from e
    msgs = _find_messages(data)
    if msgs is None:
        raise TallyMastersError("not_masters", "No Tally masters found. Export Masters → All Masters as JSON.")
    if len(msgs) > MAX_MASTERS:
        raise TallyMastersError("too_many", f"The file has more than {MAX_MASTERS:,} masters.")
    kinds = {_kind(m) for m in msgs if isinstance(m, dict)}
    if msgs and kinds <= _TRANSACTIONS | {""}:
        raise TallyMastersError(
            "transactions_export", "This file holds vouchers, not masters. In TallyPrime export Masters instead."
        )
    return msgs


def read_masters(*raws: bytes, names: list[str] | None = None) -> TallyMasters:
    """Read one or more masters exports of the same Tally company. ``names`` (the file names) only label errors."""
    if not raws:
        raise TallyMastersError("empty", "Choose a masters file.")
    if len(raws) > MAX_FILES:
        raise TallyMastersError("too_many_files", f"Choose at most {MAX_FILES} files at a time.")
    if sum(len(r) for r in raws) > MAX_EXPORT_BYTES:
        raise TallyMastersError("too_large", "The masters files are larger than 64 MB in all.")
    files: list[list[Any]] = []
    for i, raw in enumerate(raws):
        try:
            files.append(_messages(raw))
        except TallyMastersError as e:
            if len(raws) == 1:
                raise
            label = names[i] if names and i < len(names) and names[i] else f"File {i + 1}"
            raise TallyMastersError(e.code, f"{label}: {e}") from e
    if sum(len(f) for f in files) > MAX_MASTERS:
        raise TallyMastersError("too_many", f"The files have more than {MAX_MASTERS:,} masters in all.")

    out = TallyMasters()
    groups: dict[str, tuple[str | None, str | None]] = {}  # name -> (parent, reservedname)
    raw_ledgers: list[tuple[str, dict[str, Any]]] = []
    taken: set[tuple[str, str]] = set()
    item_links: dict[str, tuple[Link, Link]] = {}  # stock item -> where its rate and HSN come from
    for msgs in files:
        kinds: dict[str, int] = defaultdict(int)
        for m in msgs:
            if isinstance(m, dict):
                kinds[_kind(m) or "Other"] += 1
        src = SourceInfo(label=_label(kinds), masters=len(msgs), kinds=dict(sorted(kinds.items())))
        for m in msgs:
            took = _take(m, out, item_links, groups, raw_ledgers, taken)
            if took == "used":
                src.used += 1
            elif took == "repeated":
                src.repeated += 1
        out.sources.append(src)
    out.groups = len(groups)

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

    ledger_links: dict[str, tuple[Link, Link]] = {}
    for name, m in raw_ledgers:
        group = _text(m.get("parent"))
        reg = _last(m.get("ledgstregdetails"))
        gstin = _valid_gstin(m.get("partygstin")) or _valid_gstin(reg.get("gstin"))
        tax_type = _text(m.get("taxtype"))
        rate, rate_link = _gst(m)
        hsn, hsn_link = _hsn(m)
        ledger_links[name] = (rate_link, hsn_link)
        pan = (_text(m.get("incometaxnumber")) or "").upper().replace(" ", "")
        currency = _text(m.get("currencyname"))
        out.ledgers.append(
            LedgerInfo(
                name=name,
                group=group,
                under=under(group),
                gstin=gstin,
                mailing_name=_text(_last(m.get("ledmailingdetails")).get("mailingname")),
                duty_head=_text(m.get("gstdutyhead")) if tax_type == "GST" else None,
                rate=rate,
                hsn=hsn,
                tax_type=tax_type,
                tds_applicable=m.get("istdsapplicable") is True,
                tds_nature=_text(_last(m.get("tdscategorydetails")).get("categoryname")),
                tds_rate_name=_text(m.get("tdsratename")) if tax_type == "TDS" else None,
                tds_deductee=_text(m.get("tdsdeducteetype")),
                pan=pan if _PAN.fullmatch(pan) else (gstin[2:12] if gstin else None),
                currency=currency if currency and currency.casefold() not in _RUPEE else None,
            )
        )
    _resolve(out, item_links, ledger_links)
    return out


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


def _safe(name: str) -> bool:
    """Scalar ledger settings are format templates; a name with braces can only go in as an override."""
    return "{" not in name and "}" not in name


class _Mapper:
    def __init__(self) -> None:
        self.mapping: dict[str, Any] = {}
        self.overrides: dict[str, str] = {}
        self.notes: list[str] = []

    def set_rateless(self, field: str, key: str, name: str) -> None:
        if _safe(name):
            self.mapping[field] = name
        else:
            self.overrides[key] = name

    def place(self, field: str, key: str, label: str, names: list[str], *, half: bool = False) -> bool:
        """Put ledgers of one use (e.g. local sales) into the mapping. Returns whether anything was set."""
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
            self.notes.append(f"Several {label} ledgers ({_quote(rateless)}): choose one in the ledger settings.")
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
                        self.notes.append(f"Several {label} ledgers at {fmt_rate(r)}% ({_quote(ns)}): choose one.")
        return done


def suggest(m: TallyMasters) -> Suggestion:
    s = Suggestion(sources=m.sources)
    s.gstins = [r.gstin for r in m.gst_registrations]
    s.state_code = s.gstins[0][:2] if s.gstins else None
    s.pans = list(dict.fromkeys(g[2:12] for g in s.gstins))
    mp = _Mapper()

    # sales and purchase ledgers: local, interstate, exempt
    for key, group, label in (("sales", SALES, "sales"), ("purchase", PURCHASE, "purchase")):
        local: list[str] = []
        inter: list[str] = []
        exempt: list[str] = []
        export: list[str] = []
        for led in m.ledgers:
            if led.under != group:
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
        found_local = mp.place(f"{key}_ledger", key, f"local {label}", local)
        found_inter = mp.place(f"{key}_ledger_interstate", f"{key}_interstate", f"interstate {label}", inter)
        if found_local and not found_inter and not inter:
            # one ledger for every sale/purchase: interstate entries use it too
            mp.mapping[f"{key}_ledger_interstate"] = None
        if len(exempt) == 1:
            mp.set_rateless(f"{key}_ledger_exempt", f"{key}_exempt", exempt[0])
        elif exempt:
            mp.notes.append(f"Several exempt {label} ledgers ({_quote(exempt)}): choose one in the ledger settings.")
        if not local and not inter:
            mp.notes.append(f"No {label} ledger under {group}; the default names stay until you set them.")
        if len(export) == 1 and _safe(export[0]):
            mp.mapping["sales_ledger_export"] = export[0]
        elif export:
            mp.notes.append(f"Several export sales ledgers ({_quote(export)}): choose one in the ledger settings.")

    # GST duty ledgers, split by input/output when the name says so
    heads = {"CGST": "cgst", "SGST/UTGST": "sgst", "SGST": "sgst", "UTGST": "utgst", "IGST": "igst", "Cess": "cess"}
    duty: dict[tuple[str, str], list[str]] = defaultdict(list)  # (direction|"both", head) -> names
    for led in m.ledgers:
        if led.under != TAXES:
            continue
        head = heads.get(led.duty_head or "")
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
                f"{direction} {head.upper()}",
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
        mp.notes.append(f"Several round-off ledgers ({_quote(rounding)}): choose one in the ledger settings.")
    else:
        mp.notes.append("No round-off ledger found; “Round Off” is used and must exist in Tally if needed.")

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
    clashes = [g for g, ns in by_gstin.items() if len(ns) > 1]
    if parties:
        mp.mapping["party_ledger_by_gstin"] = dict(sorted(parties.items()))
    by_name = {n: next(iter(ls)) for n, ls in by_mailing.items() if len(ls) == 1}
    if by_name:
        mp.mapping["party_ledger_by_name"] = dict(sorted(by_name.items()))
    if clashes:
        mp.notes.append(
            f"{len(clashes)} GSTIN(s) are on more than one ledger (e.g. {clashes[0]}); those parties are not linked."
        )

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
        mp.notes.append(
            f"TDS is deducted on purchase bills from {len(tds_parties)} party(ies) with TDS on in Tally, for "
            f"expenses under {len(tds_ledgers)} ledger(s), at the rates in Tally. Turn it off in the ledger settings "
            "if the firm books TDS at payment."
        )

    # party ledgers kept in a foreign currency cannot be written by the template (no currency columns)
    foreign = {led.name: led.currency for led in m.ledgers if led.currency and led.under in (DEBTORS, CREDITORS)}
    if foreign:
        mp.mapping["foreign_currency_ledgers"] = dict(sorted(foreign.items()))
        mp.notes.append(
            f"{len(foreign)} party ledger(s) are kept in a foreign currency ({_quote(list(foreign))}); their "
            "invoices are not exported and must be entered in Tally."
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
        if parent in active:
            vt[cat] = parent
        elif len(active) == 1:
            vt[cat] = active[0]
        elif len(active) > 1:
            mp.notes.append(f"Several {parent} voucher types ({_quote(active)}): choose one in the ledger settings.")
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

    # godown: every stock line carries one (the same file layout for every company). The primary godown is
    # "Main Location"; only where it was renamed does the company need another name
    if m.godowns and not any(g.casefold() == "main location" for g in m.godowns):
        if len(m.godowns) == 1:
            mp.mapping["godown"] = m.godowns[0]
        else:
            mp.notes.append(
                f"No “Main Location” godown in Tally ({_quote(m.godowns)}): choose the godown for stock lines."
            )
    elif len(m.godowns) > 1:
        mp.notes.append(
            f"{len(m.godowns)} godowns in Tally ({_quote(m.godowns)}); stock lines are placed in “Main Location”. "
            "Change it in the ledger settings, or move stock in Tally."
        )

    # batch-wise stock items: the template carries no batch the invoice could give, so say which they are
    batch = sorted(i.name for i in m.stock_items if i.batch_wise)
    if batch:
        mp.mapping["batch_items"] = batch
        mp.notes.append(
            f"{len(batch)} stock item(s) are kept in batches ({_quote(batch)}); their lines are exported without a "
            "batch and Tally may hold those vouchers until one is given."
        )

    if mp.overrides:
        mp.mapping["overrides"] = dict(sorted(mp.overrides.items()))
    if m.stock_items:
        mp.notes.append(
            f"{len(m.stock_items)} stock item(s) read. Exports name items as printed on the invoice; turn on "
            "inventory only if those names match Tally."
        )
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
    return s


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


def _key(name: str) -> str:
    return " ".join(name.split()).casefold()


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
