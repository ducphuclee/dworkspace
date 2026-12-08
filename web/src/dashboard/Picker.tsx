import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { ChevronDown, Plus, X } from 'lucide-react';
import Portal from '../components/Portal';
import './picker.css';
import { t } from '../i18n';
import { moveItem } from './layout';

export interface PickerItem {
  value: string;
  label: string;
  icon?: ReactNode;
  hint?: string;
}

// Accent- and case-insensitive match for the search field.
function fold(s: string): string {
  return s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

interface PopupProps {
  anchor: RefObject<HTMLElement>;
  options: PickerItem[];
  selected: string | null;
  ariaLabel: string;
  searchPlaceholder: string;
  searchable: boolean;
  onPick: (value: string) => void;
  /** restoreFocus: true when closing by keyboard, so focus goes back to the button. */
  onClose: (restoreFocus: boolean) => void;
}

// The searchable list shared by Picker and MultiPicker. Portaled, placed under
// its anchor (flipped above when there is no room; a bottom sheet under 640px).
// Without a search field the list root takes focus instead, so the keys still
// reach onKey.
function Popup({ anchor, options, selected, ariaLabel, searchPlaceholder, searchable, onPick, onClose }: PopupProps) {
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const [pos, setPos] = useState<CSSProperties>({});
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(() => Math.max(0, options.findIndex((o) => o.value === selected)));

  const shown = useMemo(() => {
    const q = fold(query.trim());
    return q ? options.filter((o) => fold(o.label).includes(q)) : options;
  }, [options, query]);
  const act = Math.min(active, Math.max(shown.length - 1, 0));

  useLayoutEffect(() => {
    const el = anchor.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (vw <= 640) {
      setPos({ position: 'fixed', left: 8, right: 8, bottom: 8, maxHeight: vh * 0.72 });
      return;
    }
    const width = Math.max(r.width, 240);
    const left = Math.max(8, Math.min(r.left, vw - width - 8));
    const below = vh - r.bottom - 14;
    const above = r.top - 14;
    if (below < 220 && above > below) {
      setPos({ position: 'fixed', left, width, bottom: vh - r.top + 6, maxHeight: above });
    } else {
      setPos({ position: 'fixed', left, width, top: r.bottom + 6, maxHeight: below });
    }
  }, [anchor]);

  useEffect(() => {
    if (searchable) searchRef.current?.focus();
    else rootRef.current?.focus();
  }, [searchable]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('.dpick-item.active')?.scrollIntoView({ block: 'nearest' });
  }, [act]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (rootRef.current?.contains(target) || anchor.current?.contains(target)) return;
      closeRef.current(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [anchor]);

  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive(Math.min(act + 1, Math.max(shown.length - 1, 0)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(Math.max(act - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const item = shown[act];
      if (item) onPick(item.value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose(true);
    } else if (e.key === 'Tab') {
      // Let Tab carry on from the button, so close first and return focus to it.
      onClose(true);
    }
  };

  return (
    <Portal>
      <div ref={rootRef} className="dpick-pop" style={pos} onKeyDown={onKey} tabIndex={-1}>
        {searchable && (
          <input
            ref={searchRef}
            className="dpick-search"
            type="text"
            placeholder={searchPlaceholder}
            aria-label={ariaLabel}
            aria-controls={listId}
            aria-autocomplete="list"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
          />
        )}
        <div ref={listRef} id={listId} role="listbox" aria-label={ariaLabel} className="dpick-list">
          {shown.map((o, i) => {
            const on = o.value === selected;
            return (
              <div
                key={o.value}
                role="option"
                aria-selected={on}
                className={'dpick-item' + (i === act ? ' active' : '') + (on ? ' selected' : '')}
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onPick(o.value)}
              >
                {o.icon != null && <span className="dpick-item-icon">{o.icon}</span>}
                <span>{o.label}</span>
                {o.hint && <span className="dpick-item-hint">{o.hint}</span>}
              </div>
            );
          })}
          {shown.length === 0 && <div className="dpick-empty">{t('No matches')}</div>}
        </div>
      </div>
    </Portal>
  );
}

export function Picker({
  value,
  items,
  onChange,
  placeholder,
  ariaLabel,
  searchPlaceholder,
  searchable = true,
  clearLabel,
  disabled,
  className,
}: {
  value: string;
  items: PickerItem[];
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel: string;
  searchPlaceholder?: string;
  /** Default true. Pass false for short fixed lists (e.g. operators). */
  searchable?: boolean;
  clearLabel?: string;
  disabled?: boolean;
  /** Added to the root .dpick element, for the caller's own layout hooks. */
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const options = useMemo(
    () => (clearLabel !== undefined ? [{ value: '', label: clearLabel }, ...items] : items),
    [clearLabel, items],
  );
  const chosen = value === '' ? undefined : items.find((i) => i.value === value);

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) btnRef.current?.focus();
  };

  return (
    <div className={'dpick' + (className ? ' ' + className : '')}>
      <button
        ref={btnRef}
        type="button"
        className="dpick-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
      >
        {chosen ? (
          <>
            {chosen.icon != null && <span className="dpick-item-icon">{chosen.icon}</span>}
            <span className="dpick-btn-label">{chosen.label}</span>
          </>
        ) : (
          <span className="dpick-placeholder">{placeholder}</span>
        )}
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <Popup
          anchor={btnRef}
          options={options}
          selected={value}
          ariaLabel={ariaLabel}
          searchPlaceholder={searchPlaceholder ?? t('Search…')}
          searchable={searchable}
          onPick={(v) => {
            onChange(v);
            close(true);
          }}
          onClose={close}
        />
      )}
    </div>
  );
}

export function MultiPicker({
  values,
  items,
  onChange,
  addLabel,
  ariaLabel,
  max,
}: {
  values: string[];
  items: PickerItem[];
  onChange: (values: string[]) => void;
  addLabel: string;
  ariaLabel: string;
  max?: number;
}) {
  const [open, setOpen] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);
  const chipEls = useRef<(HTMLDivElement | null)[]>([]);
  const pendingFocus = useRef<number | null>(null);
  // Pointer drag state: kept in a ref for the handlers, mirrored in state for the classes.
  const dragRef = useRef<{ from: number; to: number; x: number; y: number; active: boolean } | null>(null);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);

  useEffect(() => {
    if (pendingFocus.current !== null) {
      chipEls.current[pendingFocus.current]?.focus();
      pendingFocus.current = null;
    }
  });

  const chips = values.map((v) => {
    const it = items.find((i) => i.value === v);
    return { value: v, label: it?.label ?? v, icon: it?.icon };
  });
  const available = items.filter((i) => !values.includes(i.value));
  const full = max !== undefined && values.length >= max;
  const moves = drag !== null && drag.to !== drag.from && drag.to !== drag.from + 1;

  // The slot a pointer over a chip would land in: before it on the left half,
  // after it on the right half. null when the pointer is not over a chip.
  const slotAt = (x: number, y: number): number | null => {
    for (let j = 0; j < values.length; j++) {
      const el = chipEls.current[j];
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        return x < r.left + r.width / 2 ? j : j + 1;
      }
    }
    return null;
  };

  const onChipDown = (i: number, e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('.dpick-chip-x') || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { from: i, to: i, x: e.clientX, y: e.clientY, active: false };
  };

  const onMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    if (!d.active) {
      if (Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) < 5) return;
      d.active = true;
    }
    const to = slotAt(e.clientX, e.clientY) ?? d.to;
    d.to = to;
    setDrag((prev) => (prev && prev.from === d.from && prev.to === to ? prev : { from: d.from, to }));
  };

  const onEnd = (commit: boolean) => {
    const d = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    if (commit && d?.active && d.to !== d.from && d.to !== d.from + 1) {
      onChange(moveItem(values, d.from, d.to));
    }
  };

  const onChipKey = (i: number, e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!e.altKey) return;
    let to: number | null = null;
    if (e.key === 'ArrowLeft' && i > 0) to = i - 1;
    else if (e.key === 'ArrowRight' && i + 1 < values.length) to = i + 2;
    if (to === null) return;
    e.preventDefault();
    pendingFocus.current = to < i ? i - 1 : i + 1;
    onChange(moveItem(values, i, to));
  };

  return (
    <>
      <div
        className="dpick-chips"
        role="list"
        aria-label={ariaLabel}
        onPointerMove={onMove}
        onPointerUp={() => onEnd(true)}
        onPointerCancel={() => onEnd(false)}
      >
        {chips.map((c, i) => (
          <div
            key={c.value}
            ref={(el) => {
              chipEls.current[i] = el;
            }}
            role="listitem"
            tabIndex={0}
            className={
              'dpick-chip' +
              (drag?.from === i ? ' dragging' : '') +
              (drag !== null && moves && drag.to === i ? ' drop-before' : '') +
              (drag !== null && moves && drag.to === chips.length && i === chips.length - 1 ? ' drop-after' : '')
            }
            title={t('Drag to reorder, or Alt+←/→')}
            onPointerDown={(e) => onChipDown(i, e)}
            onKeyDown={(e) => onChipKey(i, e)}
          >
            {c.icon != null && <span className="dpick-item-icon">{c.icon}</span>}
            <span>{c.label}</span>
            <button
              type="button"
              className="dpick-chip-x"
              aria-label={t('Remove {name}', { name: c.label })}
              onClick={() => onChange(values.filter((_, j) => j !== i))}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
      <button
        ref={addRef}
        type="button"
        className="dpick-add"
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={full}
        onClick={() => setOpen((o) => !o)}
      >
        <Plus size={14} aria-hidden="true" /> {addLabel}
      </button>
      {open && (
        <Popup
          anchor={addRef}
          options={available}
          selected={null}
          ariaLabel={ariaLabel}
          searchPlaceholder={t('Search…')}
          searchable
          onPick={(v) => {
            onChange([...values, v]);
            setOpen(false);
            addRef.current?.focus();
          }}
          onClose={(restoreFocus) => {
            setOpen(false);
            if (restoreFocus) addRef.current?.focus();
          }}
        />
      )}
    </>
  );
}

export function Segmented({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: string;
  options: { value: string; label: string; icon?: ReactNode }[];
  onChange: (value: string) => void;
  ariaLabel: string;
}) {
  const btnRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const anyOn = options.some((o) => o.value === value);
  return (
    <div className="dseg" role="radiogroup" aria-label={ariaLabel}>
      {options.map((o, i) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            ref={(el) => {
              btnRefs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on || (!anyOn && i === 0) ? 0 : -1}
            className={'dseg-btn' + (on ? ' on' : '')}
            onClick={() => onChange(o.value)}
            onKeyDown={(e) => {
              if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
              e.preventDefault();
              const dir = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1;
              const next = (i + dir + options.length) % options.length;
              onChange(options[next].value);
              btnRefs.current[next]?.focus();
            }}
          >
            {o.icon}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
