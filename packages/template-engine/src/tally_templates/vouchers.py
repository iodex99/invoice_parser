"""Accounting vouchers built from reviewed invoices, ready for a Tally template.

A ``Voucher`` is template-neutral: balanced ledger entries (positive amounts with Dr/Cr), optional stock-item
allocations under the sales/purchase ledgers, party details, references and bill allocation. ``build_voucher``
turns an ``ExtractedInvoice`` plus a ``Classification`` and the company's ``LedgerMapping`` into a voucher, or
reports exactly why it cannot (missing ledger, unknown GST rate, entries that do not balance). It never invents
numbers: every amount comes from the reviewed document, and the only arithmetic is splitting printed totals
across rate-wise ledgers and checking that debits equal credits.
"""

from __future__ import annotations

from collections import OrderedDict
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import date as Date  # the Voucher dataclass has a field named "date"
from decimal import ROUND_HALF_UP, Decimal
from typing import Literal, NamedTuple

from invoice_engine.classify import Classification, VoucherCategory
from invoice_engine.gstin import STATE_CODES
from invoice_engine.models import ExtractedInvoice, LineItem, Party
from pydantic import BaseModel, field_validator
from pydantic import Field as PField

DrCr = Literal["Dr", "Cr"]
Q2 = Decimal("0.01")
ZERO = Decimal(0)


# ------------------------------------------------------------------------------------------ model
@dataclass
class ItemAllocation:
    stock_item: str
    quantity: Decimal
    unit: str
    rate: Decimal  # net of any line discount, so quantity x rate gives the amount
    amount: Decimal
    discount: Decimal = ZERO  # as printed (an amount or a percentage); kept for reference, not written
    godown: str | None = None
    hsn: str | None = None  # as on the invoice, for creating the stock item in Tally when it is new
    gst_rate: Decimal | None = None


@dataclass
class TdsBill:
    """TDS deducted on one expense ledger of a bill: Tally's TDS bill allocation on the TDS duty ledger."""

    nature: str
    party_ledger: str
    expense_ledger: str
    assessable: Decimal
    payable: Decimal


@dataclass
class LedgerEntry:
    ledger: str
    amount: Decimal  # always positive
    dr_cr: DrCr
    role: str  # party | sales_ledger | purchase_ledger | expense | tax | charges | discount | round_off | tds
    items: list[ItemAllocation] = field(default_factory=list)
    tds_nature: str | None = None  # an expense entry TDS was deducted on: its nature of payment (assessable = amount)
    tds_bills: list[TdsBill] = field(default_factory=list)  # a TDS duty entry: what it was deducted on
    tax_head: str | None = None  # a GST entry: cgst, sgst, utgst, igst or cess


@dataclass
class PartyDetails:
    mailing_name: str | None = None
    address_lines: list[str] = field(default_factory=list)
    pincode: str | None = None
    state: str | None = None
    country: str = "India"
    gstin: str | None = None
    registration_type: str = "Regular"  # Regular | Unregistered/Consumer | Composition ...
    place_of_supply: str | None = None


@dataclass
class Voucher:
    category: VoucherCategory
    voucher_type_name: str
    date: Date
    number: str | None
    change_mode: str  # Item Invoice | Accounting Invoice
    entries: list[LedgerEntry]
    party: PartyDetails
    reference_no: str | None = None
    reference_date: Date | None = None
    narration: str | None = None
    bill_name: str | None = None  # New Ref bill allocation on the party ledger when set
    original_invoice_no: str | None = None
    original_invoice_date: Date | None = None
    supplier_note_no: str | None = None
    supplier_note_date: Date | None = None
    note_reason: str | None = None
    einvoice_ack_no: str | None = None
    einvoice_ack_date: Date | None = None
    einvoice_irn: str | None = None
    eway_bill_no: str | None = None
    order_no: str | None = None
    order_date: Date | None = None
    reverse_charge: bool = False  # the recipient pays the GST (written as "Applicable for Reverse Charge: Yes")
    source_ref: str | None = None  # document id in the local database, for traceability

    @property
    def party_entry(self) -> LedgerEntry:
        return self.entries[0]

    def totals(self) -> tuple[Decimal, Decimal]:
        dr = sum((e.amount for e in self.entries if e.dr_cr == "Dr"), ZERO)
        cr = sum((e.amount for e in self.entries if e.dr_cr == "Cr"), ZERO)
        return dr, cr

    @property
    def balanced(self) -> bool:
        dr, cr = self.totals()
        return dr == cr

    def ledgers_used(self) -> set[str]:
        return {e.ledger for e in self.entries}

    def stock_items_used(self) -> set[tuple[str, str]]:
        return {(a.stock_item, a.unit) for e in self.entries for a in e.items}


@dataclass
class BuildIssue:
    code: str
    message: str
    severity: Literal["error", "warning"] = "error"
    lines: tuple[int, ...] = ()  # the item lines (their ``index``) it is about, when it is about some


@dataclass
class BuildResult:
    voucher: Voucher | None
    issues: list[BuildIssue] = field(default_factory=list)
    # what decided the ledger of a purchase bill: this bill's own choice, the supplier's, the line's SAC, or nothing
    # (the purchase ledger)
    ledger_from: Literal["bill", "supplier", "sac"] | None = None

    @property
    def ok(self) -> bool:
        return self.voucher is not None and not any(i.severity == "error" for i in self.issues)


# ------------------------------------------------------------------------------------------ mapping
class TdsNature(BaseModel):
    """A TDS nature of payment as the client's Tally keeps it: its TDS Rate master and the TDS ledger credited."""

    ledger: str
    section: str | None = None
    rate: Decimal  # with PAN
    other_rate: Decimal | None = None  # Tally's second rate; when it differs, the deductee type decides
    no_pan_rate: Decimal | None = None
    limit: Decimal | None = None  # TDS applies above this amount


class TdsParty(BaseModel):
    """A party whose ledger has TDS applicable in Tally."""

    deductee: str | None = None  # e.g. "Firm - Resident"
    has_pan: bool = False


PURCHASE_LEDGER = "*"  # instead of an expense ledger's name: the bill goes to the purchase ledger


class LedgerMapping(BaseModel):
    """Per-company ledger names as they exist in the client's TallyPrime company.

    Name templates may use {rate} (full GST rate, e.g. 18) and {half} (CGST/SGST rate, e.g. 9). Explicit
    per-rate overrides win over templates. Interstate sales/purchase use the keys ``sales_interstate`` and
    ``purchase_interstate`` (``sales_interstate:18``); a ``sales`` override applies to them only when
    ``sales_ledger_interstate`` is null (one ledger for local and interstate). Every name written to the workbook is listed in the export README so
    the firm can confirm the masters exist before importing.
    """

    sales_ledger: str = "Sales @{rate}%"
    sales_ledger_interstate: str | None = "Interstate Sales @{rate}%"
    sales_ledger_exempt: str = "Sales Exempt"
    sales_ledger_export: str | None = None  # zero-rated sales to a buyer outside India (e.g. under LUT)
    purchase_ledger: str = "Purchase @{rate}%"
    purchase_ledger_interstate: str | None = "Interstate Purchase @{rate}%"
    purchase_ledger_exempt: str = "Purchase Exempt"
    output_cgst: str = "Output CGST @{half}%"
    output_sgst: str = "Output SGST @{half}%"
    output_utgst: str = "Output UTGST @{half}%"
    output_igst: str = "Output IGST @{rate}%"
    output_cess: str = "Output Cess"
    input_cgst: str = "Input CGST @{half}%"
    input_sgst: str = "Input SGST @{half}%"
    input_utgst: str = "Input UTGST @{half}%"
    input_igst: str = "Input IGST @{rate}%"
    input_cess: str = "Input Cess"
    freight_ledger: str = "Freight Charges"
    packing_ledger: str = "Packing Charges"
    other_charges_ledger: str = "Other Charges"
    round_off_ledger: str = "Round Off"
    # a purchase line whose SAC is here goes to that expense ledger (e.g. 998221 -> "Professional Fees")
    purchase_ledger_by_sac: dict[str, str] = PField(default_factory=dict)
    # every purchase bill of this party goes to this ledger (party ledger -> expense ledger, or "*" for the purchase
    # ledger): how the firm books the supplier in Tally, or what a reviewer chose for it. Beats the SAC.
    purchase_ledger_by_party: dict[str, str] = PField(default_factory=dict)
    # TDS on purchase bills, from the client's Tally: the expense ledger's nature of payment, the nature's rate and
    # TDS ledger, and the parties with TDS applicable. Off unless set.
    deduct_tds: bool = False
    tds_natures: dict[str, TdsNature] = PField(default_factory=dict)
    tds_nature_by_ledger: dict[str, str] = PField(default_factory=dict)
    tds_parties: dict[str, TdsParty] = PField(default_factory=dict)
    # party ledgers Tally keeps in a foreign currency (ledger -> currency): the template cannot carry those amounts
    foreign_currency_ledgers: dict[str, str] = PField(default_factory=dict)
    # the godown every stock line is placed in. Written always, so one file suits every company: Tally needs it
    # with several godowns, and every company has its primary godown "Main Location" unless it was renamed
    godown: str = "Main Location"
    godown_by_party: dict[str, str] = PField(default_factory=dict)  # suppliers whose goods always go elsewhere
    overrides: dict[str, str] = PField(default_factory=dict)  # e.g. {"sales:18": "Local Sales 18%"}
    party_ledger_by_gstin: dict[str, str] = PField(default_factory=dict)
    party_ledger_by_name: dict[str, str] = PField(default_factory=dict)
    use_inventory: bool = False
    stock_item_by_description: dict[str, str] = PField(default_factory=dict)
    unit_aliases: dict[str, str] = PField(default_factory=lambda: {"NOS": "Nos", "PCS": "Pcs", "KGS": "Kgs"})
    voucher_type_names: dict[str, str] = PField(
        default_factory=lambda: {
            "sales": "Sales",
            "purchase": "Purchase",
            "credit_note": "Credit Note",
            "debit_note": "Debit Note",
        }
    )
    bill_by_bill: bool = True
    # stock items Tally keeps in batches: their lines carry no batch, so the export warns
    batch_items: list[str] = PField(default_factory=list)
    narration_template: str = "{doc_label} {number} dated {date}"

    @field_validator("godown", mode="before")
    @classmethod
    def _godown(cls, v: object) -> object:
        return "Main Location" if v is None or (isinstance(v, str) and not v.strip()) else v


def rupees(amount: Decimal) -> str:
    """An amount as Indian accountants write it: ₹3,00,192.00, and whole rupees without paise."""
    whole, _, paise = f"{abs(amount):.2f}".partition(".")
    head, tail = whole[:-3], whole[-3:]
    while head:
        head, tail = head[:-2], f"{head[-2:]},{tail}"
    return f"{'-' if amount < 0 else ''}₹{tail}{'' if paise == '00' else '.' + paise}"


def name_key(name: str) -> str:
    """Names are compared as Tally does: without case, and with spacing evened out."""
    return " ".join(name.split()).casefold()


def fmt_rate(r: Decimal) -> str:
    r = r.normalize()
    s = f"{r:f}"
    return s.rstrip("0").rstrip(".") if "." in s else s


def _name(mapping: LedgerMapping, key: str, template: str, rate: Decimal | None) -> str:
    if rate is not None:
        o = mapping.overrides.get(f"{key}:{fmt_rate(rate)}")
        if o:
            return o
    o = mapping.overrides.get(key)
    if o:
        return o
    if rate is None:
        return template.replace("@{rate}%", "").replace("@{half}%", "").strip()
    return template.format(rate=fmt_rate(rate), half=fmt_rate(rate / 2))


# ------------------------------------------------------------------------------------------ builder
_STANDARD_RATES = [Decimal(x) for x in ("0", "0.1", "0.25", "1.5", "3", "5", "6", "12", "18", "28", "40")]


def _q(d: Decimal) -> Decimal:
    return d.quantize(Q2, ROUND_HALF_UP)


def _snap_rate(r: Decimal) -> Decimal | None:
    best = min(_STANDARD_RATES, key=lambda s: abs(s - r))
    return best if abs(best - r) <= Decimal("0.15") else None


def _summary_rates(inv: ExtractedInvoice, interstate: bool) -> dict[str, Decimal]:
    """The GST rate of each HSN/SAC from the bill's own HSN-wise tax summary, for lines printed without a rate. A row
    counts only where its taxable value is what the bill's lines of that HSN add up to, and its tax is a standard
    rate of it; an HSN listed twice (two rates) is left out."""
    lines: dict[str, Decimal] = {}
    for it in inv.active_items:
        h = (it.hsn_sac.effective or "").replace(" ", "")
        if h and it.taxable_value.effective is not None:
            lines[h] = lines.get(h, ZERO) + Decimal(it.taxable_value.effective)
    seen: dict[str, int] = {}
    out: dict[str, Decimal] = {}
    for row in inv.tax_summary:
        h = (row.hsn_sac or "").replace(" ", "")
        seen[h] = seen.get(h, 0) + 1
        taxable = row.taxable_value
        if not h or h not in lines or taxable is None or taxable <= 0 or abs(lines[h] - taxable) > Decimal("0.05"):
            continue
        tax = (row.igst or ZERO) if interstate else (row.cgst or ZERO) + (row.sgst or ZERO)
        r = _snap_rate(Decimal(tax) * 100 / Decimal(taxable)) if tax else None
        if r is not None:
            out[h] = r
    return {h: r for h, r in out.items() if seen[h] == 1}


def _line_rate(it: LineItem, interstate: bool) -> Decimal | None:
    if it.gst_rate.effective is not None:
        return _snap_rate(Decimal(it.gst_rate.effective))
    taxable = it.taxable_value.effective
    if not taxable:
        return None
    tax = (it.igst.effective or ZERO) if interstate else (it.cgst.effective or ZERO) + (it.sgst.effective or ZERO)
    if not tax and interstate is False and it.utgst.effective:
        tax = (it.cgst.effective or ZERO) + it.utgst.effective
    if not tax:
        return None
    return _snap_rate(Decimal(tax) * 100 / Decimal(taxable))


def _party_details(p: Party, inv: ExtractedInvoice) -> PartyDetails:
    g = p.gstin.effective
    # Tally wants the state's name; the page may print "29-Karnataka" or "Karnataka (29)"
    code = inv.document.place_of_supply_code.effective
    pos = STATE_CODES.get(code or "") or inv.document.place_of_supply.effective or p.state.effective
    return PartyDetails(
        mailing_name=p.legal_name.effective,
        address_lines=[a for a in p.address_lines if a][:5],
        pincode=p.pincode.effective,
        state=p.state.effective,
        country=p.country.effective or "India",
        gstin=g,
        registration_type="Regular" if g else "Unregistered/Consumer",
        place_of_supply=pos,
    )


def party_ledger(p: Party, mapping: LedgerMapping) -> str | None:
    g = p.gstin.effective
    if g and g in mapping.party_ledger_by_gstin:
        return mapping.party_ledger_by_gstin[g]
    name = p.legal_name.effective
    return (lookup(mapping.party_ledger_by_name, name) or name) if name else None


def lookup(names: Mapping[str, str], name: str) -> str | None:
    """The entry for a name: exactly as written, else as Tally compares names (no case, even spacing)."""
    if name in names:
        return names[name]
    key = name_key(name)
    return next((v for k, v in names.items() if name_key(k) == key), None)


class TallyItem(NamedTuple):
    """A stock item as the client's Tally has it."""

    name: str
    unit: str | None = None


def build_voucher(
    inv: ExtractedInvoice,
    cls: Classification,
    mapping: LedgerMapping,
    *,
    company_state_code: str | None = None,
    source_ref: str | None = None,
    book_ledger: str | None = None,
    tally_items: Mapping[str, TallyItem] | None = None,
) -> BuildResult:
    """``book_ledger``: the expense ledger a reviewer chose for this one bill (``PURCHASE_LEDGER`` for the purchase
    ledger). ``tally_items``: the stock items in the client's Tally by ``name_key``, when its masters were read."""
    issues: list[BuildIssue] = []
    if cls.category is None or cls.counterparty is None:
        return BuildResult(None, [BuildIssue("not_classified", cls.reason or "The voucher type is not decided.")])
    cat = cls.category
    outward = cat in (VoucherCategory.SALES, VoucherCategory.CREDIT_NOTE)  # company is the supplier
    reverse = cat in (VoucherCategory.CREDIT_NOTE, VoucherCategory.DEBIT_NOTE)  # mirror of sales / purchase
    t = inv.totals
    d = inv.document

    inv_date = d.invoice_date.effective
    grand = t.grand_total.effective
    if inv_date is None:
        issues.append(BuildIssue("missing_date", "Invoice date is missing."))
    if grand is None or grand <= 0:
        issues.append(BuildIssue("missing_total", "Invoice total is missing."))
    party_name = party_ledger(cls.counterparty, mapping)
    if not party_name:
        issues.append(BuildIssue("missing_party", "Party name is missing, so no party ledger can be chosen."))
    if issues:
        return BuildResult(None, issues)
    assert inv_date is not None and grand is not None and party_name is not None
    currency = mapping.foreign_currency_ledgers.get(party_name)
    if currency:
        return BuildResult(
            None,
            [
                BuildIssue(
                    "foreign_currency_party",
                    f"The party ledger “{party_name}” is kept in {currency} in Tally. The import template has no "
                    "currency or exchange-rate column, so this voucher is left out; enter it in Tally.",
                )
            ],
        )

    igst_total = Decimal(t.igst.effective or 0)
    cgst_total = Decimal(t.cgst.effective or 0)
    sgst_total = Decimal(t.sgst.effective or 0)
    utgst_total = Decimal(t.utgst.effective or 0)
    cess_total = Decimal(t.cess.effective or 0)
    interstate = igst_total > 0 and cgst_total == 0
    if igst_total > 0 and (cgst_total > 0 or sgst_total > 0 or utgst_total > 0):
        return BuildResult(None, [BuildIssue("mixed_tax", "IGST and CGST/SGST both present; review the tax split.")])

    # ---- base (taxable) amounts per rate, and per expense ledger for purchase lines mapped by SAC
    base_by_rate: OrderedDict[Decimal, Decimal] = OrderedDict()
    base_by: OrderedDict[tuple[Decimal, str | None], Decimal] = OrderedDict()
    items_by: dict[tuple[Decimal, str | None], list[LineItem]] = {}
    tax_total = igst_total if interstate else cgst_total + sgst_total + utgst_total
    charges = [
        ("freight", Decimal(t.freight.effective or 0), mapping.freight_ledger),
        ("packing", Decimal(t.packing.effective or 0), mapping.packing_ledger),
        ("other", Decimal(t.other_charges.effective or 0), mapping.other_charges_ledger),
    ]
    charges_total = sum((c[1] for c in charges), ZERO)
    # a purchase bill's ledger: chosen for this bill, else for its supplier, else (line by line) by SAC
    whole_bill: str | None = None
    ledger_from: Literal["bill", "supplier", "sac"] | None = None
    if not outward:
        by_party = lookup(mapping.purchase_ledger_by_party, party_name)
        whole_bill = book_ledger or by_party
        ledger_from = "bill" if book_ledger else "supplier" if by_party else None

    def expense_of(it: LineItem | None) -> str | None:
        nonlocal ledger_from
        if whole_bill:
            return None if whole_bill == PURCHASE_LEDGER else whole_bill
        if outward or it is None:
            return None
        found = mapping.purchase_ledger_by_sac.get((it.hsn_sac.effective or "").replace(" ", ""))
        if found:
            ledger_from = "sac"
        return found

    usable_items = [it for it in inv.active_items if it.taxable_value.effective is not None]
    unknown_rate_items: list[int] = []
    if usable_items:
        from_summary = _summary_rates(inv, interstate) if inv.tax_summary else {}
        for it in usable_items:
            r = _line_rate(it, interstate)
            if r is None:
                r = from_summary.get((it.hsn_sac.effective or "").replace(" ", ""))
            if r is None:
                if tax_total == 0:
                    r = Decimal(0)
                else:
                    single = _single_rate(t.taxable_amount.effective, charges_total, tax_total)
                    if single is None:
                        unknown_rate_items.append(it.index)
                        continue
                    r = single
            expense = expense_of(it)
            amount = Decimal(it.taxable_value.effective)  # type: ignore[arg-type]
            base_by_rate[r] = base_by_rate.get(r, ZERO) + amount
            base_by[(r, expense)] = base_by.get((r, expense), ZERO) + amount
            items_by.setdefault((r, expense), []).append(it)
    else:
        taxable = t.taxable_amount.effective
        if taxable is None:
            return BuildResult(
                None, [BuildIssue("missing_taxable", "Neither line items nor a taxable total were found.")]
            )
        r = _single_rate(taxable, charges_total, tax_total) if tax_total else Decimal(0)
        if r is None:
            return BuildResult(
                None, [BuildIssue("unknown_rate", "The GST rate could not be determined from the totals.")]
            )
        base_by_rate[r] = Decimal(taxable)
        base_by[(r, expense_of(None))] = Decimal(taxable)
    if unknown_rate_items:
        listed = ", ".join(str(i) for i in unknown_rate_items[:10]) + ("..." if len(unknown_rate_items) > 10 else "")
        issues.append(
            BuildIssue(
                "unknown_rate",
                f"The invoice mixes GST rates but does not print the rate of item(s) {listed}. "
                "Enter the GST rate for these items in review.",
                lines=tuple(unknown_rate_items),
            )
        )
    if issues:
        return BuildResult(None, issues)

    # printed taxable total is authoritative; item sums must agree (validation already flagged differences)
    printed_taxable = t.taxable_amount.effective
    if printed_taxable is not None and abs(sum(base_by_rate.values()) - Decimal(printed_taxable)) > Decimal("0.05"):
        return BuildResult(
            None,
            [
                BuildIssue(
                    "taxable_mismatch",
                    f"Line items add up to {sum(base_by_rate.values())} but the taxable total is {printed_taxable}.",
                )
            ],
        )

    # ---- tax per rate: split printed tax totals in proportion to the rate-wise tax implied by the bases
    tax_split = _split_tax(base_by_rate, charges_total, tax_total)

    # ---- entries
    def side(normal: DrCr) -> DrCr:
        """Dr/Cr for a non-party entry: sales-side credits; mirrored for notes; flipped for purchases."""
        s = normal if outward else ("Dr" if normal == "Cr" else "Cr")
        if reverse:
            s = "Dr" if s == "Cr" else "Cr"
        return s

    party_side: DrCr = "Cr" if side("Cr") == "Dr" else "Dr"
    entries: list[LedgerEntry] = [LedgerEntry(party_name, _q(Decimal(grand)), party_side, "party")]
    key = "sales" if outward else "purchase"
    export = outward and _is_export(cls.counterparty, inv)
    for (r, expense), base in base_by.items():
        role = f"{key}_ledger"
        if expense:
            name, role = expense, "expense"
        elif r == 0 and export and mapping.sales_ledger_export:
            name = mapping.sales_ledger_export
        elif r == 0:
            name = _name(
                mapping,
                f"{key}_exempt",
                mapping.sales_ledger_exempt if outward else mapping.purchase_ledger_exempt,
                None,
            )
        else:
            tmpl = mapping.sales_ledger if outward else mapping.purchase_ledger
            inter_tmpl = mapping.sales_ledger_interstate if outward else mapping.purchase_ledger_interstate
            if interstate and inter_tmpl:
                name = _name(mapping, f"{key}_interstate", inter_tmpl, r)
            else:
                name = _name(mapping, key, tmpl, r)
        entry = LedgerEntry(name, _q(base), side("Cr"), role)
        if mapping.use_inventory and not expense:
            godown = lookup(mapping.godown_by_party, party_name) or mapping.godown
            allocs, why = _allocations(items_by.get((r, expense), []), mapping, godown, tally_items, issues)
            if why:
                issues.append(BuildIssue("inventory_incomplete", why, "warning"))
            entry.items = allocs
        entries.append(entry)
    if any(i.code == "inventory_incomplete" for i in issues):
        for e in entries:  # all-or-nothing: never mix item and non-item sales/purchase ledgers in one voucher
            e.items = []
    if cat == VoucherCategory.PURCHASE and ledger_from is None:
        services = [it for (_, e), its in items_by.items() if e is None for it in its if _is_service(it)]
        if services:
            issues.append(
                BuildIssue(
                    "service_in_purchases",
                    "This looks like a bill for a service, but it goes to the purchase ledger. Choose the expense "
                    "ledger for this supplier in review if it belongs elsewhere.",
                    "warning",
                )
            )
    batch = {n.casefold() for n in mapping.batch_items}
    in_batches = sorted({a.stock_item for e in entries for a in e.items if a.stock_item.casefold() in batch})
    if in_batches:
        issues.append(
            BuildIssue(
                "batch_item",
                f"{', '.join(f'“{n}”' for n in in_batches)} kept in batches in Tally; the line has no batch, so "
                "Tally may hold the voucher until one is given.",
                "warning",
            )
        )
    for _, amount, ledger in charges:
        if amount:
            entries.append(LedgerEntry(ledger, _q(amount), side("Cr"), "charges"))
    prefix = "output" if outward else "input"
    for r, tax in tax_split.items():
        if not tax:
            continue
        if interstate:
            entries.append(
                LedgerEntry(
                    _name(mapping, f"{prefix}_igst", getattr(mapping, f"{prefix}_igst"), r),
                    tax,
                    side("Cr"),
                    "tax",
                    tax_head="igst",
                )
            )
        else:
            # CGST and the state/UT share are printed totals; keep them exactly
            share_c, share_s = _split_halves(tax, r, cgst_total, sgst_total + utgst_total, tax_total)
            s_key = "utgst" if utgst_total > 0 else "sgst"
            entries.append(
                LedgerEntry(
                    _name(mapping, f"{prefix}_cgst", getattr(mapping, f"{prefix}_cgst"), r),
                    share_c,
                    side("Cr"),
                    "tax",
                    tax_head="cgst",
                )
            )
            entries.append(
                LedgerEntry(
                    _name(mapping, f"{prefix}_{s_key}", getattr(mapping, f"{prefix}_{s_key}"), r),
                    share_s,
                    side("Cr"),
                    "tax",
                    tax_head=s_key,
                )
            )
    if cess_total:
        entries.append(
            LedgerEntry(
                _name(mapping, f"{prefix}_cess", getattr(mapping, f"{prefix}_cess"), None),
                _q(cess_total),
                side("Cr"),
                "tax",
                tax_head="cess",
            )
        )

    # ---- round off: whatever makes the printed grand total, if within the printed/derived round-off
    dr = sum((e.amount for e in entries if e.dr_cr == "Dr"), ZERO)
    cr = sum((e.amount for e in entries if e.dr_cr == "Cr"), ZERO)
    gap = dr - cr  # positive: more debit than credit
    if gap:
        ro = t.round_off.effective
        if ro is None or abs(abs(Decimal(ro)) - abs(gap)) > Decimal("0.01") or abs(gap) > Decimal("1.00"):
            return BuildResult(
                None,
                [
                    BuildIssue(
                        "unbalanced",
                        f"Debits and credits differ by {abs(gap)} and this is not explained by a round-off line.",
                    )
                ],
            )
        entries.append(LedgerEntry(mapping.round_off_ledger, abs(gap), "Cr" if gap > 0 else "Dr", "round_off"))

    tds_note = None
    if mapping.deduct_tds and cat == VoucherCategory.PURCHASE:
        tds_entries, tds_issues, tds_note = _tds(entries, party_name, mapping)
        issues.extend(tds_issues)
        for e in tds_entries:
            entries[0].amount -= e.amount  # the party is owed the bill less the tax deducted
            entries.append(e)
    entries = [e for e in entries if e.amount != 0 or e.role == "party"]
    vt = mapping.voucher_type_names.get(cat.value, cat.value.replace("_", " ").title())
    number = d.invoice_number.effective
    doc_label = {
        "sales": "Invoice",
        "purchase": "Supplier invoice",
        "credit_note": "Credit note",
        "debit_note": "Note",
    }[cat.value]
    v = Voucher(
        category=cat,
        voucher_type_name=vt,
        date=inv_date,
        # Tally tells vouchers apart by type, date and number; a purchase takes the supplier's number (Tally's own
        # numbering replaces it where the voucher type numbers automatically)
        number=number,
        change_mode="Item Invoice" if any(e.items for e in entries) else "Accounting Invoice",
        entries=entries,
        party=_party_details(cls.counterparty, inv),
        reference_no=None if outward else number,
        reference_date=None if outward else inv_date,
        narration=mapping.narration_template.format(
            doc_label=doc_label, number=number or "", date=inv_date.strftime("%d-%m-%Y")
        )
        + (f"; {tds_note}" if tds_note else ""),
        bill_name=(number or None) if mapping.bill_by_bill else None,
        original_invoice_no=d.original_invoice_number.effective,
        original_invoice_date=d.original_invoice_date.effective,
        note_reason=d.note_reason.effective,
        einvoice_ack_no=d.ack_number.effective,
        einvoice_ack_date=d.ack_date.effective,
        einvoice_irn=d.irn.effective,
        eway_bill_no=d.eway_bill_number.effective,
        order_no=d.po_number.effective,
        order_date=d.po_date.effective,
        reverse_charge=bool(d.reverse_charge.effective),
        source_ref=source_ref,
    )
    if cat == VoucherCategory.DEBIT_NOTE and cls.perspective is not None and cls.perspective.value == "buyer":
        v.supplier_note_no, v.supplier_note_date = number, inv_date
        v.reference_no, v.reference_date = number, inv_date
    if not v.balanced:  # cannot happen after the round-off step; kept as a hard guard
        dr2, cr2 = v.totals()
        return BuildResult(None, [BuildIssue("unbalanced", f"Voucher does not balance: Dr {dr2} vs Cr {cr2}.")])
    if company_state_code and v.party.gstin and interstate == (v.party.gstin[:2] == company_state_code):
        issues.append(
            BuildIssue(
                "tax_type_vs_state", "IGST/CGST choice does not match the party's state; please check.", "warning"
            )
        )
    return BuildResult(v, issues, ledger_from)


def _is_service(it: LineItem) -> bool:
    return (it.hsn_sac.effective or "").replace(" ", "").startswith("99")


_INDIA = {"india", "in", "ind", "bharat"}


def _is_export(p: Party, inv: ExtractedInvoice) -> bool:
    """The buyer is outside India: a country other than India, or place of supply 96 (other country)."""
    country = (p.country.effective or "").strip().casefold()
    return (bool(country) and country not in _INDIA) or inv.document.place_of_supply_code.effective == "96"


def _tds(
    entries: list[LedgerEntry], party_ledger: str, mapping: LedgerMapping
) -> tuple[list[LedgerEntry], list[BuildIssue], str | None]:
    """TDS on a purchase bill, as the client's Tally masters define it.

    Deducted only when the party has TDS applicable and an expense ledger on the bill carries a nature of payment
    with a TDS ledger and one rate that fits. The amount is the rate on the expense amount (GST excluded), rounded
    to the rupee. Where the masters leave a choice (two rates by deductee type, no rate without PAN) or the bill is
    within the nature's limit, nothing is deducted and a warning says why, so the reviewer decides in Tally."""
    party = mapping.tds_parties.get(party_ledger)
    if party is None:
        return [], [], None
    by_nature: OrderedDict[str, Decimal] = OrderedDict()
    expenses: dict[str, list[LedgerEntry]] = {}
    for e in entries[1:]:
        nature = mapping.tds_nature_by_ledger.get(e.ledger)
        if nature and e.role in ("expense", "purchase_ledger"):
            by_nature[nature] = by_nature.get(nature, ZERO) + e.amount
            expenses.setdefault(nature, []).append(e)
    out: list[LedgerEntry] = []
    issues: list[BuildIssue] = []
    notes: list[str] = []
    for nature, base in by_nature.items():
        n = mapping.tds_natures.get(nature)
        if n is None:
            issues.append(BuildIssue("tds_not_set", f"No TDS ledger for “{nature}”; TDS was not deducted.", "warning"))
            continue
        if not party.has_pan:
            rate = n.no_pan_rate
        elif n.other_rate is None or n.other_rate == n.rate:
            rate = n.rate
        else:
            rate = None
        if rate is None:
            issues.append(
                BuildIssue(
                    "tds_rate_unclear",
                    f"The TDS rate for “{nature}” depends on the deductee type; TDS was not deducted. Enter it in Tally.",
                    "warning",
                )
            )
            continue
        if n.limit is not None and base <= n.limit:
            issues.append(
                BuildIssue(
                    "tds_within_limit",
                    f"TDS not deducted: {rupees(base)} is within the {rupees(n.limit)} limit for “{nature}”. If this party's payments "
                    "for the year cross it, deduct TDS in Tally.",
                    "warning",
                )
            )
            continue
        amount = (base * rate / 100).quantize(Decimal(1), ROUND_HALF_UP)
        if amount <= 0:
            continue
        party_side = entries[0].dr_cr
        bills = []
        left = amount
        for i, e in enumerate(expenses[nature]):
            e.tds_nature = nature
            share = (
                left if i == len(expenses[nature]) - 1 else (e.amount * rate / 100).quantize(Decimal(1), ROUND_HALF_UP)
            )
            left -= share
            bills.append(TdsBill(nature, party_ledger, e.ledger, e.amount, _q(share)))
        out.append(LedgerEntry(n.ledger, _q(amount), party_side, "tds", tds_bills=bills))
        section = f" u/s {n.section}" if n.section else ""
        notes.append(f"TDS{section} @{fmt_rate(rate)}% on {_q(base)}")
    return out, issues, "; ".join(notes) or None


def _single_rate(taxable: Decimal | None, charges: Decimal, tax_total: Decimal) -> Decimal | None:
    if not taxable:
        return None
    return _snap_rate(Decimal(tax_total) * 100 / (Decimal(taxable) + charges))


def _split_tax(
    base_by_rate: OrderedDict[Decimal, Decimal], charges: Decimal, tax_total: Decimal
) -> dict[Decimal, Decimal]:
    """Split the printed tax total across rates. Charges are taxed at the highest rate present (GST rule for
    composite supplies' ancillary charges); any rounding remainder goes to the largest bucket."""
    if not base_by_rate or tax_total == 0:
        return dict.fromkeys(base_by_rate, ZERO)
    bases = dict(base_by_rate)
    top = max(bases)
    bases[top] = bases[top] + charges
    implied = {r: b * r / 100 for r, b in bases.items()}
    total_implied = sum(implied.values(), ZERO)
    if total_implied == 0:
        return {top: _q(tax_total)}
    split = {r: _q(tax_total * v / total_implied) for r, v in implied.items()}
    diff = _q(tax_total) - sum(split.values(), ZERO)
    if diff:
        biggest = max(split, key=lambda k: split[k])
        split[biggest] += diff
    return split


def _split_halves(
    tax: Decimal, rate: Decimal, cgst_total: Decimal, state_total: Decimal, all_total: Decimal
) -> tuple[Decimal, Decimal]:
    """Split one rate's intra-state tax into CGST and SGST/UTGST following the printed totals' proportion."""
    if all_total == 0:
        return ZERO, ZERO
    c = _q(tax * cgst_total / all_total)
    return c, _q(tax - c)


def _allocations(
    items: list[LineItem],
    mapping: LedgerMapping,
    godown: str,
    tally_items: Mapping[str, TallyItem] | None,
    issues: list[BuildIssue],
) -> tuple[list[ItemAllocation], str | None]:
    out: list[ItemAllocation] = []
    for it in items:
        desc = it.description.effective
        qty = it.quantity.effective
        rate = it.rate.effective
        amount = it.taxable_value.effective
        if not desc or qty is None or rate is None or amount is None:
            return [], f"Item {it.index} lacks a description, quantity or rate; exported without inventory."
        name = lookup(mapping.stock_item_by_description, desc) or " ".join(desc.split())
        known = tally_items.get(name_key(name)) if tally_items else None
        if known is None and tally_items is not None and _is_service(it):
            return [], f"Item {it.index} is a service, not a stock item in Tally; exported without inventory."
        unit_raw = (it.uom.effective or "").upper().strip(".")
        unit = mapping.unit_aliases.get(unit_raw, it.uom.effective or "")
        if known is not None:
            name = known.name  # spelled as in Tally
            if known.unit and unit and name_key(unit) != name_key(known.unit):
                issues.append(
                    BuildIssue(
                        "unit_differs",
                        f"Item {it.index}: the invoice counts “{name}” in {unit}, Tally in {known.unit}. The quantity "
                        "is exported as printed, in Tally's unit; check it.",
                        "warning",
                    )
                )
            unit = known.unit or unit
        unit = unit or "Nos"
        qty_d, rate_d, amount_d = Decimal(qty), Decimal(rate), _q(Decimal(amount))
        if qty_d and abs(qty_d * rate_d - amount_d) > Q2:
            # a line discount: Tally does not take one from the template's discount column, so the rate is net
            rate_d = _q(amount_d / qty_d)
        gst = it.gst_rate.effective
        out.append(
            ItemAllocation(
                name,
                qty_d,
                unit,
                rate_d,
                amount_d,
                Decimal(it.discount.effective or 0),
                godown,
                hsn=(it.hsn_sac.effective or "").replace(" ", "") or None,
                gst_rate=_snap_rate(Decimal(gst)) if gst is not None else None,
            )
        )
    return out, None
