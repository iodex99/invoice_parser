/**
 * The bar above a list: a search box, tabs for the few kinds worth a click, and one Filters button for everything
 * else (including the sort order). Short lists show nothing at all.
 */
import { useEffect, useId, useRef, useState, type ReactNode, type Ref } from 'react';
import { shownTabs, showTools, type Tab } from '../lib/listTools';
import { Icon } from './Icon';

/** One choice in the Filters panel. */
export function PickFilter<T extends string>({
  label,
  value,
  options,
  onChange,
  title,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
  title?: string;
}): ReactNode {
  return (
    <label className="lt-pick">
      <span>{label}</span>
      <select className="input" value={value} title={title} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The sort order, always last in the panel. A heading clicked in the table may give an order not in the list. */
export function PickSort<T extends string>({
  value,
  options,
  onChange,
}: {
  value: string;
  options: readonly { value: T; label: string }[];
  onChange: (v: string) => void;
}): ReactNode {
  const known = options.some((o) => o.value === value);
  return (
    <PickFilter<string>
      label="Sort by"
      value={value}
      options={known ? options : [{ value, label: 'Column order' }, ...options]}
      onChange={onChange}
    />
  );
}

export function ListTools<T extends string = never>({
  search,
  tabs,
  filters,
  on,
  total,
  shown,
  filtered,
  filteredBy,
  onClear,
  always,
}: {
  search?: {
    label: string;
    placeholder: string;
    value: string;
    onChange: (q: string) => void;
    inputRef?: Ref<HTMLInputElement>;
  };
  tabs?: { label: string; value: T; options: readonly Tab<T>[]; onChange: (v: T) => void };
  /** What the Filters button opens. */
  filters?: ReactNode;
  /** How many of those are in use. */
  on?: number;
  total: number;
  /** How many the filters leave; left out when the list does not say. */
  shown?: number;
  filtered: boolean;
  /** Named when the list cannot say how many are left out. */
  filteredBy?: string;
  onClear: () => void;
  /** Shown however short the list is. */
  always?: boolean;
}): ReactNode {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent): void => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', outside);
    return () => window.removeEventListener('mousedown', outside);
  }, [open]);
  if (!always && !showTools(total, filtered)) return null;
  const visible = tabs ? shownTabs(tabs.options, tabs.value) : [];
  return (
    <div className="lt">
      {visible.length ? (
        <div className="lt-tabs" role="group" aria-label={tabs!.label}>
          {visible.map((t) => (
            <button
              key={t.value}
              type="button"
              className={`lt-tab${t.value === tabs!.value ? ' lt-on' : ''}`}
              aria-pressed={t.value === tabs!.value}
              title={t.title}
              onClick={() => tabs!.onChange(t.value)}
            >
              {t.label}
              <span className="lt-n">{t.n}</span>
            </button>
          ))}
        </div>
      ) : null}
      <div className="lt-side">
        {search ? (
          <div className="lt-search">
            <Icon name="search" size={16} />
            <label htmlFor={`${id}-q`} className="sr-only">
              {search.label}
            </label>
            <input
              id={`${id}-q`}
              ref={search.inputRef}
              className="input"
              type="search"
              placeholder={search.placeholder}
              value={search.value}
              maxLength={100}
              onChange={(e) => search.onChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') search.onChange('');
              }}
            />
          </div>
        ) : null}
        {filters ? (
          <div
            className="lt-filters"
            ref={box}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && open) {
                e.stopPropagation();
                setOpen(false);
                box.current?.querySelector('button')?.focus();
              }
            }}
          >
            <button
              type="button"
              className={`btn btn-secondary lt-btn${on ? ' lt-btn-on' : ''}`}
              aria-expanded={open}
              aria-controls={open ? `${id}-f` : undefined}
              onClick={() => setOpen((o) => !o)}
            >
              <Icon name="filter" size={15} /> Filters
              {on ? <span className="lt-count">{on}</span> : null}
            </button>
            {open ? (
              <div className="lt-panel" id={`${id}-f`} role="group" aria-label="Filters">
                {filters}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      {filtered ? (
        <div className="lt-status small muted" role="status">
          {shown === undefined ? `Filtered by ${filteredBy ?? 'your choices'}` : `Showing ${shown} of ${total}`}
          {' · '}
          <button type="button" className="link" onClick={onClear}>
            Clear
          </button>
        </div>
      ) : null}
    </div>
  );
}
