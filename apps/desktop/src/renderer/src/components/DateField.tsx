/**
 * A date box: type DD-MM-YYYY, or open the calendar beside it and pick a day. The value is the text as shown
 * (DD-MM-YYYY); callers read it with parseUserDate.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { MONTHS, WEEKDAYS, addMonths, monthGrid, spokenDate, todayIso } from '../lib/calendar';
import { formatDate, parseUserDate } from '../lib/format';
import { Icon } from './Icon';

function Calendar({
  selected,
  onPick,
  onClose,
}: {
  selected: string | null;
  onPick: (iso: string) => void;
  onClose: () => void;
}): ReactNode {
  const today = todayIso();
  const start = selected ?? today;
  const [view, setView] = useState({ year: Number(start.slice(0, 4)), month: Number(start.slice(5, 7)) - 1 });
  const [focus, setFocus] = useState(start);
  const grid = useRef<HTMLDivElement>(null);

  useEffect(() => {
    grid.current?.querySelector<HTMLButtonElement>(`[data-iso="${focus}"]`)?.focus();
  }, [focus, view]);

  const move = (days: number): void => {
    const d = new Date(`${focus}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    const iso = d.toISOString().slice(0, 10);
    setFocus(iso);
    setView({ year: d.getUTCFullYear(), month: d.getUTCMonth() });
  };
  const shift = (by: number): void => {
    const next = addMonths(view.year, view.month, by);
    setView(next);
    const day = Math.min(Number(focus.slice(8, 10)), new Date(Date.UTC(next.year, next.month + 1, 0)).getUTCDate());
    setFocus(`${next.year}-${String(next.month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`);
  };

  return (
    <div
      className="calendar"
      role="dialog"
      aria-label="Choose a date"
      onKeyDown={(e) => {
        const keys: Record<string, () => void> = {
          ArrowLeft: () => move(-1),
          ArrowRight: () => move(1),
          ArrowUp: () => move(-7),
          ArrowDown: () => move(7),
          PageUp: () => shift(-1),
          PageDown: () => shift(1),
          Escape: onClose,
        };
        const run = keys[e.key];
        if (run) {
          e.preventDefault();
          e.stopPropagation();
          run();
        }
      }}
    >
      <div className="calendar-head">
        <button type="button" className="icon-btn" aria-label="Previous month" onClick={() => shift(-1)}>
          <Icon name="chevronLeft" size={16} />
        </button>
        <strong aria-live="polite">
          {MONTHS[view.month]} {view.year}
        </strong>
        <button type="button" className="icon-btn" aria-label="Next month" onClick={() => shift(1)}>
          <Icon name="chevronRight" size={16} />
        </button>
      </div>
      <div className="calendar-grid" ref={grid} role="grid">
        <div className="calendar-row" role="row">
          {WEEKDAYS.map((w) => (
            <span key={w} className="calendar-weekday" role="columnheader">
              {w}
            </span>
          ))}
        </div>
        {monthGrid(view.year, view.month).map((week) => (
          <div className="calendar-row" role="row" key={week[0]!.iso}>
            {week.map((d) => (
              <button
                key={d.iso}
                type="button"
                role="gridcell"
                data-iso={d.iso}
                tabIndex={d.iso === focus ? 0 : -1}
                aria-label={spokenDate(d.iso)}
                aria-selected={d.iso === selected}
                className={[
                  'calendar-day',
                  d.inMonth ? '' : 'outside',
                  d.iso === today ? 'today' : '',
                  d.iso === selected ? 'selected' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => onPick(d.iso)}
              >
                {d.day}
              </button>
            ))}
          </div>
        ))}
      </div>
      <div className="calendar-foot">
        <button type="button" className="link" onClick={() => onPick(today)}>
          Today
        </button>
        <button type="button" className="link" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

export function DateField({
  label,
  value,
  onChange,
  hint,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  hint?: string;
}): ReactNode {
  const id = useId();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent): void => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  const close = (): void => {
    setOpen(false);
    button.current?.focus();
  };

  return (
    <div className="form-row date-field" ref={box}>
      <label htmlFor={id} className="label">
        {label}
      </label>
      <div className="date-input">
        <input
          id={id}
          className="input"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="DD-MM-YYYY"
          maxLength={10}
          autoComplete="off"
          inputMode="numeric"
        />
        <button
          ref={button}
          type="button"
          className="icon-btn date-button"
          aria-label={`Choose ${label.toLowerCase()} from a calendar`}
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          <Icon name="calendar" size={16} />
        </button>
      </div>
      {hint ? <div className="hint">{hint}</div> : null}
      {open ? (
        <Calendar
          selected={parseUserDate(value)}
          onPick={(iso) => {
            onChange(formatDate(iso));
            close();
          }}
          onClose={close}
        />
      ) : null}
    </div>
  );
}
