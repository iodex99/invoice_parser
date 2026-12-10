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
    rate: Decimal | None = None  # GST rate set on the ledger in Tally, if any


class StockItemInfo(BaseModel):
    name: str
    unit: str | None = None
    hsn: str | None = None


class UnitInfo(BaseModel):
    name: str
    uqc: str | None = None


class VoucherTypeInfo(BaseModel):
    name: str
    parent: str | None = None
    active: bool = True


class SourceInfo(BaseModel):
    """One file read: what it looks like (from the kinds of master in it) and how many of each."""

    label: str
    masters: int
    kinds: dict[str, int] = Field(default_factory=dict)


class TallyMasters(BaseModel):
    sources: list[SourceInfo] = Field(default_factory=list)
    gst_registrations: list[GstRegistration] = Field(default_factory=list)
    ledgers: list[LedgerInfo] = Field(default_factory=list)
    stock_items: list[StockItemInfo] = Field(default_factory=list)
    units: list[UnitInfo] = Field(default_factory=list)
    voucher_types: list[VoucherTypeInfo] = Field(default_factory=list)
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


def _valid_gstin(v: Any) -> str | None:
    g = _text(v)
    if not g:
        return None
    g = g.upper().replace(" ", "")
    return g if gstin_mod.validate(g).valid else None


def _take(
    m: Any,
    out: TallyMasters,
    groups: dict[str, tuple[str | None, str | None]],
    raw_ledgers: list[tuple[str, dict[str, Any]]],
    taken: set[tuple[str, str]],
) -> None:
    if not isinstance(m, dict):
        out.skipped += 1
        return
    kind, name = _kind(m), _name(m)
    if name is None:
        out.skipped += 1
        return
    key = (kind, name.casefold())  # Tally names are unique per kind, compared without case
    if key in taken:
        out.repeated += 1
        return
    taken.add(key)
    if kind == "Group":
        meta = m.get("metadata") or {}
        groups[name] = (_text(m.get("parent")), _text(meta.get("reservedname")) if isinstance(meta, dict) else None)
    elif kind == "Ledger":
        raw_ledgers.append((name, m))
    elif kind == "Stock Item":
        hsn = _text(_last(m.get("hsndetails")).get("hsncode"))
        out.stock_items.append(StockItemInfo(name=name, unit=_text(m.get("baseunits")), hsn=hsn))
    elif kind == "Unit":
        uqc = _text(_last(m.get("reportinguqcdetails")).get("reportinguqcname"))
        out.units.append(UnitInfo(name=name, uqc=uqc.split("-")[0].strip().upper() if uqc else None))
    elif kind == "Voucher Type":
        out.voucher_types.append(
            VoucherTypeInfo(name=name, parent=_text(m.get("parent")), active=m.get("isactive") is not False)
        )
    elif kind == "TaxUnit":
        g = _valid_gstin(m.get("gstregnumber"))
        if g and all(r.gstin != g for r in out.gst_registrations):
            state = _text(_last(m.get("gstregistrationdetails")).get("state"))
            out.gst_registrations.append(GstRegistration(gstin=g, state=state))


# what each part of Tally's masters export holds; used only to describe a file to the reviewer
_ACCOUNTING = {"Group", "Ledger"}
_INVENTORY = {"Stock Item", "Stock Group", "Stock Category", "Godown"}
_STATUTORY = {"TaxUnit", "IncomeTaxClassification", "IncomeTaxSlab", "TDS Nature Of Payment", "TCS Nature Of Goods"}
_PAYROLL = {"Employee", "Employee Group", "Pay Head", "Attendance Type"}
_TRANSACTIONS = {"Voucher", "Attendance Voucher"}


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
    for msgs in files:
        kinds: dict[str, int] = defaultdict(int)
        for m in msgs:
            if isinstance(m, dict):
                kinds[_kind(m) or "Other"] += 1
        out.sources.append(SourceInfo(label=_label(kinds), masters=len(msgs), kinds=dict(sorted(kinds.items()))))
        for m in msgs:
            _take(m, out, groups, raw_ledgers, taken)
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

    for name, m in raw_ledgers:
        group = _text(m.get("parent"))
        reg = _last(m.get("ledgstregdetails"))
        out.ledgers.append(
            LedgerInfo(
                name=name,
                group=group,
                under=under(group),
                gstin=_valid_gstin(m.get("partygstin")) or _valid_gstin(reg.get("gstin")),
                mailing_name=_text(_last(m.get("ledmailingdetails")).get("mailingname")),
                duty_head=_text(m.get("gstdutyhead")) if _text(m.get("taxtype")) == "GST" else None,
                rate=_ledger_rate(m),
            )
        )
    return out


# ------------------------------------------------------------------------------------------ suggesting
_RATE_IN_NAME = re.compile(r"(?<![\d.])(\d{1,2}(?:\.\d{1,2})?)\s*%")
_INTERSTATE = re.compile(r"inter[\s-]?state|\binter\b|\bigst\b|outside|out of state|central", re.I)
_EXEMPT = re.compile(r"exempt|nil[\s-]?rated|non[\s-]?gst|\bnil\b", re.I)
_INPUT = re.compile(r"\binput\b|\bitc\b|purchase|receivable", re.I)
_OUTPUT = re.compile(r"\boutput\b|sales|payable", re.I)
_ROUND = re.compile(r"round", re.I)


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
        for led in m.ledgers:
            if led.under != group:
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
        "units": len(m.units),
        "voucher_types": len(m.voucher_types),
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
    }


def missing_masters(required: dict[str, list[str]], known: dict[str, list[str]]) -> dict[str, list[str]]:
    """Masters an export needs that are not in the imported Tally masters. Tally compares names without case."""
    out: dict[str, list[str]] = {}
    for kind, names in required.items():
        have = {n.casefold() for n in known.get(kind, [])}
        miss = [n for n in names if n.casefold() not in have]
        if miss:
            out[kind] = miss
    return out
