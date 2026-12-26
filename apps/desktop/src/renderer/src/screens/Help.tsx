import type { DocumentStatus, FieldStatus, Method } from '@invoice-parser/shared-types';
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ListTools, PickFilter } from '../components/ListTools';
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
} from '../lib/guides';
import { countOn } from '../lib/listTools';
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
      <ListTools
        always
        search={{ label: 'Search the how-to guides', placeholder: 'What do you want to do?', value: filter.q, onChange: (q) => set({ q }) }}
        filters={
          <>
            <PickFilter
              label="Screen"
              value={filter.screen}
              options={[
                { value: '' as GuideScreen | '', label: 'Every screen' },
                ...(filter.screen && !screens.some(([x]) => x === filter.screen)
                  ? [{ value: filter.screen, label: `${GUIDE_SCREEN_LABEL[filter.screen]} (0)` }]
                  : []),
                ...screens.map(([x, n]) => ({ value: x, label: `${GUIDE_SCREEN_LABEL[x]} (${n})` })),
              ]}
              onChange={(screen) => set({ screen })}
            />
            <PickFilter label="Sort by" value={filter.sort} options={GUIDE_SORTS} onChange={(sort) => set({ sort })} />
          </>
        }
        on={countOn(!!filter.screen)}
        total={all}
        shown={guides.length}
        filtered={isGuideFiltered(filter)}
        onClear={() => setFilter((f) => ({ ...DEFAULT_GUIDE_FILTER, sort: f.sort }))}
      />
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
              Privacy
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
      <h2 id="h-more">What the words mean</h2>
      <ListTools
        always
        search={{ label: 'Search the glossary', placeholder: 'A word or a label', value: filter.q, onChange: (q) => set({ q }) }}
        filters={
          <>
            <PickFilter
              label="Topic"
              value={filter.topic}
              options={[{ id: 'all' as const, chip: 'All' }, ...GLOSS_TOPICS].map((t) => ({ value: t.id, label: `${t.chip} (${counts[t.id]})` }))}
              onChange={(topic) => set({ topic })}
            />
            <PickFilter label="Sort by" value={filter.sort} options={GLOSS_SORTS} onChange={(sort) => set({ sort })} />
          </>
        }
        on={countOn(filter.topic !== 'all')}
        total={GLOSSARY.length}
        shown={shown}
        filtered={filtered}
        onClear={clear}
      />
      {groups.length === 0 ? <Empty>Nothing matches.</Empty> : null}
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
      <PageHeader title="Help" />
      <HowTo guide={guide} />
      <GoodToKnow />
    </div>
  );
}
