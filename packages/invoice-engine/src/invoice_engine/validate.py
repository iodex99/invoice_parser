"""Accounting validation and reconciliation of an extracted invoice.

Principles:
* Extracted values are never altered to force reconciliation.
* Values computed here are marked ``Method.DERIVED`` so reviewers can tell them from printed values.
* Rounding differences within configurable tolerances are distinguished from real discrepancies.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, timedelta
from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal

from . import gstin
from .models import DocumentType, ExtractedInvoice, Field, FieldStatus, Issue, LineItem, Method

ZERO = Decimal("0")


@dataclass
class ValidationConfig:
    line_tolerance: Decimal = Decimal("0.05")  # per-line arithmetic (qty x rate etc.)
    tax_tolerance: Decimal = Decimal("0.10")  # tax amount vs taxable x rate, per line / per head
    sum_tolerance: Decimal = Decimal("0.50")  # sums of lines vs printed totals
    grand_total_tolerance: Decimal = Decimal("1.00")  # max implied round-off
    max_invoice_age_days: int = 8 * 366
    future_date_grace_days: int = 1
    require_buyer_gstin_for_b2b: bool = False
    standard_gst_rates: tuple[Decimal, ...] = tuple(
        Decimal(x) for x in ("0", "0.1", "0.25", "1", "1.5", "3", "5", "6", "7.5", "12", "18", "28", "40")
    )


def _v(f: Field[Decimal]) -> Decimal | None:
    return f.effective


def _close(a: Decimal, b: Decimal, tol: Decimal) -> bool:
    return abs(a - b) <= tol


def _tax_on_charges(gap: Decimal, charges: Decimal, rates: set[Decimal], head: str, tol: Decimal) -> bool:
    """A total tax head above the sum of its lines by exactly the GST on freight, packing or other charges, taxed at
    one of the invoice's own line rates (charges follow the rate of the supply they belong to)."""
    if charges <= 0 or gap <= 0 or head == "cess":
        return False
    share = Decimal(2) if head in ("cgst", "sgst") else Decimal(1)
    return any(_close(gap, (charges * r / 100 / share).quantize(Decimal("0.01")), tol) for r in rates if r > 0)


def _rates_explain_tax(
    lines: list[tuple[Decimal, Decimal]], taxable: Decimal | None, charges: Decimal, tax: Decimal, tol: Decimal
) -> tuple[bool, Decimal]:
    """Whether the lines' own GST rates give the tax the invoice charges, and what they give.

    Freight or packing may be taxed too (at a line's rate), and a discount on the whole bill takes the same share off
    every line.
    """
    expected = sum((tv * rate / 100 for tv, rate in lines), ZERO)
    total = sum((tv for tv, _ in lines), ZERO)
    bases = [expected]
    if taxable is not None and total > 0 and taxable != total:
        bases.append(expected * taxable / total)
    on_charges = {ZERO, *(charges * rate / 100 for _, rate in lines)}
    return any(_close(b + c, tax, tol) for b in bases for c in on_charges), expected.quantize(Decimal("0.01"))


def _words_agree(words: Decimal, total: Decimal) -> bool:
    """The amount in words states the total exactly, or states it rounded to whole rupees (either way round).

    Two whole-rupee amounts (or two amounts with paise) must be equal: a one-rupee difference between them is a
    misread digit, not rounding.
    """
    if words == total:
        return True
    whole = [x for x in (words, total) if x == x.to_integral_value()]
    if len(whole) != 1:
        return False
    other = total if whole[0] is words else words
    return other.to_integral_value(ROUND_FLOOR) <= whole[0] <= other.to_integral_value(ROUND_CEILING)


def _read_by_ocr(it: LineItem) -> bool:
    return any(
        f.evidence is not None and f.evidence.method == Method.OCR for f in (it.quantity, it.rate, it.taxable_value)
    )


def _derive(f: Field[Decimal], value: Decimal, rule: str) -> Field[Decimal]:
    out: Field[Decimal] = Field.found(value, None, Method.DERIVED, rule=rule)
    out.messages.append("Computed from other values on the invoice; not printed on the document.")
    return out if f.effective is None else f


def validate_invoice(inv: ExtractedInvoice, cfg: ValidationConfig | None = None, *, today: date | None = None) -> None:
    cfg = cfg or ValidationConfig()
    today = today or date.today()
    issues: list[Issue] = []
    d = inv.document
    t = inv.totals
    dtype = d.document_type.effective or DocumentType.UNKNOWN

    # ------------------------------------------------------------------ mandatory and format checks
    def require(field: Field, name: str, label: str, severity: str = "error") -> None:  # type: ignore[type-arg]
        if field.effective in (None, ""):
            field.status = FieldStatus.MISSING
            issues.append(
                Issue(code="missing_field", severity=severity, message=f"{label} was not found.", fields=[name])
            )

    if dtype.is_voucher_candidate:
        require(d.invoice_number, "document.invoice_number", "Invoice number")
        require(d.invoice_date, "document.invoice_date", "Invoice date")
        require(t.grand_total, "totals.grand_total", "Invoice total")
        require(inv.supplier.legal_name, "supplier.legal_name", "Supplier name", "warning")
        require(inv.buyer.legal_name, "buyer.legal_name", "Buyer name", "warning")
        if dtype in (DocumentType.TAX_INVOICE, DocumentType.CREDIT_NOTE, DocumentType.DEBIT_NOTE):
            if d.reverse_charge.effective and inv.supplier.gstin.effective in (None, ""):
                # under reverse charge an unregistered supplier (a transporter, an advocate) is normal: review it,
                # but do not block the bill
                inv.supplier.gstin.status = FieldStatus.MISSING
                issues.append(
                    Issue(
                        code="missing_field",
                        severity="warning",
                        message="Supplier GSTIN was not found. Reverse charge applies, so the supplier may be "
                        "unregistered; confirm it.",
                        fields=["supplier.gstin"],
                    )
                )
            else:
                require(inv.supplier.gstin, "supplier.gstin", "Supplier GSTIN")
        if cfg.require_buyer_gstin_for_b2b:
            require(inv.buyer.gstin, "buyer.gstin", "Buyer GSTIN", "warning")
    if dtype in (DocumentType.CREDIT_NOTE, DocumentType.DEBIT_NOTE) and not d.original_invoice_number.effective:
        issues.append(
            Issue(
                code="note_without_original",
                severity="warning",
                message="Credit/debit note does not show the original invoice number.",
                fields=["document.original_invoice_number"],
            )
        )

    for key, party in (("supplier", inv.supplier), ("buyer", inv.buyer)):
        g = party.gstin.effective
        if g:
            chk = gstin.validate(g)
            if not chk.valid:
                party.gstin.status = FieldStatus.INVALID
                issues.append(
                    Issue(
                        code="invalid_gstin",
                        severity="error",
                        message=f"{key.title()} GSTIN {g}: {chk.reason}.",
                        fields=[f"{key}.gstin"],
                    )
                )
            elif party.pan.effective and chk.pan and party.pan.effective != chk.pan:
                issues.append(
                    Issue(
                        code="pan_gstin_mismatch",
                        severity="warning",
                        message=f"{key.title()} PAN {party.pan.effective} does not match the PAN inside GSTIN {g}.",
                        fields=[f"{key}.pan", f"{key}.gstin"],
                    )
                )
    if inv.supplier.gstin.effective and inv.supplier.gstin.effective == inv.buyer.gstin.effective:
        issues.append(
            Issue(
                code="same_gstin_both_parties",
                severity="error",
                message="Supplier and buyer have the same GSTIN; party detection is probably wrong.",
                fields=["supplier.gstin", "buyer.gstin"],
            )
        )

    inv_date = d.invoice_date.effective
    if inv_date:
        if inv_date > today + timedelta(days=cfg.future_date_grace_days):
            d.invoice_date.status = FieldStatus.INVALID
            issues.append(
                Issue(
                    code="future_date",
                    severity="error",
                    message=f"Invoice date {inv_date:%d-%m-%Y} is in the future.",
                    fields=["document.invoice_date"],
                )
            )
        elif (today - inv_date).days > cfg.max_invoice_age_days:
            issues.append(
                Issue(
                    code="old_invoice",
                    severity="warning",
                    message=f"Invoice date {inv_date:%d-%m-%Y} is unusually old.",
                    fields=["document.invoice_date"],
                )
            )
        due = d.due_date.effective
        if due and due < inv_date:
            issues.append(
                Issue(
                    code="due_before_invoice",
                    severity="warning",
                    message="Due date is before the invoice date.",
                    fields=["document.due_date"],
                )
            )
    irn = d.irn.effective
    if irn and (len(irn) != 64 or any(c not in "0123456789abcdefABCDEF" for c in irn)):
        d.irn.status = FieldStatus.INVALID
        issues.append(
            Issue(
                code="invalid_irn",
                severity="warning",
                message="IRN is not a 64-character hash.",
                fields=["document.irn"],
            )
        )

    # UTGST is charged only with CGST, inside one union territory. An invoice between two states whose only tax
    # head OCR read as "UGST"/"UTGST" had "IGST" misread; the amount is kept and moved, never changed.
    ut, sup_code = inv.totals.utgst, inv.supplier.state_code.effective
    pos_code = d.place_of_supply_code.effective or inv.buyer.state_code.effective
    if (
        ut.effective is not None
        and ut.evidence is not None
        and ut.evidence.method == Method.OCR
        and all(getattr(inv.totals, n).effective is None for n in ("cgst", "sgst", "igst"))
        and sup_code
        and pos_code
        and sup_code != pos_code
    ):
        moved = ut.model_copy(deep=True)
        moved.status = FieldStatus.UNCERTAIN
        moved.messages.append("Read as UGST, but UTGST is never charged between two states: taken as IGST.")
        inv.totals.igst, inv.totals.utgst = moved, Field()

    # ------------------------------------------------------------------ line arithmetic
    line_taxable_sum = ZERO
    line_cgst = line_sgst = line_igst = line_cess = ZERO
    line_rates: set[Decimal] = set()
    items = inv.active_items
    lines_complete = bool(items)
    for line_no, it in enumerate(inv.items):
        if it.removed:
            continue
        q, r, disc = _v(it.quantity), _v(it.rate), _v(it.discount) or ZERO
        tv = _v(it.taxable_value)
        ref = f"items.{line_no}"  # the same path the review screen and edits use (position in the list)
        if q is not None and r is not None:
            gross = q * r
            if tv is None:
                it.taxable_value = _derive(
                    it.taxable_value, (gross - disc).quantize(Decimal("0.01")), "qty x rate - discount"
                )
                if it.taxable_value.is_derived and _read_by_ocr(it):
                    # the amount column was unreadable; a misread quantity or rate gives a plausible wrong amount
                    it.taxable_value.status = FieldStatus.UNCERTAIN
                    it.taxable_value.messages.append(
                        "Quantity and rate were read by OCR; check the amount on the page."
                    )
                tv = it.taxable_value.effective
            elif not _close(gross - disc, tv, cfg.line_tolerance) and not _close(gross, tv, cfg.line_tolerance):
                # a discount percentage column is common: accept qty x rate x (1 - disc%) when it fits
                pct_ok = disc and disc < 100 and _close(gross * (1 - disc / 100), tv, cfg.line_tolerance)
                if not pct_ok:
                    it.taxable_value.status = FieldStatus.CONFLICT
                    issues.append(
                        Issue(
                            code="line_amount_mismatch",
                            severity="error",
                            message=f"Line {it.index}: quantity x rate ({gross:.2f}) does not match amount {tv:.2f}.",
                            fields=[f"{ref}.quantity", f"{ref}.rate", f"{ref}.taxable_value"],
                            expected=f"{gross - disc:.2f}",
                            actual=f"{tv:.2f}",
                        )
                    )
        if tv is None:
            lines_complete = False
            continue
        line_taxable_sum += tv
        rate = _v(it.gst_rate)
        if rate is not None:
            line_rates.add(rate)
        if rate is not None and rate not in cfg.standard_gst_rates:
            it.gst_rate.status = FieldStatus.UNCERTAIN
            issues.append(
                Issue(
                    code="unusual_gst_rate",
                    severity="warning",
                    message=f"Line {it.index}: GST rate {rate}% is not a standard rate.",
                    fields=[f"{ref}.gst_rate"],
                )
            )
        c, s, i_, ce = _v(it.cgst), _v(it.sgst), _v(it.igst), _v(it.cess)
        line_cgst += c or ZERO
        line_sgst += s or ZERO
        line_igst += i_ or ZERO
        line_cess += ce or ZERO
        if rate is None and tv > 0 and (c is not None or i_ is not None):
            # no rate printed on the line: the rate its own tax shows, for the charges check below only
            line_tax = (i_ or ZERO) + (c or ZERO) + (s if s is not None else c or ZERO)
            line_rates.update(
                r for r in cfg.standard_gst_rates if r > 0 and _close(tv * r / 100, line_tax, cfg.tax_tolerance)
            )
        if rate is not None:
            expected_tax = (tv * rate / 100).quantize(Decimal("0.01"))
            actual = (c or ZERO) + (s or ZERO) + (i_ or ZERO)
            if (c is not None or i_ is not None) and not _close(actual, expected_tax, cfg.tax_tolerance):
                issues.append(
                    Issue(
                        code="line_tax_mismatch",
                        severity="warning",
                        message=f"Line {it.index}: tax {actual:.2f} differs from {rate}% of {tv:.2f} ({expected_tax:.2f}).",
                        fields=[f"{ref}.gst_rate", f"{ref}.cgst", f"{ref}.igst"],
                        expected=f"{expected_tax:.2f}",
                        actual=f"{actual:.2f}",
                    )
                )

    # ------------------------------------------------------------------ totals
    if items and lines_complete:
        charges = sum(((_v(x) or ZERO) for x in (t.freight, t.packing, t.other_charges)), ZERO)
        if (
            t.taxable_amount.effective is None
            and t.subtotal.effective is not None
            and _close(t.subtotal.effective, line_taxable_sum, cfg.sum_tolerance)
        ):
            t.taxable_amount = _derive(t.taxable_amount, t.subtotal.effective, "subtotal")
        sub = t.subtotal.effective
        if (
            t.taxable_amount.effective is None
            and sub is not None
            and not _close(sub, line_taxable_sum, cfg.sum_tolerance)
        ):
            # The printed sub-total and the lines read disagree, so one of them is misread: neither is taken as the
            # taxable value.
            issues.append(
                Issue(
                    code="subtotal_sum_mismatch",
                    severity="error",
                    message=f"Sum of line amounts {line_taxable_sum:.2f} does not match the sub-total {sub:.2f}.",
                    fields=["totals.subtotal"],
                    expected=f"{line_taxable_sum:.2f}",
                    actual=f"{sub:.2f}",
                )
            )
        elif t.taxable_amount.effective is None:
            t.taxable_amount = _derive(t.taxable_amount, line_taxable_sum, "sum of line taxable values")
            if any(_read_by_ocr(it) for it in items):
                # nothing printed confirms a sum of OCR'd lines: one misread digit changes it
                t.taxable_amount.status = FieldStatus.UNCERTAIN
                t.taxable_amount.messages.append("Sum of lines read by OCR; check it against the page.")
        elif not _close(t.taxable_amount.effective, line_taxable_sum, cfg.sum_tolerance) and not _close(
            # printed taxable may include freight; checked again in the grand total equation
            t.taxable_amount.effective,
            line_taxable_sum + charges,
            cfg.sum_tolerance,
        ):
            t.taxable_amount.status = FieldStatus.CONFLICT
            issues.append(
                Issue(
                    code="taxable_sum_mismatch",
                    severity="error",
                    message=f"Sum of line amounts {line_taxable_sum:.2f} does not match taxable total {t.taxable_amount.effective:.2f}.",
                    fields=["totals.taxable_amount"],
                    expected=f"{line_taxable_sum:.2f}",
                    actual=f"{t.taxable_amount.effective:.2f}",
                )
            )
        for name, line_sum in (("cgst", line_cgst), ("sgst", line_sgst), ("igst", line_igst), ("cess", line_cess)):
            f: Field[Decimal] = getattr(t, name)
            if line_sum and f.effective is None:
                setattr(t, name, _derive(f, line_sum, f"sum of line {name}"))
            elif (
                line_sum
                and f.effective is not None
                and not _close(f.effective, line_sum, cfg.sum_tolerance)
                and not _tax_on_charges(f.effective - line_sum, charges, line_rates, name, cfg.sum_tolerance)
            ):
                issues.append(
                    Issue(
                        code=f"{name}_sum_mismatch",
                        severity="warning",
                        message=f"Sum of line {name.upper()} {line_sum:.2f} differs from total {name.upper()} {f.effective:.2f}.",
                        fields=[f"totals.{name}"],
                    )
                )

    # tax heads consistency
    cg, sg, ug, ig = _v(t.cgst), _v(t.sgst), _v(t.utgst), _v(t.igst)
    # Lines with a rate but no tax of their own: only the invoice's total tax can show a wrong rate (one typed in for
    # every line, say). Each rate has its own ledger, so a wrong one books the right total in the wrong place.
    rated = [(it.taxable_value.effective, it.gst_rate.effective) for it in items]
    lines_rated = [(tv, rate) for tv, rate in rated if tv is not None and rate is not None]
    tax_charged = sum((x or ZERO for x in (cg, sg, ug, ig)), ZERO)
    if tax_charged > 0 and lines_rated and len(lines_rated) == len(items) and not (line_cgst or line_sgst or line_igst):
        charges = sum(((_v(x) or ZERO) for x in (t.freight, t.packing, t.other_charges)), ZERO)
        # paise lost on each line, or a tax rounded to the rupee
        tol = max(cfg.grand_total_tolerance, Decimal("0.01") * len(items))
        agree, expected_tax = _rates_explain_tax(lines_rated, _v(t.taxable_amount), charges, tax_charged, tol)
        if not agree:
            issues.append(
                Issue(
                    code="line_rates_tax_mismatch",
                    severity="warning",
                    message=f"The GST % on the lines gives a tax of {expected_tax:.2f}, but the invoice charges "
                    f"{tax_charged:.2f}. Check the GST % of each line.",
                    fields=[f"items.{n}.gst_rate" for n, it in enumerate(inv.items) if not it.removed],
                    expected=f"{expected_tax:.2f}",
                    actual=f"{tax_charged:.2f}",
                )
            )
    if (cg or sg or ug) and ig:
        issues.append(
            Issue(
                code="mixed_tax_heads",
                severity="error",
                message="Invoice shows both IGST and CGST/SGST; check the tax treatment.",
                fields=["totals.igst", "totals.cgst", "totals.sgst"],
            )
        )
    # The state/UT head that carries the tax: a printed 0.00 SGST must not hide a non-zero CGST (0 is falsy).
    state_head = sg if sg else ug if ug is not None else sg
    if cg is not None and state_head is not None and not _close(cg, state_head, cfg.tax_tolerance):
        # the two halves are always equal, so at least one of them was misread: neither can stand unchecked
        for half in (t.cgst, t.utgst if not sg and ug is not None else t.sgst):
            if half.status == FieldStatus.OK:
                half.status = FieldStatus.UNCERTAIN
                half.messages.append("CGST and SGST/UTGST must be equal; check both against the page.")
        issues.append(
            Issue(
                code="cgst_sgst_unequal",
                severity="warning",
                message=f"CGST {cg} and SGST/UTGST {state_head} differ.",
                fields=["totals.cgst", "totals.sgst"],
            )
        )
    if dtype == DocumentType.BILL_OF_SUPPLY and any(x for x in (cg, sg, ug, ig)):
        issues.append(
            Issue(
                code="tax_on_bill_of_supply",
                severity="warning",
                message="A bill of supply cannot charge GST, but tax amounts were read; check the document type.",
                fields=["document.document_type", "totals.cgst", "totals.sgst", "totals.igst"],
            )
        )
    sup_state = inv.supplier.state_code.effective
    pos = d.place_of_supply_code.effective or inv.buyer.state_code.effective
    if sup_state and pos:
        intra = sup_state == pos
        if intra and ig:
            issues.append(
                Issue(
                    code="igst_on_intrastate",
                    severity="warning",
                    message="Supplier state equals place of supply but IGST is charged. This can be correct (e.g. SEZ, "
                    "export, specific services); please confirm.",
                    fields=["totals.igst"],
                )
            )
        if not intra and (cg or sg) and not ig:
            issues.append(
                Issue(
                    code="cgst_on_interstate",
                    severity="warning",
                    message="Supplier state differs from place of supply but CGST/SGST is charged; please confirm.",
                    fields=["totals.cgst", "totals.sgst"],
                )
            )

    # grand total reconciliation (two hypotheses for charges: outside or inside the taxable value)
    gt = _v(t.grand_total)
    taxable = _v(t.taxable_amount)
    if gt is not None and taxable is not None:
        taxes = sum((x or ZERO) for x in (cg, sg, ug, ig, _v(t.cess)))
        charges = sum(((_v(x) or ZERO) for x in (t.freight, t.packing, t.other_charges)), ZERO)
        tcs = _v(t.tcs) or ZERO
        discount = _v(t.total_discount) or ZERO
        ro = _v(t.round_off)
        # Under reverse charge the recipient pays the GST to the government, so the supplier's total may leave the
        # (printed) tax out. That hypothesis is tried only when the document says reverse charge applies.
        tax_options = (taxes, ZERO) if d.reverse_charge.effective and taxes else (taxes,)
        candidates = []
        for tax_part in tax_options:
            for incl_charges in (False, True):
                for incl_discount in (False, True):
                    base = (
                        taxable
                        + tax_part
                        + tcs
                        + (ZERO if incl_charges else charges)
                        - (discount if incl_discount else ZERO)
                    )
                    candidates.append((base, incl_charges, incl_discount, tax_part != taxes))
        matched = None
        for base, ic, idisc, tax_excluded in candidates:
            implied = gt - base
            if ro is not None and _close(base + ro, gt, Decimal("0.02")):
                matched = (base, ic, idisc, ro, False, tax_excluded)
                break
            if ro is None and abs(implied) <= cfg.grand_total_tolerance:
                matched = (base, ic, idisc, implied, True, tax_excluded)
                break
        if matched is None:
            best = min(candidates, key=lambda c: abs(gt - c[0] - (ro or ZERO)))
            t.grand_total.status = FieldStatus.CONFLICT
            issues.append(
                Issue(
                    code="grand_total_mismatch",
                    severity="error",
                    message=f"Taxable {taxable:.2f} + taxes {taxes:.2f} + charges/TCS/round-off do not add up to total {gt:.2f}.",
                    fields=["totals.grand_total", "totals.taxable_amount"],
                    expected=f"{best[0] + (ro or ZERO):.2f}",
                    actual=f"{gt:.2f}",
                )
            )
        else:
            _, _, _, round_amount, implied_ro, tax_excluded = matched
            if tax_excluded:
                issues.append(
                    Issue(
                        code="reverse_charge_total_excludes_tax",
                        severity="warning",
                        message=f"Reverse charge applies and the total {gt:.2f} leaves out the tax of {taxes:.2f}, "
                        "which the recipient pays. Confirm the reverse-charge treatment.",
                        fields=["document.reverse_charge", "totals.grand_total"],
                    )
                )
            if implied_ro and round_amount != 0:
                t.round_off = _derive(
                    t.round_off, round_amount.quantize(Decimal("0.01")), "grand total - computed total"
                )
                issues.append(
                    Issue(
                        code="implied_round_off",
                        severity="info",
                        message=f"No round-off line was printed; the difference of {round_amount:.2f} is treated as round-off.",
                        fields=["totals.round_off"],
                    )
                )

    words_val = _v(t.amount_in_words_value)
    if words_val is not None and gt is not None and not _words_agree(words_val, gt):
        issues.append(
            Issue(
                code="amount_in_words_mismatch",
                severity="error",
                message=f"Amount in words ({words_val}) does not match the invoice total ({gt}).",
                fields=["totals.amount_in_words", "totals.grand_total"],
            )
        )
    elif words_val is not None and gt == words_val and t.grand_total.status == FieldStatus.UNCERTAIN:
        # independent confirmation of an OCR-uncertain total; words that only round it do not confirm the paise
        t.grand_total.status = FieldStatus.OK
        t.grand_total.messages.append("Confirmed by the amount in words.")

    for name in ("grand_total", "taxable_amount"):
        f2: Field[Decimal] = getattr(t, name)
        if f2.user_value is None and len(set(f2.candidates) - {f2.value}) > 0 and f2.status == FieldStatus.OK:
            f2.status = FieldStatus.CONFLICT
            issues.append(
                Issue(
                    code=f"{name}_conflict",
                    severity="warning",
                    message=f"Several different values were found for {name.replace('_', ' ')}: "
                    f"{', '.join(str(c) for c in [f2.value, *f2.candidates])}.",
                    fields=[f"totals.{name}"],
                )
            )

    # replace previous validation results, keep extraction-time issues
    inv.issues = [i for i in inv.issues if i.code.startswith("extract_")] + issues
