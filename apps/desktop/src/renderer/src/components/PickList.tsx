import { useId, useState, type ReactNode } from 'react';
import { matches, type Named } from '../lib/access';

/** A list of ticks (people for a company, companies for a person), with a find box once it gets long. */
export function PickList({
  label,
  items,
  selected,
  onChange,
  hint,
  emptyText,
  disabled,
}: {
  label: string;
  items: Named[];
  selected: string[];
  onChange: (ids: string[]) => void;
  hint?: ReactNode;
  emptyText: string;
  disabled?: boolean;
}): ReactNode {
  const id = useId();
  const [typed, setTyped] = useState('');
  const shown = items.filter((x) => matches(x.name, typed));
  const chosen = new Set(selected);
  const toggle = (x: string, on: boolean): void => {
    const next = new Set(chosen);
    if (on) next.add(x);
    else next.delete(x);
    // keep the list's order, so saving the same ticks twice sends the same thing
    onChange(items.filter((i) => next.has(i.id)).map((i) => i.id));
  };
  return (
    <fieldset className="pick-list" disabled={disabled} aria-describedby={hint ? `${id}-hint` : undefined}>
      <legend className="label">
        {label} {items.length ? <span className="muted small">({chosen.size} of {items.length})</span> : null}
      </legend>
      {hint ? (
        <div id={`${id}-hint`} className="hint">
          {hint}
        </div>
      ) : null}
      {items.length > 8 ? (
        <input
          className="input pick-list-find"
          type="search"
          placeholder="Find…"
          aria-label={`Find in ${label}`}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
      ) : null}
      {items.length ? (
        <div className="pick-list-items">
          {shown.map((x) => (
            <label key={x.id} className="check">
              <input type="checkbox" checked={chosen.has(x.id)} onChange={(e) => toggle(x.id, e.target.checked)} />{' '}
              {x.name}
            </label>
          ))}
          {!shown.length ? <div className="muted small">Nothing matches “{typed}”.</div> : null}
        </div>
      ) : (
        <div className="muted small">{emptyText}</div>
      )}
    </fieldset>
  );
}
