/** Pieces shared by the filter forms above the admin lists. The forms are plain GET forms: no JavaScript needed. */
import Link from "next/link";
import type { Option, Params } from "@/lib/list-filters";

export function Choice<T extends string>({
  name,
  label,
  value,
  options,
}: {
  name: string;
  label: string;
  value: string;
  options: readonly Option<T>[];
}) {
  return (
    <label>
      {label}
      <select name={name} defaultValue={value}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Search({ name = "q", value, label = "Search", placeholder }: { name?: string; value: string; label?: string; placeholder?: string }) {
  return (
    <label className="grow">
      {label}
      <input name={name} type="search" defaultValue={value} placeholder={placeholder} maxLength={100} />
    </label>
  );
}

export function DateRange({ from, to, fromName = "from", toName = "to" }: { from: string; to: string; fromName?: string; toName?: string }) {
  return (
    <>
      <label>
        From
        <input name={fromName} type="date" defaultValue={from} />
      </label>
      <label>
        To
        <input name={toName} type="date" defaultValue={to} />
      </label>
    </>
  );
}

/** Hidden copies of another form's parameters, so applying one form on a page keeps the other's filters. */
export function Keep({ sp, keys }: { sp: Params; keys: readonly string[] }) {
  return (
    <>
      {keys.map((k) => {
        const v = sp[k];
        const s = Array.isArray(v) ? v[0] : v;
        return s ? <input key={k} type="hidden" name={k} value={s} /> : null;
      })}
    </>
  );
}

export function Apply() {
  return (
    <button type="submit" className="secondary">
      Apply
    </button>
  );
}

/**
 * "Showing 3 of 12 · Clear filters". `total` is the size of the whole list; `cap` is how many rows the page loads,
 * so a list cut at the cap says so.
 */
export function Shown({ shown, total, cap, filtered, clearHref }: { shown: number; total: number; cap?: number; filtered: boolean; clearHref: string }) {
  const capped = cap !== undefined && shown >= cap;
  return (
    <div className="list-shown muted">
      {filtered ? `Showing ${shown}${capped ? "+" : ""} of ${total}` : capped ? `Showing the first ${shown} of ${total}` : `${total} in all`}
      {capped ? <> (narrow the filters to see the rest)</> : null}
      {filtered ? (
        <>
          {" · "}
          <Link href={clearHref}>Clear filters</Link>
        </>
      ) : null}
    </div>
  );
}
