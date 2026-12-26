import type {
  AddedMaster,
  Company,
  CompanyMasters,
  LearnedRule,
  TallyMastersSuggestion,
  User,
  VoucherCategory,
} from '@invoice-parser/shared-types';
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { ApiError, del, errorMessage, get, patch, post, unwrap } from '../api';
import { LedgerMappingEditor, parseLedgerJson } from '../components/LedgerMappingEditor';
import { ListTools, PickFilter, PickSort } from '../components/ListTools';
import { MenuButton } from '../components/Menu';
import { PickList } from '../components/PickList';
import { Stepper } from '../components/Stepper';
import { CompanyMemory } from '../components/CompanyMemory';
import { TallyFiles } from '../components/TallyFiles';
import { TallyMastersPanel } from '../components/TallyMastersPanel';
import {
  Button,
  Empty,
  ErrorBox,
  Loading,
  Modal,
  Notice,
  PageHeader,
  rowOpens,
  SelectField,
  SortHeading,
  TextField,
} from '../components/ui';
import { useLoad } from '../hooks';
import { peopleSummary, type Named } from '../lib/access';
import {
  COMPANY_SORTS,
  DEFAULT_COMPANY_FILTER,
  NO_STATE,
  ONLY_ADMINS,
  SETUP_FILTERS,
  companySortFrom,
  companySortValue,
  filterCompanies,
  isCompanyFiltered,
  setupCounts,
  setupOf,
  stateLabel,
  stateOf,
  statesIn,
  toggleCompanySort,
  type CompanyFilter,
  type CompanySortColumn,
} from '../lib/companyList';
import { countOn } from '../lib/listTools';
import { companySteps, gstinProblem, ledgerCount, progressOf, type StepKey } from '../lib/companySteps';
import { formatCount, formatDateTime } from '../lib/format';
import {
  CREATED_FILTERS,
  DEFAULT_RULE_FILTER,
  RULE_SORTS,
  RULE_STATES,
  choices,
  fieldLabel,
  filterRules,
  isRuleFiltered,
  ruleSortFrom,
  ruleSortValue,
  stateCounts,
  toggleRuleSort,
  type RuleFilter,
  type RuleSortColumn,
} from '../lib/ruleList';
import { addMaster, knownLedgers, linkGstin, unlinkGstin, type FileNames } from '../lib/masters';
import { applyReading, renameNames, renamesLeft, unanswered, type Renamed } from '../lib/tally';
import { ariaSort } from '../lib/userList';
import { useSession } from '../state/session';

function lines(s: string): string[] {
  return s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

interface Draft {
  name: string;
  gstins: string;
  aliases: string;
  pans: string;
  state_code: string;
  ledger: string;
  received: VoucherCategory;
  archived: boolean;
  people: string[];
  /** Masters created in the client's Tally after its file was read. */
  added: AddedMaster[];
}

/** Add new lines (GSTINs, PANs) to what is already typed, without repeats. */
function mergeLines(current: string, add: string[]): string {
  const have = lines(current);
  return [...have, ...add.filter((x) => !have.includes(x))].join('\n');
}

function toDraft(c: Company | null): Draft {
  return {
    name: c?.name ?? '',
    gstins: (c?.gstins ?? []).join('\n'),
    aliases: (c?.aliases ?? []).join('\n'),
    pans: (c?.pans ?? []).join('\n'),
    state_code: c?.state_code ?? '',
    ledger: c ? JSON.stringify(c.ledger_mapping, null, 2) : '{}',
    received: c?.settings.received_credit_note_as ?? 'debit_note',
    archived: c?.archived ?? false,
    people: c?.people ?? [],
    added: c?.added_masters ?? [],
  };
}

/** The draft as it would be saved: the ledger names compared as values, not as the text that holds them. */
function snapshot(d: Draft): string {
  const ledger = parseLedgerJson(d.ledger);
  return JSON.stringify({ ...d, ledger: ledger.ok ? ledger.value : d.ledger, people: [...d.people].sort() });
}

/** People a Firm Admin can put on a company: Users (Firm Admins see every company anyway). */
function useStaff(isAdmin: boolean): User[] {
  const users = useLoad(() => (isAdmin ? get<User[]>('/api/users') : Promise.resolve([] as User[])), [isAdmin]);
  return (users.data ?? []).filter((u) => u.role !== 'firm_admin');
}

const named = (users: User[]): Named[] => users.map((u) => ({ id: u.id, name: u.display_name }));

/** Whether a later reading decided what an earlier one asked: the setting the question is about is now given. */
function settled(id: string, s: TallyMastersSuggestion): boolean {
  const m = s.ledger_mapping;
  const [kind, name] = id.split(':') as [string, string | undefined];
  if (kind === 'stock') return 'use_inventory' in m;
  if (kind === 'godown') return !!s.transactions?.with_items || m.use_inventory === false;
  if (kind === 'tds') return 'deduct_tds' in m;
  if (kind === 'voucher_type') {
    const vt = m.voucher_type_names;
    return !!vt && typeof vt === 'object' && !!name && name in vt;
  }
  if (kind === 'ledger' && name) {
    const at = name.indexOf('_');
    return (at < 0 ? `${name}_ledger` : `${name.slice(0, at)}_ledger${name.slice(at)}`) in m;
  }
  return false;
}

const STEP_ORDER: StepKey[] = ['details', 'tally', 'ledgers'];

type EditorTab = StepKey | 'learned';

function CompanyEditor({
  company,
  learned,
  onSaved,
  onCancel,
  onUnsaved,
}: {
  company: Company | null;
  /** What the app has learned about an existing company: its last tab. */
  learned?: ReactNode;
  onSaved: (c: Company) => void;
  onCancel: () => void;
  onUnsaved: (unsaved: boolean) => void;
}): ReactNode {
  const { can, readOnly, setLeaveGuard } = useSession();
  const isAdmin = can('manage_users');
  const staff = useStaff(isAdmin);
  const [d, setD] = useState<Draft>(() => toDraft(company));
  const [opened, setOpened] = useState(() => snapshot(toDraft(company)));
  const [version, setVersion] = useState(company?.version ?? 0);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const ledger = useMemo(() => parseLedgerJson(d.ledger), [d.ledger]);
  // the ledger form reports whether it can be saved (a name list with a typing error cannot)
  const [ledgerFormOk, setLedgerFormOk] = useState(true);
  const [tally, setTally] = useState<TallyMastersSuggestion | null>(null);
  const [added, setAdded] = useState<string[]>([]); // GSTINs the Tally file added to those typed
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set()); // questions answered in this form
  const [reading, setReading] = useState(false);
  const [fills, setFills] = useState(0); // remounts the ledger form so it shows names filled from Tally
  const editable = can('manage_companies') && !readOnly;
  // the names in the client's Tally file: the one just read, else the one saved with the company
  const saved = useLoad(
    () => (company?.tally_masters ? get<CompanyMasters>(`/api/companies/${company.id}/masters`) : Promise.resolve(null)),
    [company?.id, company?.version],
  );
  const fileNames: FileNames = tally?.names ?? saved.data?.names ?? {};
  const hasFile = !!tally || !!company?.tally_masters;
  const ledgerNames = useMemo(() => knownLedgers(fileNames, d.added), [fileNames, d.added]);
  // leaving with unsaved changes (Back, the sidebar, Cancel) asks first
  const dirty = editable && (snapshot(d) !== opened || !!tally);
  useEffect(() => {
    setLeaveGuard(dirty ? () => 'Leave without saving? The changes to this company will be lost.' : null);
    return () => setLeaveGuard(null);
  }, [dirty, setLeaveGuard]);
  useEffect(() => {
    onUnsaved(dirty);
    return () => onUnsaved(false);
  }, [dirty, onUnsaved]);
  // names changed in Tally are taken into the settings once, however many files are read in this form
  const [renamesDone, setRenamesDone] = useState<Renamed>({});
  const set = <K extends keyof Draft>(k: K, v: Draft[K]): void => setD((x) => ({ ...x, [k]: v }));
  // every company opens on its name and GSTIN; an existing one has every step already seen
  const [step, setStep] = useState<StepKey>('details');
  const [showLearned, setShowLearned] = useState(false);
  const tab: EditorTab = showLearned ? 'learned' : step;
  const [seen, setSeen] = useState<Set<StepKey>>(() => new Set(company ? STEP_ORDER : []));
  const gstins = lines(d.gstins);
  const steps = companySteps({
    name: d.name,
    gstins,
    tallyRead: !!tally || !!company?.tally_masters,
    transactionsRead: !!(tally?.transactions ?? company?.tally_masters?.transactions),
    openQuestions: ledger.ok ? unanswered(tally?.questions ?? [], ledger.value) : 0,
    mapping: ledger.ok ? ledger.value : {},
  });
  const progress = progressOf(steps, new Set([...seen, step]));
  const locked = !d.name.trim()
    ? 'Enter the company name first.'
    : !ledger.ok || !ledgerFormOk
      ? 'Fix the highlighted entry first.'
      : null;
  const go = (k: StepKey): void => {
    if (locked && k !== step) return;
    setShowLearned(false);
    setSeen((v) => new Set(v).add(step));
    setStep(k);
  };
  const at = STEP_ORDER.indexOf(step);
  const last = at === STEP_ORDER.length - 1;
  const gstinIssues = gstins.map(gstinProblem).filter((x): x is string => !!x);
  const canSave = !!d.name.trim() && ledger.ok && ledgerFormOk;

  const save = async (): Promise<void> => {
    if (!ledger.ok || !ledgerFormOk) {
      setError(ledger.ok ? 'Fix the highlighted ledger names first.' : ledger.error);
      return;
    }
    if (d.state_code && !/^\d{2}$/.test(d.state_code)) {
      setError('State code is two digits, e.g. 27 for Maharashtra.');
      return;
    }
    setBusy(true);
    setError(null);
    const body = {
      name: d.name.trim(),
      gstins,
      aliases: lines(d.aliases),
      pans: lines(d.pans),
      state_code: d.state_code || null,
      ledger_mapping: ledger.value,
      settings: { received_credit_note_as: d.received },
      ...(tally ? { tally_import_id: tally.import_id } : {}),
      added_masters: d.added.map(({ kind, name, under, gstin, added_at }) => ({
        kind,
        name,
        under,
        gstin,
        added_at: added_at ?? null,
      })),
      ...(isAdmin ? { people: d.people } : {}),
    };
    try {
      const saved = company
        ? await patch<Company>(`/api/companies/${company.id}`, { ...body, version, archived: d.archived })
        : await post<Company>('/api/companies', body);
      setLeaveGuard(null);
      onSaved(saved);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'stale') setStale(true);
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const readTally = async (): Promise<void> => {
    if (!ledger.ok) {
      setError(`Fix the ledger settings first: ${ledger.error}`);
      return;
    }
    setReading(true);
    setError(null);
    try {
      const r = unwrap(await window.ip.chooseTallyMasters(company?.id, tally?.import_id));
      if (r.cancelled) return;
      const s = r.suggestion;
      const current = renameNames(ledger.value, renamesLeft(renamesDone, s.renamed ?? {}));
      setRenamesDone(s.renamed ?? {});
      setAdded((x) => [...x, ...s.gstins.filter((g) => !gstins.includes(g))]);
      setD((x) => ({
        ...x,
        gstins: mergeLines(x.gstins, s.gstins),
        pans: mergeLines(x.pans, s.pans),
        state_code: x.state_code || s.state_code || '',
        ledger: JSON.stringify(applyReading(current, s, (id) => answered.has(id) || !!company?.tally_masters), null, 2),
      }));
      // transactions read after the masters, in this form: what was read about the masters still stands
      setTally((before) =>
        before && !s.counts.ledgers
          ? {
              ...s,
              counts: { ...before.counts, ...s.counts },
              notes: [...new Set([...before.notes, ...s.notes])],
              questions: [
                ...s.questions,
                ...before.questions.filter((q) => !s.questions.some((x) => x.id === q.id) && !settled(q.id, s)),
              ],
            }
          : s,
      );
      setFills((n) => n + 1);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setReading(false);
    }
  };

  /** Start again from the company as it is now, on the same tab. */
  const take = (fresh: Company): void => {
    // what was read here was weighed against the old settings, so it goes with them
    setD(toDraft(fresh));
    setOpened(snapshot(toDraft(fresh)));
    setTally(null);
    setAdded([]);
    setAnswered(new Set());
    setRenamesDone({});
    setFills((x) => x + 1);
    setVersion(fresh.version);
    setStale(false);
  };
  // changed from "What the app has learned" (Follow Tally): shown here too. Unsaved changes are never replaced.
  useEffect(() => {
    if (company && company.version > version && !dirty) take(company);
  }, [company?.version]);

  const reload = async (): Promise<void> => {
    if (!company) return;
    try {
      take(await get<Company>(`/api/companies/${company.id}`));
      setError(tally ? 'The latest settings are shown. Choose the Tally files again: they were not saved.' : null);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  /** A master created in Tally after the file was read; a party ledger with a GSTIN is linked to it too. */
  const addMasterByHand = (entry: AddedMaster, list: AddedMaster[]): string | null => {
    if (!ledger.ok) return `Fix the ledger settings first: ${ledger.error}`;
    let mapping = ledger.value;
    if (entry.gstin) {
      const linked = linkGstin(mapping, entry.gstin, entry.name);
      if (!linked.ok) return linked.error;
      mapping = linked.mapping;
    }
    setD((x) => ({ ...x, added: list, ledger: entry.gstin ? JSON.stringify(mapping, null, 2) : x.ledger }));
    if (entry.gstin) setFills((n) => n + 1);
    return null;
  };

  /** An entry changed: its old GSTIN link goes (if it still points to it), the new one is made. */
  const editMasterByHand = (old: AddedMaster, entry: AddedMaster, list: AddedMaster[]): string | null => {
    if (!ledger.ok) return `Fix the ledger settings first: ${ledger.error}`;
    let mapping = unlinkGstin(ledger.value, old.gstin, old.name);
    if (entry.gstin) {
      const linked = linkGstin(mapping, entry.gstin, entry.name);
      if (!linked.ok) return linked.error;
      mapping = linked.mapping;
    }
    const changed = mapping !== ledger.value;
    setD((x) => ({ ...x, added: list, ledger: changed ? JSON.stringify(mapping, null, 2) : x.ledger }));
    if (changed) setFills((n) => n + 1);
    return null;
  };

  const removeMasterByHand = (entry: AddedMaster): void => {
    const mapping = ledger.ok ? unlinkGstin(ledger.value, entry.gstin, entry.name) : null;
    setD((x) => ({
      ...x,
      added: x.added.filter((m) => m !== entry),
      ledger: mapping && mapping !== (ledger.ok ? ledger.value : null) ? JSON.stringify(mapping, null, 2) : x.ledger,
    }));
    if (mapping && ledger.ok && mapping !== ledger.value) setFills((n) => n + 1);
  };

  const mastersStep = (
    <details className="lm-fold">
      <summary>
        <span className="lm-fold-title">{hasFile ? 'Find a ledger, or add one created in Tally since' : 'Add ledgers by hand'}</span>
        {d.added.length ? <span className="lm-chip">{formatCount(d.added.length)} added by hand</span> : null}
      </summary>
      <div className="lm-fold-body stack">
        {saved.error ? (
          <ErrorBox message={`The names from the Tally file could not be loaded: ${saved.error}`} onRetry={() => void saved.reload()} />
        ) : null}
        <TallyMastersPanel
          file={fileNames}
          hasFile={hasFile}
          added={d.added}
          editable={editable}
          onAdd={addMasterByHand}
          onEdit={editMasterByHand}
          onRemove={removeMasterByHand}
        />
      </div>
    </details>
  );

  const detailsStep = (
    <div className="stack">
      <TextField label="Company name" value={d.name} onChange={(v) => set('name', v)} required maxLength={256} />
      <TextAreaField
        label="GSTIN"
        value={d.gstins}
        onChange={(v) => set('gstins', v.toUpperCase())}
        rows={Math.min(6, d.gstins.split('\n').length)}
        hint={
          gstins.length && !gstinIssues.length
            ? `State ${gstins[0]!.slice(0, 2)}, from the GSTIN. More than one GSTIN? One per line.`
            : 'Tells sales from purchases for this company. More than one? One per line.'
        }
      />
      {gstinIssues.length ? (
        <Notice kind="warning">
          {gstinIssues.map((g) => (
            <div key={g}>{g}</div>
          ))}
        </Notice>
      ) : null}
      <details className="lm-fold">
        <summary>
          <span className="lm-fold-title">More details</span>
          <span className="lm-chip">Optional</span>
        </summary>
        <div className="lm-fold-body stack">
          <div className="grid-2">
            <TextAreaField label="PAN" value={d.pans} onChange={(v) => set('pans', v.toUpperCase())} rows={2} />
            <TextAreaField
              label="Other names"
              value={d.aliases}
              onChange={(v) => set('aliases', v)}
              rows={2}
              hint="Trade names printed on invoices. One per line."
            />
          </div>
          <div className="grid-2">
            <TextField
              label="State code"
              value={d.state_code}
              onChange={(v) => set('state_code', v.replace(/\D/g, '').slice(0, 2))}
              hint="Only needed without a GSTIN, e.g. 27 for Maharashtra."
            />
            <SelectField<VoucherCategory>
              label="A supplier’s credit note is booked as"
              value={d.received}
              onChange={(v) => set('received', v)}
              options={[
                { value: 'debit_note', label: 'Debit note (usual)' },
                { value: 'credit_note', label: 'Credit note' },
                { value: 'purchase', label: 'Purchase' },
                { value: 'sales', label: 'Sales' },
              ]}
            />
          </div>
          {company ? (
            <label className="check">
              <input type="checkbox" checked={d.archived} onChange={(e) => set('archived', e.target.checked)} /> Archived
              (hidden from the company list)
            </label>
          ) : null}
        </div>
      </details>
      {isAdmin ? (
        <details className="lm-fold">
          <summary>
            <span className="lm-fold-title">Who works on it</span>
            <span className="lm-chip">{peopleSummary(d.people, named(staff))}</span>
          </summary>
          <div className="lm-fold-body">
            <PickList
              label="People"
              items={named(staff.filter((u) => u.active || d.people.includes(u.id)))}
              selected={d.people}
              onChange={(ids) => set('people', ids)}
              hint="Only the people ticked here see this company and its invoices. Firm Admins see every company."
              emptyText="No other users yet. Add them under Users."
            />
          </div>
        </details>
      ) : !company ? (
        <p className="small muted">You and the Firm Admins will see this company. A Firm Admin can add colleagues.</p>
      ) : null}
    </div>
  );

  const tallyStep = (
    <div className="stack">
      <TallyFiles
        saved={company?.tally_masters ?? null}
        read={tally}
        gstinsAdded={added}
        mapping={ledger.ok ? ledger.value : {}}
        editable={editable}
        busy={reading}
        onChoose={() => void readTally()}
        onAnswer={(question, m) => {
          setAnswered((x) => new Set(x).add(question));
          set('ledger', JSON.stringify(m, null, 2));
          setFills((n) => n + 1);
        }}
      />
      {mastersStep}
    </div>
  );

  return (
    <section className="card company-wizard" aria-label={company ? `Edit ${company.name}` : 'New company'}>
      {stale ? (
        <Notice kind="warning">
          Someone else changed this company. <Button small onClick={() => void reload()}>Reload latest</Button> (your
          unsaved changes here will be replaced{tally ? ', and the Tally files have to be chosen again' : ''}).
        </Notice>
      ) : null}
      {company ? (
        <div className="set-tabs" role="group" aria-label="Parts of this company">
          {steps.map((x) => (
            <button
              key={x.key}
              type="button"
              className={`set-tab${tab === x.key ? ' on' : ''}`}
              aria-pressed={tab === x.key}
              disabled={!!locked && x.key !== step}
              title={locked && x.key !== step ? locked : x.summary}
              onClick={() => go(x.key)}
            >
              {x.key === 'details' ? 'Details' : x.label}
              {x.state === 'check' ? <span className="tab-dot" role="img" aria-label={x.summary} /> : null}
            </button>
          ))}
          {learned ? (
            <button
              type="button"
              className={`set-tab${tab === 'learned' ? ' on' : ''}`}
              aria-pressed={tab === 'learned'}
              title="How this company books, and corrections remembered per supplier"
              onClick={() => setShowLearned(true)}
            >
              What the app has learned
            </button>
          ) : null}
        </div>
      ) : (
        <Stepper steps={steps} current={step} done={progress.done} onSelect={go} locked={locked} seen={seen} />
      )}
      {learned ? <div className="wizard-body" hidden={tab !== 'learned'}>{learned}</div> : null}
      <fieldset disabled={!editable} className="wizard-body" hidden={tab === 'learned'}>
        <div hidden={step !== 'details'}>{detailsStep}</div>
        <div hidden={step !== 'tally'}>{tallyStep}</div>
        <div hidden={step !== 'ledgers'}>
          <LedgerMappingEditor
            key={`l-${version}-${fills}`}
            text={d.ledger}
            onText={(t) => set('ledger', t)}
            onValidity={setLedgerFormOk}
            ledgerNames={hasFile ? ledgerNames : undefined}
            onAddLedger={
              editable
                ? (name) => {
                    const r = addMaster(d.added, { kind: 'Ledger', name }, fileNames);
                    return r.ok ? addMasterByHand(r.entry, r.list) : r.error;
                  }
                : undefined
            }
          />
        </div>
      </fieldset>
      <ErrorBox message={error} />
      <div className="row between wizard-foot">
        <div className="row gap">
          {!company && at > 0 ? (
            <Button onClick={() => go(STEP_ORDER[at - 1]!)} disabled={!!locked}>
              Back
            </Button>
          ) : (
            <Button onClick={onCancel}>{editable && (dirty || !company) ? 'Cancel' : 'Close'}</Button>
          )}
          {locked && editable ? <span className="small muted">{locked}</span> : null}
        </div>
        {!editable ? null : company ? (
          <Button variant="primary" busy={busy} disabled={!canSave || !dirty} onClick={() => void save()}>
            Save changes
          </Button>
        ) : (
          <div className="row gap">
            {/* only the name is needed: the Tally files and ledger names can come later */}
            {last ? null : (
              <Button busy={busy} disabled={!canSave} onClick={() => void save()} title="Tally files and ledger names can be added later">
                Create now
              </Button>
            )}
            {last ? (
              <Button variant="primary" busy={busy} disabled={!canSave} onClick={() => void save()}>
                Create company
              </Button>
            ) : (
              <Button variant="primary" onClick={() => go(STEP_ORDER[at + 1]!)} disabled={!!locked}>
                {step === 'tally' && !tally ? 'Skip' : 'Next'}
              </Button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function TextAreaField({
  label,
  value,
  onChange,
  rows,
  hint,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  rows: number;
  hint?: string;
}): ReactNode {
  const id = useId();
  return (
    <div className="form-row">
      <label htmlFor={id} className="label">
        {label}
      </label>
      <textarea
        id={id}
        className="input mono"
        rows={rows}
        value={value}
        spellCheck={false}
        aria-describedby={hint ? `${id}-hint` : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
      {hint ? (
        <div id={`${id}-hint`} className="hint">
          {hint}
        </div>
      ) : null}
    </div>
  );
}

/** Corrections remembered per supplier GSTIN; applied only when a new invoice has the same original reading. */
function LearnedRules({ company }: { company: Company }): ReactNode {
  const { can, readOnly, notify } = useSession();
  // switched-off rules too, so the list can show them on request
  const rules = useLoad(
    () => get<LearnedRule[]>(`/api/companies/${company.id}/rules`, { include_inactive: true }),
    [company.id],
  );
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<RuleFilter>(DEFAULT_RULE_FILTER);
  const all = rules.data ?? [];
  const shown = useMemo(() => filterRules(all, filter), [all, filter]);
  const set = (part: Partial<RuleFilter>): void => setFilter((f) => ({ ...f, ...part }));
  const counts = stateCounts(all, filter);
  const heading = (label: string, by: RuleSortColumn, className?: string): ReactNode => (
    <SortHeading
      label={label}
      className={className}
      state={ariaSort(filter.sort, by)}
      onSort={() => setFilter((f) => ({ ...f, sort: toggleRuleSort(f.sort, by) }))}
    />
  );
  const switchOff = async (r: LearnedRule): Promise<void> => {
    setError(null);
    try {
      await post(`/api/rules/${r.id}/deactivate`);
      notify('Rule switched off.', 'success');
      await rules.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  return (
    <section className="learned-rules">
      <h2>Corrections it remembers</h2>
      <p className="small muted">
        A correction to a supplier’s details, HSN/SAC or unit is used again when that supplier’s next invoice reads
        exactly the same. The value is then marked “Learned”.
      </p>
      <ErrorBox message={rules.error ?? error} onRetry={() => void rules.reload()} />
      {rules.data && all.length === 0 ? <Empty>No learned corrections yet.</Empty> : null}
      {all.length > 0 ? (
        <ListTools
          search={{ label: 'Search corrections', placeholder: 'GSTIN, field or value', value: filter.q, onChange: (q) => set({ q }) }}
          tabs={{
            label: 'In use or switched off',
            value: filter.state,
            options: RULE_STATES.map((x) => ({ ...x, n: counts[x.value] })),
            onChange: (state) => set({ state }),
          }}
          filters={
            <>
              <PickFilter
                label="Supplier"
                value={filter.supplier}
                options={[
                  { value: '', label: 'All suppliers' },
                  ...choices(all, 'supplier_gstin').map(([g, n]) => ({ value: g, label: `${g} (${n})` })),
                ]}
                onChange={(supplier) => set({ supplier })}
              />
              <PickFilter
                label="Field"
                value={filter.field}
                options={[
                  { value: '', label: 'All fields' },
                  ...choices(all, 'field').map(([k, n]) => ({ value: k, label: `${fieldLabel(k)} (${n})` })),
                ]}
                onChange={(field) => set({ field })}
              />
              <PickFilter label="Learned" value={filter.created} options={CREATED_FILTERS} onChange={(created) => set({ created })} />
              <PickSort value={ruleSortValue(filter.sort)} options={RULE_SORTS} onChange={(v) => set({ sort: ruleSortFrom(v) })} />
            </>
          }
          on={countOn(!!filter.supplier, !!filter.field, filter.created !== 'any')}
          total={all.length}
          shown={shown.length}
          filtered={isRuleFiltered(filter)}
          onClear={() => setFilter((f) => ({ ...DEFAULT_RULE_FILTER, sort: f.sort }))}
        />
      ) : null}
      {all.length > 0 && shown.length === 0 ? (
        <Empty>
          {isRuleFiltered(filter) ? 'No learned correction matches these filters. ' : 'None in use. '}
          <button type="button" className="link" onClick={() => setFilter({ ...DEFAULT_RULE_FILTER, state: 'all', sort: filter.sort })}>
            Show all
          </button>
        </Empty>
      ) : null}
      {shown.length > 0 ? (
        <table className="table">
          <thead>
            <tr>
              {heading('Supplier GSTIN', 'supplier')}
              {heading('Field', 'field')}
              <th>Reads</th>
              <th>Corrected to</th>
              {heading('Confirmed', 'confirmations', 'right')}
              {heading('Learned', 'created')}
              <th />
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.id} className={r.active ? undefined : 'row-muted'}>
                <td className="mono">{r.supplier_gstin}</td>
                <td>{fieldLabel(r.field)}</td>
                <td>{r.original || '—'}</td>
                <td>{r.value}</td>
                <td className="right num">{r.confirmations}</td>
                <td className="nowrap">{formatDateTime(r.created_at)}</td>
                <td className="right">
                  {!r.active ? (
                    <span className="badge">Switched off</span>
                  ) : can('approve') && !readOnly ? (
                    <Button small onClick={() => void switchOff(r)}>
                      Switch off
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </section>
  );
}

/** One line on how far a company's Tally setup is, so the list shows which companies still need a look. */
function SetupChip({ c }: { c: Company }): ReactNode {
  const n = ledgerCount(c.ledger_mapping);
  const setup = setupOf(c);
  const text = {
    tally: 'From Tally file',
    filled: 'All names filled in',
    partial: `${n.set} of ${n.total} names filled in`,
    standard: 'Standard names',
  }[setup];
  return (
    <span className={`lm-chip${setup === 'tally' || setup === 'filled' ? ' lm-chip-ok' : ''}`}
      title={setup === 'tally' ? `Tally file read ${formatDateTime(c.tally_masters?.imported_at ?? null)}` : undefined}>
      {text}
    </span>
  );
}

/** Firm Admin only: delete a company and everything kept for it, after typing its name. */
function DeleteCompanyDialog({
  company,
  onClose,
  onDeleted,
}: {
  company: Company;
  onClose: () => void;
  onDeleted: () => void;
}): ReactNode {
  const [name, setName] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const same = (a: string, b: string): boolean =>
    a.split(/\s+/).filter(Boolean).join(' ').toLowerCase() === b.split(/\s+/).filter(Boolean).join(' ').toLowerCase();
  const ok = same(name, company.name) && reason.trim().length >= 3;
  const submit = async (): Promise<void> => {
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await del(`/api/companies/${company.id}`, {
        version: company.version,
        reason: reason.trim(),
        confirm_name: name.trim(),
      });
      onDeleted();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <Modal
      title={`Delete ${company.name}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" busy={busy} disabled={!ok} onClick={() => void submit()}>
            Delete company and its data
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Notice kind="error">
          This removes the company and <strong>everything kept for it on this server</strong>: its invoices and their
          files, export files, uploads, phone codes and learned corrections. It cannot be undone. Backups made earlier
          still hold it until they are pruned, and what was already imported into Tally is not affected.
        </Notice>
        <p className="small">
          To keep it but hide it, use <strong>Archive</strong> instead.
        </p>
        <TextField label={`Type the company name to confirm: ${company.name}`} value={name} onChange={setName} />
        <TextField label="Reason (kept in the audit log)" value={reason} onChange={setReason} maxLength={500} />
        <ErrorBox message={error} />
      </form>
    </Modal>
  );
}

export function CompaniesScreen(): ReactNode {
  const { can, readOnly, reloadCompanies, setCompanyId, notify, route, navigate, leave } = useSession();
  const isAdmin = can('manage_users');
  const canEdit = can('manage_companies') && !readOnly;
  const staff = named(useStaff(isAdmin));
  const [showArchived, setShowArchived] = useState(false);
  const list = useLoad(() => get<Company[]>('/api/companies', { include_archived: showArchived }), [showArchived]);
  // the form is part of the route, so Back closes it
  const edit = route.name === 'companies' ? route.edit : undefined;
  const one = useLoad(
    () => (edit && edit !== 'new' ? get<Company>(`/api/companies/${edit}`) : Promise.resolve(null)),
    [edit],
  );
  const editing: Company | 'new' | null = edit === 'new' ? 'new' : (one.data ?? null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Company | null>(null);
  const [unsaved, setUnsaved] = useState(false);
  const [filter, setFilter] = useState<CompanyFilter>(DEFAULT_COMPANY_FILTER);
  const shown = useMemo(() => filterCompanies(list.data ?? [], filter), [list.data, filter]);
  const set = (part: Partial<CompanyFilter>): void => setFilter((f) => ({ ...f, ...part }));
  const counts = setupCounts(list.data ?? [], filter);
  const states = statesIn(list.data ?? []);
  const heading = (label: string, by: CompanySortColumn): ReactNode => (
    <SortHeading
      label={label}
      state={ariaSort(filter.sort, by)}
      onSort={() => setFilter((f) => ({ ...f, sort: toggleCompanySort(f.sort, by) }))}
    />
  );
  const close = (): void => leave({ name: 'companies' });

  const setArchived = async (c: Company, archived: boolean): Promise<void> => {
    setBusy(c.id);
    setError(null);
    try {
      await patch<Company>(`/api/companies/${c.id}`, { version: c.version, archived });
      notify(archived ? `Archived ${c.name}. It is kept: Filters can show it again.` : `Restored ${c.name}.`, 'success');
      await list.reload();
      await reloadCompanies();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  if (edit) {
    const title = edit === 'new' ? 'New company' : (one.data?.name ?? 'Company');
    return (
      <div>
        <PageHeader title={title} back={{ label: 'Companies', onClick: close }} />
        <ErrorBox message={one.error} onRetry={() => void one.reload()} />
        {one.loading && !one.data && edit !== 'new' ? <Loading /> : null}
        {editing ? (
          <CompanyEditor
            key={editing === 'new' ? 'new' : editing.id}
            company={editing === 'new' ? null : editing}
            learned={
              editing === 'new' ? undefined : (
                <>
                  {editing.tally_masters ? (
                    <CompanyMemory
                      companyId={editing.id}
                      version={editing.version}
                      editable={canEdit}
                      unsaved={unsaved}
                      onChanged={() => {
                        void one.reload();
                        void list.reload();
                      }}
                    />
                  ) : null}
                  <LearnedRules company={editing} />
                </>
              )
            }
            onCancel={close}
            onUnsaved={setUnsaved}
            onSaved={(c) => {
              notify(`Saved ${c.name}.`, 'success');
              void list.reload();
              void reloadCompanies();
              if (editing === 'new') setCompanyId(c.id);
              close();
            }}
          />
        ) : null}
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="Companies"
        actions={
          canEdit ? (
            <Button variant="primary" onClick={() => navigate({ name: 'companies', edit: 'new' })}>
              New company
            </Button>
          ) : null
        }
      />
      {deleting ? (
        <DeleteCompanyDialog
          company={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            notify(`Deleted ${deleting.name} and its data from this server.`, 'success');
            setDeleting(null);
            void list.reload();
            void reloadCompanies();
          }}
        />
      ) : null}
      <ErrorBox message={error ?? list.error} onRetry={list.error ? () => void list.reload() : undefined} />
      {list.loading && !list.data ? <Loading /> : null}
      {list.data && list.data.length === 0 ? (
        <Empty>
          {isAdmin
            ? 'No companies yet.'
            : 'No companies yet. Add one with New company, or ask a Firm Admin to give you the companies you work on.'}
        </Empty>
      ) : null}
      {list.data ? (
        <ListTools
          search={{ label: 'Search companies', placeholder: 'Name, GSTIN or PAN', value: filter.q, onChange: (q) => set({ q }) }}
          filters={
            <>
              <PickFilter
                label="Tally setup"
                value={filter.setup}
                options={SETUP_FILTERS.map((x) => ({ value: x.value, label: `${x.label} (${counts[x.value]})` }))}
                onChange={(setup) => set({ setup })}
              />
              {states.length > 1 || filter.state ? (
                <PickFilter
                  label="State"
                  value={filter.state}
                  options={[
                    { value: '', label: 'All states' },
                    ...states.map((code) => ({ value: code, label: code === NO_STATE ? 'No state yet' : stateLabel(code) })),
                  ]}
                  onChange={(state) => set({ state })}
                />
              ) : null}
              {isAdmin ? (
                <PickFilter
                  label="Who works on it"
                  value={filter.person}
                  options={[
                    { value: '', label: 'Anyone' },
                    ...staff.map((p) => ({ value: p.id, label: p.name })),
                    { value: ONLY_ADMINS, label: 'Only Firm Admins' },
                  ]}
                  onChange={(person) => set({ person })}
                />
              ) : null}
              <label className="check">
                <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show
                archived companies
              </label>
              <PickSort
                value={companySortValue(filter.sort)}
                options={COMPANY_SORTS.filter((o) => isAdmin || !o.adminOnly)}
                onChange={(v) => set({ sort: companySortFrom(v) })}
              />
            </>
          }
          on={countOn(filter.setup !== 'all', !!filter.state, !!filter.person, showArchived)}
          total={list.data.length}
          shown={shown.length}
          filtered={isCompanyFiltered(filter)}
          onClear={() => setFilter((f) => ({ ...DEFAULT_COMPANY_FILTER, sort: f.sort }))}
          always
        />
      ) : null}
      {list.data && list.data.length > 0 && shown.length === 0 ? <Empty>No company matches.</Empty> : null}
      {shown.length > 0 ? (
        <table className="table">
          <thead>
            <tr>
              {heading('Name', 'name')}
              <th>GSTIN</th>
              {heading('Tally setup', 'setup')}
              {isAdmin ? heading('Who works on it', 'people') : null}
              <th className="col-more">
                <span className="sr-only">More</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((c) => {
              const openIt = (): void => void navigate({ name: 'companies', edit: c.id });
              const row = rowOpens(openIt);
              return (
              <tr key={c.id} {...row} className={`${row.className}${c.archived ? ' row-muted' : ''}`}>
                <td>
                  <button type="button" className="link row-name" onClick={openIt}>
                    {c.name}
                  </button>
                  {c.archived ? <span className="badge">Archived</span> : null}
                  {c.aliases.length ? <div className="muted small">{c.aliases.join(', ')}</div> : null}
                </td>
                <td>
                  <span className="mono">{c.gstins.join(', ') || 'None yet'}</span>
                  {stateOf(c) ? <div className="muted small">{stateLabel(stateOf(c) ?? '')}</div> : null}
                </td>
                <td>
                  <SetupChip c={c} />
                </td>
                {isAdmin ? <td className="access-cell">{peopleSummary(c.people, staff)}</td> : null}
                <td className="col-more">
                  <MenuButton
                    label={`More for ${c.name}`}
                    busy={busy === c.id}
                    items={[
                      canEdit && {
                        label: c.archived ? 'Restore' : 'Archive',
                        icon: c.archived ? 'undo' : 'folder',
                        hint: c.archived ? 'Show it in the company list again' : 'Hide it; nothing is deleted',
                        onSelect: () => void setArchived(c, !c.archived),
                      },
                      can('manage_settings') && {
                        label: 'Delete…',
                        icon: 'trash',
                        danger: true,
                        onSelect: () => setDeleting(c),
                      },
                    ]}
                  />
                </td>
              </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}
