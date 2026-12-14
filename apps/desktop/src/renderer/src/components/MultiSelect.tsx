import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { matches, type Named } from '../lib/access';
import { Icon } from './Icon';

const CHIPS_SHOWN = 6;

/** A dropdown of ticks: choose any number of items (companies for a person), with a find box, all and none. */
export function MultiSelect({
  label,
  items,
  selected,
  onChange,
  placeholder = 'Choose…',
  noun = 'items',
  hint,
  emptyText,
  disabled,
}: {
  label: string;
  items: Named[];
  selected: string[];
  onChange: (ids: string[]) => void;
  placeholder?: string;
  /** What the items are, for "All 12 companies". */
  noun?: string;
  hint?: ReactNode;
  emptyText: string;
  disabled?: boolean;
}): ReactNode {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const find = useRef<HTMLInputElement>(null);
  const chosen = new Set(selected);
  const picked = items.filter((i) => chosen.has(i.id));
  const shown = items.filter((x) => matches(x.name, typed));
  // keep the list's order, so saving the same choice twice sends the same thing
  const set = (ids: Set<string>): void => onChange(items.filter((i) => ids.has(i.id)).map((i) => i.id));
  const toggle = (x: string, on: boolean): void => {
    const next = new Set(chosen);
    if (on) next.add(x);
    else next.delete(x);
    set(next);
  };

  useEffect(() => {
    if (!open) return undefined;
    find.current?.focus();
    const away = (e: MouseEvent): void => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  const close = (): void => {
    setOpen(false);
    setTyped('');
    trigger.current?.focus();
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Escape') {
      e.stopPropagation(); // close the list, not the dialog it is in
      close();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const ticks = Array.from(box.current?.querySelectorAll<HTMLInputElement>('.ms-list input') ?? []);
    if (!ticks.length) return;
    e.preventDefault();
    const at = ticks.indexOf(document.activeElement as HTMLInputElement);
    const next = e.key === 'ArrowDown' ? Math.min(at + 1, ticks.length - 1) : at <= 0 ? -1 : at - 1;
    if (next < 0) find.current?.focus();
    else ticks[next]?.focus();
  };

  const summary = !items.length
    ? emptyText
    : !picked.length
      ? placeholder
      : picked.length === items.length
        ? `All ${items.length} ${noun}`
        : `${picked.length} of ${items.length} chosen`;

  return (
    <div className="form-row ms" ref={box} onKeyDown={onKey}>
      <span className="label" id={`${id}-label`}>
        {label}
      </span>
      <button
        ref={trigger}
        type="button"
        className={`input ms-trigger${picked.length ? '' : ' ms-empty'}`}
        aria-haspopup="true"
        aria-expanded={open}
        aria-labelledby={`${id}-label ${id}-summary`}
        aria-describedby={hint ? `${id}-hint` : undefined}
        disabled={disabled || !items.length}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <span id={`${id}-summary`} className="ms-summary">
          {summary}
        </span>
        <Icon name="chevronDown" size={16} />
      </button>
      {open ? (
        <div className="ms-pop" role="group" aria-label={label}>
          <input
            ref={find}
            className="input ms-find"
            type="search"
            placeholder="Find…"
            aria-label={`Find in ${label}`}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
          />
          <div className="ms-bulk">
            <button type="button" className="link" onClick={() => set(new Set([...chosen, ...shown.map((x) => x.id)]))}>
              {typed ? `Choose these ${shown.length}` : `Choose all ${items.length}`}
            </button>
            <button
              type="button"
              className="link"
              disabled={!picked.length}
              onClick={() => {
                const gone = new Set(shown.map((x) => x.id));
                set(new Set(selected.filter((x) => !gone.has(x))));
              }}
            >
              {typed ? 'Clear these' : 'Clear'}
            </button>
            <span className="muted small">{picked.length} chosen</span>
          </div>
          <div className="ms-list">
            {shown.map((x) => (
              <label key={x.id} className={`check ms-item${chosen.has(x.id) ? ' on' : ''}`}>
                <input type="checkbox" checked={chosen.has(x.id)} onChange={(e) => toggle(x.id, e.target.checked)} />{' '}
                {x.name}
              </label>
            ))}
            {!shown.length ? <div className="muted small ms-none">Nothing matches “{typed}”.</div> : null}
          </div>
          <div className="ms-foot">
            <button type="button" className="btn btn-primary btn-sm" onClick={close}>
              Done
            </button>
          </div>
        </div>
      ) : null}
      {picked.length ? (
        <div className="ms-chips">
          {picked.slice(0, CHIPS_SHOWN).map((x) => (
            <span key={x.id} className="ms-chip">
              {x.name}
              <button
                type="button"
                aria-label={`Remove ${x.name}`}
                title={`Remove ${x.name}`}
                disabled={disabled}
                onClick={() => toggle(x.id, false)}
              >
                <Icon name="x" size={12} />
              </button>
            </span>
          ))}
          {picked.length > CHIPS_SHOWN ? (
            <button type="button" className="link small" disabled={disabled} onClick={() => setOpen(true)}>
              and {picked.length - CHIPS_SHOWN} more
            </button>
          ) : null}
        </div>
      ) : null}
      {hint ? (
        <div id={`${id}-hint`} className="hint">
          {hint}
        </div>
      ) : null}
    </div>
  );
}
