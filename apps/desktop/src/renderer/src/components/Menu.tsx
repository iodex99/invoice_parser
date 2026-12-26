/**
 * The "⋯" button on a row or a bar: everything that is not the usual next step, behind one button, so a list shows
 * its contents rather than its buttons. Arrow keys move, Esc closes, and the focus goes back to the button.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from './Icon';

export interface MenuAction {
  label: string;
  icon?: IconName;
  danger?: boolean;
  disabled?: boolean;
  /** Said under the label: a shortcut, or why it cannot be used now. */
  hint?: string;
  onSelect: () => void;
}

const GAP = 4;

export function MenuButton({
  label,
  text,
  items,
  busy,
}: {
  /** What the button is for, e.g. "More for Scanned bills". */
  label: string;
  /** Written on the button next to the dots; left out on table rows. */
  text?: string;
  items: (MenuAction | null | false | undefined)[];
  busy?: boolean;
}): ReactNode {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<{ top: number; right: number } | null>(null);
  const actions = items.filter((x): x is MenuAction => !!x);

  const close = (refocus: boolean): void => {
    setOpen(false);
    setAt(null);
    if (refocus) button.current?.focus();
  };

  // placed by the button, above it when there is no room below; on the page itself, so no table can clip it
  useLayoutEffect(() => {
    if (!open || !button.current || !menu.current) return;
    const b = button.current.getBoundingClientRect();
    const h = menu.current.offsetHeight;
    const below = b.bottom + GAP;
    setAt({
      top: below + h > window.innerHeight - 8 ? Math.max(8, b.top - GAP - h) : below,
      right: Math.max(8, window.innerWidth - b.right),
    });
  }, [open]);
  // only once it is placed: something still hidden cannot take the focus
  useEffect(() => {
    if (open && at) menu.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
  }, [open, at]);

  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent): void => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !button.current?.contains(t)) close(false);
    };
    const away = (): void => close(false);
    window.addEventListener('mousedown', outside);
    window.addEventListener('scroll', away, true);
    window.addEventListener('resize', away);
    return () => {
      window.removeEventListener('mousedown', outside);
      window.removeEventListener('scroll', away, true);
      window.removeEventListener('resize', away);
    };
  }, [open]);

  if (!actions.length) return null;

  const onKeyDown = (e: KeyboardEvent): void => {
    e.stopPropagation(); // the review screen's one-letter shortcuts
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      close(true);
      return;
    }
    const all = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])];
    const i = all.indexOf(document.activeElement as HTMLElement);
    const to =
      e.key === 'ArrowDown' ? i + 1 : e.key === 'ArrowUp' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : null;
    if (to === null || !all.length) return;
    e.preventDefault();
    all[(to + all.length) % all.length]?.focus();
  };

  const firstDanger = actions.findIndex((a) => a.danger);
  return (
    <>
      <button
        ref={button}
        type="button"
        className={text ? 'btn btn-secondary btn-sm more-btn' : 'icon-btn row-icon more-btn'}
        aria-label={label}
        title={text ? undefined : label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        disabled={busy}
        onClick={() => (open ? close(false) : setOpen(true))}
      >
        {busy ? <span className="spinner" aria-hidden /> : <Icon name="more" size={18} />}
        {text}
      </button>
      {open
        ? createPortal(
            <div
              ref={menu}
              id={id}
              role="menu"
              aria-label={label}
              className="menu row-menu"
              style={at ? { top: at.top, right: at.right } : { top: 0, right: 0, visibility: 'hidden' }}
              onKeyDown={onKeyDown}
              onClick={(e) => e.stopPropagation()}
            >
              {actions.map((a, i) => (
                <div key={a.label} role="none">
                  {i === firstDanger && i > 0 ? <div className="menu-sep" role="separator" /> : null}
                  <button
                    type="button"
                    role="menuitem"
                    className={`menu-item${a.danger ? ' menu-danger' : ''}`}
                    disabled={a.disabled}
                    onClick={() => {
                      close(true); // first, so a dialog the action opens gives the focus back to the button
                      a.onSelect();
                    }}
                  >
                    {a.icon ? <Icon name={a.icon} size={16} /> : null}
                    <span className="menu-text">
                      {a.label}
                      {a.hint ? <span className="menu-hint">{a.hint}</span> : null}
                    </span>
                  </button>
                </div>
              ))}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
