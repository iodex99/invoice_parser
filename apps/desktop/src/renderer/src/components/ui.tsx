import type { DocumentStatus, FieldStatus, Method } from '@invoice-parser/shared-types';
import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { DOC_STATUS_LABEL, METHOD_LABEL, STATUS_LABEL } from '../lib/fields';
import { createGate } from '../lib/gate';
import { Icon, type IconName } from './Icon';

export { DOC_STATUS_LABEL } from '../lib/fields';

type Variant = 'primary' | 'secondary' | 'danger' | 'ghost';

export function Button({
  variant = 'secondary',
  small,
  busy,
  children,
  className,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; small?: boolean; busy?: boolean }): ReactNode {
  return (
    <button
      type="button"
      {...rest}
      disabled={rest.disabled || busy}
      aria-busy={busy || undefined}
      className={`btn btn-${variant}${small ? ' btn-sm' : ''}${className ? ` ${className}` : ''}`}
    >
      {busy ? <span className="spinner" aria-hidden /> : null}
      {children}
    </button>
  );
}

/** A row action shown as an icon only (Edit, Delete): its name is the tooltip and what screen readers say. */
export function IconButton({
  icon,
  label,
  danger,
  busy,
  disabled,
  onClick,
}: {
  icon: IconName;
  label: string;
  danger?: boolean;
  busy?: boolean;
  disabled?: boolean;
  onClick: () => void;
}): ReactNode {
  return (
    <button
      type="button"
      className={`icon-btn row-icon${danger ? ' icon-btn-danger' : ''}`}
      aria-label={label}
      title={label}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      onClick={onClick}
    >
      {busy ? <span className="spinner" aria-hidden /> : <Icon name={icon} size={16} />}
    </button>
  );
}

export function Kbd({ children }: { children: ReactNode }): ReactNode {
  return <kbd className="kbd">{children}</kbd>;
}

export function ErrorBox({ message, onRetry }: { message: string | null | undefined; onRetry?: () => void }): ReactNode {
  if (!message) return null;
  return (
    <div className="alert alert-error" role="alert">
      <span>{message}</span>
      {onRetry ? (
        <Button small onClick={onRetry}>
          Retry
        </Button>
      ) : null}
    </div>
  );
}

export function Notice({
  kind = 'info',
  children,
}: {
  kind?: 'info' | 'warning' | 'error' | 'success';
  children: ReactNode;
}): ReactNode {
  return (
    <div className={`alert alert-${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
      <div className="alert-body">{children}</div>
    </div>
  );
}

export function Loading({ label = 'Loading…' }: { label?: string }): ReactNode {
  return (
    <div className="loading" role="status">
      <span className="spinner" aria-hidden /> {label}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }): ReactNode {
  return <div className="empty">{children}</div>;
}


export function DocStatusBadge({ status }: { status: DocumentStatus }): ReactNode {
  return <span className={`badge doc-${status}`}>{DOC_STATUS_LABEL[status] ?? status}</span>;
}

export function FieldStatusBadge({ status }: { status: FieldStatus }): ReactNode {
  return <span className={`badge fs-${status}`}>{STATUS_LABEL[status] ?? status}</span>;
}

export function MethodTag({ method }: { method: Method | null }): ReactNode {
  if (!method) return <span className="method method-none">—</span>;
  return <span className={`method method-${method}`}>{METHOD_LABEL[method] ?? method}</span>;
}

export function Modal({
  title,
  onClose,
  children,
  footer,
  wide,
  closable = true,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  /** false: no close button, and Escape or a click outside does nothing (work that cannot be left half done) */
  closable?: boolean;
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>(
      'input:enabled, select:enabled, textarea:enabled, button:enabled:not([data-close]), [tabindex]:not([tabindex="-1"])',
    );
    (first ?? ref.current)?.focus();
    return () => prev?.focus?.();
  }, []);
  // on the page itself: inside a screen it would be placed, dimmed and cut by the screen's own box
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => closable && e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        className={`modal${wide ? ' modal-wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            if (closable) onClose();
          }
          if (e.key === 'Tab' && ref.current) {
            const items = [
              ...ref.current.querySelectorAll<HTMLElement>(
                'input, select, textarea, button, a[href], [tabindex]:not([tabindex="-1"])',
              ),
            ].filter((el) => !el.hasAttribute('disabled'));
            if (!items.length) return;
            const first = items[0]!;
            const last = items[items.length - 1]!;
            if (e.shiftKey && document.activeElement === first) {
              e.preventDefault();
              last.focus();
            } else if (!e.shiftKey && document.activeElement === last) {
              e.preventDefault();
              first.focus();
            }
          }
        }}
      >
        <div className="modal-head">
          <h2 id={titleId}>{title}</h2>
          {closable ? (
            <button type="button" className="icon-btn" aria-label="Close" data-close onClick={onClose}>
              ×
            </button>
          ) : null}
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}

/** Ask for a short reason (reject / exclude) or a confirmation. */
export function PromptDialog({
  title,
  label,
  confirmLabel,
  danger,
  initial = '',
  requireText,
  password,
  onSubmit,
  onClose,
  children,
}: {
  title: string;
  label?: string;
  confirmLabel: string;
  danger?: boolean;
  initial?: string;
  requireText?: boolean;
  password?: boolean;
  onSubmit: (text: string) => Promise<void> | void;
  onClose: () => void;
  children?: ReactNode;
}): ReactNode {
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  // Enter in the field submits the form (it has no submit button) even while the confirm button shows busy
  const [gate] = useState(createGate);
  const id = useId();
  const submit = async (): Promise<void> => {
    if (requireText && !text.trim()) return;
    setBusy(true);
    try {
      await gate.run(async () => onSubmit(text.trim()));
    } finally {
      setBusy(gate.busy);
    }
  };
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant={danger ? 'danger' : 'primary'}
            busy={busy}
            disabled={requireText && !text.trim()}
            onClick={() => void submit()}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
      {label ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <label htmlFor={id} className="label">
            {label}
          </label>
          <input
            id={id}
            className="input"
            type={password ? 'password' : 'text'}
            value={text}
            maxLength={500}
            autoComplete="off"
            onChange={(e) => setText(e.target.value)}
          />
        </form>
      ) : null}
    </Modal>
  );
}

export function TextField({
  label,
  value,
  onChange,
  type = 'text',
  required,
  autoFocus,
  placeholder,
  hint,
  maxLength,
  autoComplete = 'off',
  pattern,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  required?: boolean;
  autoFocus?: boolean;
  placeholder?: string;
  hint?: string;
  maxLength?: number;
  autoComplete?: string;
  pattern?: string;
  disabled?: boolean;
}): ReactNode {
  const id = useId();
  return (
    <div className="form-row">
      <label htmlFor={id} className="label">
        {label}
        {required ? <span aria-hidden> *</span> : null}
      </label>
      <input
        id={id}
        className="input"
        type={type}
        value={value}
        required={required}
        autoFocus={autoFocus}
        placeholder={placeholder}
        maxLength={maxLength}
        autoComplete={autoComplete}
        pattern={pattern}
        disabled={disabled}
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

export function SelectField<T extends string>({
  label,
  value,
  onChange,
  options,
  disabled,
}: {
  label: string;
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
  disabled?: boolean;
}): ReactNode {
  const id = useId();
  return (
    <div className="form-row">
      <label htmlFor={id} className="label">
        {label}
      </label>
      <select id={id} className="input" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

export function PageHeader({
  title,
  actions,
  sub,
  back,
}: {
  title: string;
  actions?: ReactNode;
  sub?: ReactNode;
  /** A link to the screen this one belongs to, shown above the title. */
  back?: { label: string; onClick: () => void };
}): ReactNode {
  return (
    <div className="page-head">
      <div>
        {back ? (
          <button type="button" className="link crumb" onClick={back.onClick}>
            <span aria-hidden>{'\u2190'}</span> {back.label}
          </button>
        ) : null}
        <h1>{title}</h1>
        {sub ? <div className="sub">{sub}</div> : null}
      </div>
      {actions ? <div className="actions">{actions}</div> : null}
    </div>
  );
}

/** Makes a whole table row open its item. Buttons, boxes and links in the row keep their own click, and dragging to
 * select text does not open it. The row still needs a real link or button for the keyboard. */
export function rowOpens(open: () => void): { className: string; onClick: (e: MouseEvent<HTMLElement>) => void } {
  return {
    className: 'row-open',
    onClick: (e) => {
      if ((e.target as HTMLElement).closest('button, a, input, select, textarea, label, summary, [role="menu"]')) return;
      if (window.getSelection()?.toString()) return;
      open();
    },
  };
}

/** A table heading that sorts by its column; clicking again turns the order round. */
export function SortHeading({
  label,
  state,
  onSort,
  className,
}: {
  label: string;
  state: 'ascending' | 'descending' | 'none';
  onSort: () => void;
  className?: string;
}): ReactNode {
  return (
    <th aria-sort={state} className={className}>
      <button type="button" className="th-sort" onClick={onSort} title={`Sort by ${label.toLowerCase()}`}>
        {label}
        <span className="th-sort-arrow" aria-hidden>
          {state === 'ascending' ? '↑' : state === 'descending' ? '↓' : '↕'}
        </span>
      </button>
    </th>
  );
}
