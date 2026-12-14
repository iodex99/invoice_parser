/** "Created" filters shared by the lists: any time, today in India, or the last 7 or 30 days. */
import { todayIso } from './calendar';

export type CreatedFilter = 'any' | 'today' | '7' | '30';

export const CREATED_FILTERS: { value: CreatedFilter; label: string }[] = [
  { value: 'any', label: 'Any time' },
  { value: 'today', label: 'Today' },
  { value: '7', label: 'Last 7 days' },
  { value: '30', label: 'Last 30 days' },
];

const DAY = 86_400_000;

/** Whether ``iso`` falls in the period: "Today" is today in India; the others count back from now. */
export function createdWithin(iso: string, f: CreatedFilter, now: Date): boolean {
  if (f === 'any') return true;
  const at = new Date(iso);
  if (f === 'today') return todayIso(at) === todayIso(now);
  return now.getTime() - at.getTime() <= Number(f) * DAY;
}
