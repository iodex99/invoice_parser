import type { BillKind, ExportChoices, ExportPlan } from '@invoice-parser/shared-types';
import { useId, useState, type ReactNode } from 'react';
import {
  billsIn,
  changedFromUsual,
  goodsIn,
  initialAnswers,
  KIND_LABEL,
  kindsIn,
  missing,
  questions,
  toChoices,
  type Answers,
} from '../lib/exportChoices';
import { formatCount } from '../lib/format';
import { Button, ErrorBox, Modal, Notice } from './ui';

function Option({
  name,
  on,
  label,
  detail,
  usual,
  onPick,
}: {
  name: string;
  on: boolean;
  label: string;
  detail?: string;
  usual?: boolean;
  onPick: () => void;
}): ReactNode {
  return (
    <label className={on ? 'tf-option tf-on' : 'tf-option'}>
      <input type="radio" name={name} checked={on} onChange={onPick} />
      <span>
        {label}
        {usual ? <span className="xc-usual">usual</span> : null}
        {detail ? <span className="tf-detail">{detail}</span> : null}
      </span>
    </label>
  );
}

/**
 * Asked before every export: which bills, and how this client's Tally takes them. Only what matters for the bills
 * chosen is asked; the company's usual answers are chosen, except stock items or amounts only, which the person picks.
 */
export function ExportChoicesDialog({
  plan,
  companyName,
  busy,
  error,
  onCancel,
  onExport,
}: {
  plan: ExportPlan;
  companyName: string;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onExport: (choices: ExportChoices) => void;
}): ReactNode {
  const id = useId();
  const [a, setA] = useState<Answers>(() => initialAnswers(plan));
  const set = (patch: Partial<Answers>): void => setA((x) => ({ ...x, ...patch }));
  const asked = questions(plan, a);
  const blocked = missing(plan, a);
  const changes = changedFromUsual(plan, a);
  const goods = goodsIn(plan, a);
  const count = billsIn(plan, a);
  const toggleKind = (k: BillKind, on: boolean): void =>
    set({ kinds: kindsIn(plan).filter((x) => (x === k ? on : a.kinds.includes(x))) });

  return (
    <Modal
      title="How should these go into Tally?"
      wide
      closable={!busy}
      onClose={onCancel}
      footer={
        <>
          {blocked ? <span className="small muted xc-why">{blocked}</span> : null}
          <Button onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} disabled={!!blocked} onClick={() => onExport(toChoices(plan, a))}>
            Make the Excel file ({formatCount(count)})
          </Button>
        </>
      }
    >
      <p className="small">
        Every client keeps TallyPrime its own way. The answers usual for <strong>{companyName}</strong> are chosen;
        they apply to this export only, unless you tick the box at the end.
      </p>
      {plan.unclassified ? (
        <Notice kind="warning">
          {formatCount(plan.unclassified)} approved invoice(s) have no voucher type decided and are not in this export.
        </Notice>
      ) : null}

      {asked.includes('kinds') ? (
        <fieldset className="tf-q">
          <legend>Which bills?</legend>
          <div className="hint">Bills left out stay approved for a later export.</div>
          <div className="tf-options">
            {kindsIn(plan).map((k) => (
              <label key={k} className={a.kinds.includes(k) ? 'tf-option tf-on' : 'tf-option'}>
                <input type="checkbox" checked={a.kinds.includes(k)} onChange={(e) => toggleKind(k, e.target.checked)} />
                <span>
                  {KIND_LABEL[k]} <span className="tf-detail">{formatCount(plan.bills[k] ?? 0)}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}

      {asked.includes('items') ? (
        <fieldset className="tf-q">
          <legend>
            Goods bills ({formatCount(goods)}): how are they entered in this company’s Tally?
          </legend>
          {plan.with_items.why ? <div className="hint">{plan.with_items.why}</div> : null}
          <div className="tf-options">
            <Option
              name={`${id}-items`}
              on={a.withItems === true}
              usual={plan.tally_read && plan.with_items.usual}
              label="With stock items"
              detail="Item Invoice: item, quantity and rate. Tally’s stock goes up and down."
              onPick={() => set({ withItems: true })}
            />
            <Option
              name={`${id}-items`}
              on={a.withItems === false}
              usual={plan.tally_read && !plan.with_items.usual}
              label="Amounts only"
              detail="Accounting Invoice: ledgers only, for a company that keeps accounts only. Stock is not touched."
              onPick={() => set({ withItems: false })}
            />
          </div>
          {a.withItems === true && plan.with_items.warn_with ? <Notice kind="warning">{plan.with_items.warn_with}</Notice> : null}
          {a.withItems === true && plan.with_items.batch_items ? (
            <div className="hint">
              {formatCount(plan.with_items.batch_items)} of its stock items are kept in batches: Tally asks for the batch
              of those lines.
            </div>
          ) : null}
        </fieldset>
      ) : null}

      {asked.includes('godown') ? (
        <fieldset className="tf-q">
          <legend>Which godown do the goods go to?</legend>
          <div className="hint">Suppliers whose goods always go elsewhere keep their own godown.</div>
          <select className="input" aria-label="Godown" value={a.godown} onChange={(e) => set({ godown: e.target.value })}>
            {plan.godowns.map((g) => (
              <option key={g} value={g}>
                {g}
                {g === plan.godown ? ' (usual)' : ''}
              </option>
            ))}
          </select>
        </fieldset>
      ) : null}

      {asked.includes('bills') ? (
        <fieldset className="tf-q">
          <legend>Party balances</legend>
          <div className="tf-options">
            <Option
              name={`${id}-bills`}
              on={a.billByBill}
              usual={plan.bill_by_bill}
              label="Bill by bill"
              detail="Each invoice is a new bill reference against the party, for outstanding and ageing reports."
              onPick={() => set({ billByBill: true })}
            />
            <Option
              name={`${id}-bills`}
              on={!a.billByBill}
              usual={!plan.bill_by_bill}
              label="On account"
              detail="Only the party’s balance; no bill references."
              onPick={() => set({ billByBill: false })}
            />
          </div>
        </fieldset>
      ) : null}

      {asked.includes('tds') ? (
        <fieldset className="tf-q">
          <legend>TDS on purchase bills</legend>
          <div className="tf-options">
            <Option
              name={`${id}-tds`}
              on={a.deductTds}
              usual={plan.tds.usual}
              label="Deduct where it applies"
              detail="For parties and expense ledgers with TDS in the client’s Tally, at their rates."
              onPick={() => set({ deductTds: true })}
            />
            <Option
              name={`${id}-tds`}
              on={!a.deductTds}
              usual={!plan.tds.usual}
              label="Do not deduct"
              onPick={() => set({ deductTds: false })}
            />
          </div>
        </fieldset>
      ) : null}

      {a.kinds
        .filter((k) => asked.includes(`vtype:${k}`))
        .map((k) => {
          const vt = plan.voucher_types[k]!;
          return (
            <fieldset key={k} className="tf-q">
              <legend>Voucher type for {KIND_LABEL[k].toLowerCase()}</legend>
              <select
                className="input"
                aria-label={`Voucher type for ${KIND_LABEL[k].toLowerCase()}`}
                value={a.voucherTypes[k] ?? vt.usual}
                onChange={(e) => set({ voucherTypes: { ...a.voucherTypes, [k]: e.target.value } })}
              >
                {(vt.options.includes(vt.usual) ? vt.options : [vt.usual, ...vt.options]).map((n) => (
                  <option key={n} value={n}>
                    {n}
                    {n === vt.usual ? ' (usual)' : ''}
                  </option>
                ))}
              </select>
            </fieldset>
          );
        })}

      {!plan.tally_read ? (
        <div className="hint">
          This company’s Tally files were not read, so its godowns, voucher types and TDS are not known. Read them in
          Companies to be asked about those too.
        </div>
      ) : null}

      {changes.length ? (
        <label className="row gap xc-remember">
          <input type="checkbox" checked={a.remember} onChange={(e) => set({ remember: e.target.checked })} />
          <span className="small">
            Make this {companyName}’s usual way ({changes.join(', ')})
          </span>
        </label>
      ) : null}
      <ErrorBox message={error} />
    </Modal>
  );
}
