import type { DocumentStatus, FieldStatus, Method } from '@invoice-parser/shared-types';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, DocStatusBadge, FieldStatusBadge, Kbd, MethodTag, PageHeader } from '../components/ui';
import { findGuides, type Guide } from '../lib/guides';
import { useSession } from '../state/session';

const STEPS: [string, string][] = [
  ['Upload', 'Drop PDFs, scans or phone photos into a batch under Batches & upload. Each file is checked, then read on this server.'],
  [
    'Read',
    'The app reads the text layer of digital PDFs and uses local OCR for scans and photos. Every value keeps a note of where on the page it came from.',
  ],
  [
    'Check',
    'Arithmetic and GST rules are checked. Anything unclear is flagged rather than guessed, and the document goes to review.',
  ],
  ['Review', 'Open the document, compare the highlighted fields with the page, correct what is wrong and approve.'],
  [
    'Export',
    'Approved documents are written into a copy of the TallyPrime import template, checked against the template rules, and saved as one Excel file. Anything left out is listed under Details.',
  ],
  [
    'Import into Tally',
    'Import the Excel file in TallyPrime yourself, then check the import log and voucher count. The app cannot see Tally, so this step is not verified automatically.',
  ],
];

const DOC_STATUSES: [DocumentStatus, string][] = [
  ['queued', 'Waiting to be read.'],
  ['processing', 'Being read now.'],
  ['auto_ready', 'Every key field was read with high confidence and nothing was flagged. Can be approved in bulk; a quick look is still wise.'],
  ['needs_review', 'Some fields are uncertain or there are warnings. Check them before approving.'],
  ['blocked', 'There are errors (for example totals that do not add up or an invalid GSTIN). Fix them before it can be approved.'],
  ['approved', 'Checked by a person and ready for the next Tally export.'],
  ['exported', 'Included in a Tally export.'],
  ['duplicate', 'Marked as a copy of another document; it will not be exported.'],
  ['excluded', 'Not an accounting voucher (a delivery challan, a quotation, a blank page …); it will not be exported.'],
  ['rejected', 'Set aside by a reviewer with a reason.'],
  ['password_required', 'The PDF is password-protected. Use Retry on the document and enter its password. The password is kept encrypted on the server so the pages can be shown.'],
  ['unsupported', 'Not a file type the app can read, or it is damaged.'],
  ['failed', 'Reading failed. Retry it; if it fails again, check the file opens normally.'],
];

const FIELD_STATUSES: [FieldStatus, string][] = [
  ['ok', 'Read clearly and consistent with the rest of the invoice.'],
  ['uncertain', 'Read, but not with enough confidence. Confirm it against the page (Enter) or correct it.'],
  ['missing', 'Not found on the invoice. Fill it in if the invoice has it.'],
  ['invalid', 'Found but fails a check (for example a GSTIN check digit or an impossible date).'],
  ['conflict', 'The invoice shows different values in different places (for example the QR code and the printed text).'],
  ['corrected', 'Changed by a reviewer. The original reading is kept as evidence.'],
];

const METHODS: [Method, string][] = [
  ['pdf_text', 'Taken from the text layer of a digital PDF.'],
  ['ocr', 'Read from the image by the local OCR engine.'],
  ['qr', 'Taken from the e-invoice QR code, which is signed by the invoice registration portal. The app decodes it; it does not check the signature with the government.'],
  ['derived', 'Calculated from other fields (for example the state from the GSTIN).'],
  ['learned', 'Filled from an earlier correction for the same supplier. The document’s own reading is still shown.'],
  ['config', 'From the company’s settings.'],
  ['user', 'Entered by a reviewer.'],
];

const ROLES: [string, string][] = [
  ['User', 'The daily work: upload, review, approve, Tally export and download, and add or edit client companies.'],
  ['Firm Admin', 'Everything a User can do, plus users, licence, settings, backups, the audit log and deleting invoices, batches and companies.'],
  ['Who sees what', 'A Firm Admin sees every company. A User sees only the companies they are ticked for.'],
];

const TERMS: [string, string][] = [
  ['Batch', 'A group of files uploaded together, for example “Purchase bills April”. Batches can be paused, cancelled, renamed or deleted.'],
  ['Evidence', 'Where a value came from: the page, the position on the page and the text that was read. Click a field to see it highlighted.'],
  ['Voucher type', 'Purchase, sales, debit note or credit note, decided from the company’s point of view using its GSTIN.'],
  ['Place of supply', 'The state where the supply is taxed. Same state as the supplier: CGST + SGST. Different state: IGST.'],
  ['Masters', 'Ledgers, stock items and units that must already exist in Tally before vouchers referring to them can be imported. Every export lists the ones it needs.'],
  ['Tally masters', 'The client’s ledgers, parties, stock items and units, exported from TallyPrime as JSON (All Masters, or the Accounting, Inventory, Statutory and Payroll parts together). Read in the company form to fill its details and to check exports.'],
  ['Learned rule', 'A correction remembered for one supplier GSTIN, for example a party name or an item’s HSN code. Rules can be switched off under Companies.'],
  ['Read-only mode', 'When the licence has lapsed past its grace period you can still view documents, export what is already approved, take backups, manage users and delete, but not upload, review or approve.'],
];

const KEYS: [string, string][] = [
  ['Ctrl + K', 'Search invoices, go to any screen or run an action'],
  ['Alt + ←', 'Back to the previous screen (or the mouse’s back button)'],
  ['N', 'Next field that needs a look'],
  ['Enter', 'Accept the field (confirms an uncertain value)'],
  ['A', 'Approve'],
  ['J / K', 'Next / previous document'],
  ['?', 'All review shortcuts'],
  ['/', 'Search in the document queue'],
];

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
  const [query, setQuery] = useState('');
  const guides = findGuides(query, can);
  return (
    <section className="card" aria-labelledby="h-howto">
      <div className="row gap between wrap">
        <h2 id="h-howto">How to…</h2>
        <input
          className="input guide-search"
          type="search"
          placeholder="Search the guides, e.g. tally masters"
          aria-label="Search the how-to guides"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      {guides.length ? (
        guides.map((g) => <GuideItem key={g.id} g={g} open={g.id === guide} />)
      ) : (
        <p className="small muted">No guide matches. Try fewer words.</p>
      )}
    </section>
  );
}

export function HelpScreen({ guide }: { guide?: string }): ReactNode {
  const { navigate, can } = useSession();
  return (
    <div className="help">
      <PageHeader title="Help" sub="Short how-tos, and what the labels mean" />

      <HowTo guide={guide} />
      <section className="card" aria-labelledby="h-more">
        <h2 id="h-more">Good to know</h2>

      <details className="guide" id="h-flow">
        <summary>
          <span className="guide-title">From invoice to Tally</span>
        </summary>
        <ol className="help-steps">
          {STEPS.map(([t, d]) => (
            <li key={t}>
              <strong>{t}.</strong> {d}
            </li>
          ))}
        </ol>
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
      </details>

      <details className="guide" id="h-phone">
        <summary>
          <span className="guide-title">Paper invoices: photograph with a phone</span>
        </summary>
        <ol className="help-steps">
          <li>
            In <strong>Batches & upload</strong>, choose <strong>Photograph with phone…</strong>, choose how long the
            code should work and click <strong>Show QR code</strong>. With two-step sign-in on, enter the current code
            from your authenticator app first.
          </li>
          <li>
            Scan it with a phone on the office Wi-Fi. No app is needed. Photograph each page; the phone says if a
            photo is too dark, too far away or blurred, and offers a retake.
          </li>
          <li>
            Tap <strong>Send invoice</strong> after the last page of each invoice. It appears here and is read like
            any upload.
          </li>
          <li>
            Photos already on the phone (from WhatsApp, say) can be chosen several at once: as the pages of one
            invoice, or as one invoice each.
          </li>
        </ol>
        <p className="small muted">
          Each code is new, works for one phone only and stops when its time runs out or when you click Done. Photos go only to this server over the office network, encrypted. Lay the page flat and avoid
          shadows and reflections. Handwritten bill-book entries are not read reliably. A Firm Admin has to turn
          phone capture on first.
        </p>
      </details>

        <details className="guide" id="h-doc">
          <summary>
            <span className="guide-title">Document status</span>
          </summary>
          <dl className="gloss">
            {DOC_STATUSES.map(([s, d]) => (
              <div key={s}>
                <dt>
                  <DocStatusBadge status={s} />
                </dt>
                <dd>{d}</dd>
              </div>
            ))}
          </dl>
        </details>
          <details className="guide" id="h-field">
            <summary>
              <span className="guide-title">Field status</span>
            </summary>
            <dl className="gloss">
              {FIELD_STATUSES.map(([s, d]) => (
                <div key={s}>
                  <dt>
                    <FieldStatusBadge status={s} />
                  </dt>
                  <dd>{d}</dd>
                </div>
              ))}
            </dl>
          </details>
          <details className="guide" id="h-src">
            <summary>
              <span className="guide-title">Where a value came from</span>
            </summary>
            <dl className="gloss">
              {METHODS.map(([m, d]) => (
                <div key={m}>
                  <dt>
                    <MethodTag method={m} />
                  </dt>
                  <dd>{d}</dd>
                </div>
              ))}
            </dl>
          </details>

        <details className="guide" id="h-terms">
          <summary>
            <span className="guide-title">Terms</span>
          </summary>
          <dl className="gloss gloss-text">
            {TERMS.map(([t, d]) => (
              <div key={t}>
                <dt>{t}</dt>
                <dd>{d}</dd>
              </div>
            ))}
          </dl>
        </details>
          <details className="guide" id="h-roles">
            <summary>
              <span className="guide-title">Roles</span>
            </summary>
            <dl className="gloss gloss-text">
              {ROLES.map(([t, d]) => (
                <div key={t}>
                  <dt>{t}</dt>
                  <dd>{d}</dd>
                </div>
              ))}
            </dl>
          </details>
          <details className="guide" id="h-keys">
            <summary>
              <span className="guide-title">Useful keys</span>
            </summary>
            <dl className="gloss">
              {KEYS.map(([k, d]) => (
                <div key={k}>
                  <dt>
                    <Kbd>{k}</Kbd>
                  </dt>
                  <dd>{d}</dd>
                </div>
              ))}
            </dl>
          </details>
          <details className="guide" id="h-trouble">
            <summary>
              <span className="guide-title">When something looks wrong</span>
            </summary>
            <ul className="compact-list">
              <li>
                <strong>Many uncertain fields on a scan:</strong> rescan at 300 dpi, flat and straight, in good light.
                Phone photos work, but scans read better.
              </li>
              <li>
                <strong>Wrong voucher type:</strong> check the company’s GSTIN under Companies; the type is decided from
                its point of view.
              </li>
              <li>
                <strong>A line is wrong or missing:</strong> under Line items, use × to remove a line that is not an
                item (a sub-total or a note read as one); it is kept under “Removed lines” and can be restored. Use
                “Add line” to type in a line the reader missed. Added lines are marked + and are checked like the
                others.
              </li>
              <li>
                <strong>Tally refuses the import:</strong> create the masters listed under the export’s Details first, then
                import again. Details also lists anything left out.
              </li>
              <li>
                <strong>“Service not reachable”:</strong> the Invoice Parser service on the server is not running. Ask
                your Firm Admin to start it.
              </li>
            </ul>
          </details>
      </section>
    </div>
  );
}
