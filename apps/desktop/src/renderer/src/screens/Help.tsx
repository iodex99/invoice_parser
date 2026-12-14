import type { DocumentStatus, FieldStatus, Method } from '@invoice-parser/shared-types';
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, DocStatusBadge, Empty, FieldStatusBadge, Kbd, MethodTag, PageHeader } from '../components/ui';
import {
  boldRuns,
  DEFAULT_GLOSS_FILTER,
  GLOSS_SORTS,
  GLOSS_TOPICS,
  GLOSSARY,
  glossGroups,
  isGlossFiltered,
  topicCounts,
  type GlossEntry,
  type GlossFilter,
  type GlossSort,
  type GlossTopic,
  type GlossTopicId,
} from '../lib/glossary';
import {
  DEFAULT_GUIDE_FILTER,
  filterGuides,
  findGuides,
  GUIDE_SCREEN_LABEL,
  GUIDE_SORTS,
  guideScreens,
  isGuideFiltered,
  type Guide,
  type GuideFilter,
  type GuideScreen,
  type GuideSort,
} from '../lib/guides';
import { useSession } from '../state/session';

function GuideItem({ g, open }: { g: Guide; open: boolean }): ReactNode {
  const { navigate } = useSession();
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (open) ref.current?.scrollIntoView({ block: 'start' });
  }, [open]);
  return (
    <details ref={ref} className="guide" open={open || undefined} id={`guide-${g.id}`}>
      <summary>
        <span className="guide-title">{g.title}</span>
        <span className="small muted">{g.summary}</span>
      </summary>
      <ol className="help-steps">
        {g.steps.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      {g.tip ? <p className="small muted">{g.tip}</p> : null}
      {g.go ? (
        <Button small onClick={() => navigate({ name: g.go!.screen })}>
          {g.go.label}
        </Button>
      ) : null}
    </details>
  );
}

function HowTo({ guide }: { guide?: string }): ReactNode {
  const { can } = useSession();
  const [filter, setFilter] = useState<GuideFilter>(DEFAULT_GUIDE_FILTER);
  const set = (part: Partial<GuideFilter>): void => setFilter((f) => ({ ...f, ...part }));
  const all = findGuides('', can).length;
  const screens = guideScreens(findGuides(filter.q, can));
  const guides = filterGuides(filter, can);
  return (
    <section className="card" aria-labelledby="h-howto">
      <h2 id="h-howto">How to…</h2>
      <div className="queue-tools user-tools">
        <div className="search">
          <label htmlFor="guide-search" className="sr-only">
            Search the how-to guides
          </label>
          <input
            id="guide-search"
            className="input"
            type="search"
            placeholder="Search the guides, e.g. tally masters"
            value={filter.q}
            maxLength={100}
            onChange={(e) => set({ q: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Escape') set({ q: '' });
            }}
          />
        </div>
        <label className="sort">
          <span className="muted small">Screen</span>
          <select className="input" value={filter.screen} onChange={(e) => set({ screen: e.target.value as GuideScreen | '' })}>
            <option value="">Every screen</option>
            {filter.screen && !screens.some(([s]) => s === filter.screen) ? (
              <option value={filter.screen}>{GUIDE_SCREEN_LABEL[filter.screen]} (0)</option>
            ) : null}
            {screens.map(([s, n]) => (
              <option key={s} value={s}>
                {GUIDE_SCREEN_LABEL[s]} ({n})
              </option>
            ))}
          </select>
        </label>
        <label className="sort">
          <span className="muted small">Sort</span>
          <select className="input" value={filter.sort} onChange={(e) => set({ sort: e.target.value as GuideSort })}>
            {GUIDE_SORTS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {isGuideFiltered(filter) ? (
        <p className="muted small" role="status">
          Showing {guides.length} of {all}
          {' · '}
          <button type="button" className="link" onClick={() => setFilter({ ...DEFAULT_GUIDE_FILTER, sort: filter.sort })}>
            Clear filters
          </button>
        </p>
      ) : null}
      {guides.length ? (
        guides.map((g) => <GuideItem key={g.id} g={g} open={g.id === guide} />)
      ) : (
        <p className="small muted">No guide matches. Try fewer words or another screen.</p>
      )}
    </section>
  );
}

function Bold({ text }: { text: string }): ReactNode {
  return boldRuns(text).map(([s, bold], i) => (bold ? <strong key={i}>{s}</strong> : <Fragment key={i}>{s}</Fragment>));
}

/** The note under a topic, shown with it whatever the filters. */
function TopicNote({ id }: { id: GlossTopicId }): ReactNode {
  const { navigate, can } = useSession();
  if (id === 'flow') {
    return (
      <p className="small muted">
        Invoices never leave this server. The app only contacts Off Manual to check the licence
        {can('manage_settings') ? (
          <>
            ; see{' '}
            <button type="button" className="link" onClick={() => navigate({ name: 'privacy' })}>
              Privacy & security
            </button>
          </>
        ) : null}
        .
      </p>
    );
  }
  if (id === 'phone') {
    return (
      <p className="small muted">
        Each code is new, works for one phone only and stops when its time runs out or when you click Done. Photos go
        only to this server over the office network, encrypted. Lay the page flat and avoid shadows and reflections.
        Handwritten bill-book entries are not read reliably. A Firm Admin has to turn phone capture on first.
      </p>
    );
  }
  return null;
}

function TopicEntries({ topic, entries }: { topic: GlossTopic; entries: GlossEntry[] }): ReactNode {
  switch (topic.id) {
    case 'flow':
      return (
        <ol className="help-steps">
          {entries.map((e) => (
            <li key={e.label}>
              <strong>{e.label}.</strong> {e.text}
            </li>
          ))}
        </ol>
      );
    case 'phone':
      return (
        <ol className="help-steps">
          {entries.map((e) => (
            <li key={e.label}>
              <Bold text={e.text} />
            </li>
          ))}
        </ol>
      );
    case 'trouble':
      return (
        <ul className="compact-list">
          {entries.map((e) => (
            <li key={e.label}>
              <strong>{e.label}:</strong> {e.text}
            </li>
          ))}
        </ul>
      );
    default: {
      const text = topic.id === 'terms' || topic.id === 'roles';
      return (
        <dl className={text ? 'gloss gloss-text' : 'gloss'}>
          {entries.map((e) => (
            <div key={e.code ?? e.label}>
              <dt>
                {topic.id === 'doc' ? (
                  <DocStatusBadge status={e.code as DocumentStatus} />
                ) : topic.id === 'field' ? (
                  <FieldStatusBadge status={e.code as FieldStatus} />
                ) : topic.id === 'src' ? (
                  <MethodTag method={e.code as Method} />
                ) : topic.id === 'keys' ? (
                  <Kbd>{e.label}</Kbd>
                ) : (
                  e.label
                )}
              </dt>
              <dd>{e.text}</dd>
            </div>
          ))}
        </dl>
      );
    }
  }
}

function GoodToKnow(): ReactNode {
  const [filter, setFilter] = useState<GlossFilter>(DEFAULT_GLOSS_FILTER);
  const set = (part: Partial<GlossFilter>): void => setFilter((f) => ({ ...f, ...part }));
  const counts = useMemo(() => topicCounts(GLOSSARY, filter.q), [filter.q]);
  const groups = useMemo(() => glossGroups(GLOSSARY, filter), [filter]);
  const shown = groups.reduce((n, g) => n + g.entries.length, 0);
  const filtered = isGlossFiltered(filter);
  const clear = (): void => setFilter({ ...DEFAULT_GLOSS_FILTER, sort: filter.sort });
  return (
    <section className="card" aria-labelledby="h-more">
      <h2 id="h-more">Good to know</h2>
      <div className="queue-tools user-tools">
        <div className="search">
          <label htmlFor="gloss-search" className="sr-only">
            Search the glossary
          </label>
          <input
            id="gloss-search"
            className="input"
            type="search"
            placeholder="Search the glossary, e.g. blocked or learned"
            value={filter.q}
            maxLength={100}
            onChange={(e) => set({ q: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Escape') set({ q: '' });
            }}
          />
        </div>
        <label className="sort">
          <span className="muted small">Sort</span>
          <select className="input" value={filter.sort} onChange={(e) => set({ sort: e.target.value as GlossSort })}>
            {GLOSS_SORTS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="chips user-chips" role="group" aria-label="Topic">
        {[{ id: 'all' as const, chip: 'All' }, ...GLOSS_TOPICS].map((t) => {
          const on = filter.topic === t.id;
          return (
            <button
              key={t.id}
              type="button"
              className={`chip${on ? ' chip-on' : ''}`}
              aria-pressed={on}
              onClick={() => set({ topic: t.id })}
            >
              {t.chip}
              <span className="chip-n">{counts[t.id]}</span>
            </button>
          );
        })}
        {filtered ? (
          <span className="user-shown muted small" role="status">
            Showing {shown} of {GLOSSARY.length}
            {' · '}
            <button type="button" className="link" onClick={clear}>
              Clear filters
            </button>
          </span>
        ) : null}
      </div>
      {groups.length === 0 ? (
        <Empty>
          Nothing in the glossary matches these filters.{' '}
          <button type="button" className="link" onClick={clear}>
            Clear filters
          </button>
        </Empty>
      ) : null}
      {groups.map(({ topic, entries }) => (
        // opened while filtering, so what was found is in view; closed again when the filters are cleared
        <details key={`${topic.id}${filtered ? '-found' : ''}`} className="guide" id={`h-${topic.id}`} open={filtered || undefined}>
          <summary>
            <span className="guide-title">{topic.title}</span>
            {filtered ? <span className="small muted">{entries.length}</span> : null}
          </summary>
          <TopicEntries topic={topic} entries={entries} />
          <TopicNote id={topic.id} />
        </details>
      ))}
    </section>
  );
}

export function HelpScreen({ guide }: { guide?: string }): ReactNode {
  return (
    <div className="help">
      <PageHeader title="Help" sub="Short how-tos, and what the labels mean" />
      <HowTo guide={guide} />
      <GoodToKnow />
    </div>
  );
}
