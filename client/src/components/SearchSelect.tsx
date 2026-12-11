import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { computePopoverPlacement, type PopoverPlacement } from './popoverPosition';

function usePopoverPlacement(
  open: boolean,
  rootRef: React.RefObject<HTMLDivElement | null>,
  popRef: React.RefObject<HTMLDivElement | null>,
  dep: number,
): PopoverPlacement {
  const [pos, setPos] = useState<PopoverPlacement>({ left: 0, up: false });

  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const root = rootRef.current;
      const pop = popRef.current;
      if (!root || !pop) return;
      const next = computePopoverPlacement({
        triggerRect: root.getBoundingClientRect(),
        popWidth: pop.offsetWidth,
        popHeight: pop.offsetHeight,
        viewportWidth: document.documentElement.clientWidth,
        viewportHeight: window.innerHeight,
      });
      setPos((prev) => (prev.left === next.left && prev.up === next.up ? prev : next));
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, dep, rootRef, popRef]);

  return pos;
}

export interface SearchOption {
  value: string;
  label: string;
  /** Дополнительный текст (должность, отдел, кол-во задач) */
  sub?: string;
  /** Заголовок группы в выпадающем списке */
  group?: string;
  /** Цветная точка слева от названия */
  color?: string | null;
  /** Короткий бейдж (например, «РП») */
  badge?: string;
  /** Доп. ключевые слова для поиска */
  keywords?: string;
}

interface Props {
  value: string;
  options: SearchOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  /** Если задано и value !== clearValue — показывается кнопка быстрого сброса «×» */
  clearValue?: string;
  ariaLabel?: string;
  title?: string;
  className?: string;
}

const norm = (s: string) => s.toLowerCase().replace(/ё/g, 'е').trim();

export function SearchSelect({
  value,
  options,
  onChange,
  placeholder = 'Выберите…',
  searchPlaceholder = 'Поиск…',
  emptyText = 'Ничего не найдено',
  clearValue,
  ariaLabel,
  title,
  className = '',
}: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const selected = useMemo(() => options.find((o) => o.value === value) || null, [options, value]);

  const filtered = useMemo(() => {
    const q = norm(query);
    if (!q) return options;
    const parts = q.split(/\s+/).filter(Boolean);
    return options.filter((o) => {
      const hay = norm([o.label, o.sub, o.group, o.keywords].filter(Boolean).join(' '));
      return parts.every((p) => hay.includes(p));
    });
  }, [options, query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    const idx = Math.max(0, options.findIndex((o) => o.value === value));
    setActiveIdx(idx);
    requestAnimationFrame(() => inputRef.current?.focus());
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setActiveIdx((i) => (filtered.length ? Math.min(i, filtered.length - 1) : 0));
  }, [filtered.length]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${activeIdx}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx, open]);

  const choose = (v: string) => {
    onChange(v);
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => (filtered.length ? (i + 1) % filtered.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
    } else if (e.key === 'Enter' && filtered[activeIdx]) {
      e.preventDefault();
      choose(filtered[activeIdx].value);
    }
  };

  const canClear = clearValue !== undefined && value !== clearValue;
  const placement = usePopoverPlacement(open, rootRef, popRef, filtered.length);

  // Группируем отфильтрованный список, сохраняя сквозные индексы для клавиатуры
  let lastGroup: string | undefined;

  return (
    <div ref={rootRef} className={`ssel ${open ? 'open' : ''} ${className}`}>
      <button
        type="button"
        className="ssel-trigger"
        onClick={() => setOpen((o) => !o)}
        aria-label={ariaLabel}
        aria-expanded={open}
        title={title || selected?.label || placeholder}
      >
        {selected?.color && <span className="dep-dot" style={{ background: selected.color, width: 8, height: 8 }} />}
        <span className={`ssel-value ${!selected ? 'muted' : ''}`}>{selected ? selected.label : placeholder}</span>
        {canClear && (
          <span
            className="ssel-clear"
            role="button"
            tabIndex={-1}
            title="Сбросить"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); choose(clearValue!); }}
          >
            ×
          </span>
        )}
        <span className="ssel-caret" aria-hidden="true">▾</span>
      </button>

      {open && (
        <div ref={popRef} className={`ssel-pop ${placement.up ? 'up' : ''}`} style={{ left: placement.left }} onKeyDown={onKeyDown}>
          <div className="ssel-search-wrap">
            <input
              ref={inputRef}
              className="ssel-search"
              placeholder={searchPlaceholder}
              value={query}
              onChange={(e) => { setQuery(e.target.value); setActiveIdx(0); }}
            />
          </div>
          <div className="ssel-list" ref={listRef} role="listbox">
            {filtered.length === 0 && <div className="ssel-empty">{emptyText}</div>}
            {filtered.map((o, idx) => {
              const showGroup = o.group && o.group !== lastGroup;
              lastGroup = o.group;
              return (
                <div key={o.value}>
                  {showGroup && <div className="ssel-group">{o.group}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={o.value === value}
                    data-idx={idx}
                    className={`ssel-opt ${o.value === value ? 'selected' : ''} ${idx === activeIdx ? 'active' : ''}`}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => choose(o.value)}
                  >
                    {o.color && <span className="dep-dot" style={{ background: o.color, width: 8, height: 8 }} />}
                    <span className="ssel-opt-main">
                      <span className="ssel-opt-label">{o.label}</span>
                      {o.badge && <span className="chip accent lead-chip">{o.badge}</span>}
                    </span>
                    {o.sub && <span className="ssel-opt-sub">{o.sub}</span>}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

interface MultiProps {
  values: string[];
  options: SearchOption[];
  onChange: (values: string[]) => void;
  allLabel: string;
  countLabel: (n: number) => string;
  searchPlaceholder?: string;
  emptyText?: string;
  ariaLabel?: string;
  title?: string;
  className?: string;
}

export function MultiSearchSelect({
  values,
  options,
  onChange,
  allLabel,
  countLabel,
  searchPlaceholder = 'Поиск…',
  emptyText = 'Ничего не найдено',
  ariaLabel,
  title,
  className = '',
}: MultiProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const selectedSet = useMemo(() => new Set(values), [values]);
  const selectedOpts = useMemo(() => options.filter((o) => selectedSet.has(o.value)), [options, selectedSet]);

  const filtered = useMemo(() => {
    const q = norm(query);
    if (!q) return options;
    const parts = q.split(/\s+/).filter(Boolean);
    return options.filter((o) => {
      const hay = norm([o.label, o.sub, o.group, o.keywords].filter(Boolean).join(' '));
      return parts.every((p) => hay.includes(p));
    });
  }, [options, query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIdx(0);
    requestAnimationFrame(() => inputRef.current?.focus());
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open]);

  useEffect(() => {
    setActiveIdx((i) => (filtered.length ? Math.min(i, filtered.length - 1) : 0));
  }, [filtered.length]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${activeIdx}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx, open]);

  const toggleVal = (v: string) => {
    const next = new Set(values);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    onChange([...next]);
  };

  const selectFiltered = () => {
    const next = new Set(values);
    for (const o of filtered) next.add(o.value);
    onChange([...next]);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => (filtered.length ? (i + 1) % filtered.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
    } else if (e.key === 'Enter' && filtered[activeIdx]) {
      e.preventDefault();
      toggleVal(filtered[activeIdx].value);
    }
  };

  const triggerText = values.length === 0
    ? allLabel
    : values.length === 1
      ? (selectedOpts[0]?.label || countLabel(1))
      : countLabel(values.length);
  const triggerTitle = title
    || (selectedOpts.length ? selectedOpts.map((o) => o.label).join(', ') : allLabel);
  const placement = usePopoverPlacement(open, rootRef, popRef, filtered.length);

  let lastGroup: string | undefined;

  return (
    <div ref={rootRef} className={`ssel ${open ? 'open' : ''} ${className}`}>
      <button
        type="button"
        className="ssel-trigger"
        onClick={() => setOpen((o) => !o)}
        aria-label={ariaLabel}
        aria-expanded={open}
        title={triggerTitle}
      >
        {values.length === 1 && selectedOpts[0]?.color && (
          <span className="dep-dot" style={{ background: selectedOpts[0].color, width: 8, height: 8 }} />
        )}
        <span className="ssel-value">{triggerText}</span>
        {values.length > 0 && (
          <span
            className="ssel-clear"
            role="button"
            tabIndex={-1}
            title="Сбросить выбор"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); onChange([]); }}
          >
            ×
          </span>
        )}
        <span className="ssel-caret" aria-hidden="true">▾</span>
      </button>

      {open && (
        <div ref={popRef} className={`ssel-pop ${placement.up ? 'up' : ''}`} style={{ left: placement.left }} onKeyDown={onKeyDown}>
          <div className="ssel-search-wrap">
            <input
              ref={inputRef}
              className="ssel-search"
              placeholder={searchPlaceholder}
              value={query}
              onChange={(e) => { setQuery(e.target.value); setActiveIdx(0); }}
            />
            <div className="ssel-multi-bar">
              <button type="button" className="ssel-multi-act" disabled={!filtered.length} onClick={selectFiltered}>
                Выбрать {query.trim() ? `найденные (${filtered.length})` : `все (${options.length})`}
              </button>
              <button type="button" className="ssel-multi-act" disabled={!values.length} onClick={() => onChange([])}>
                Сбросить{values.length ? ` (${values.length})` : ''}
              </button>
            </div>
          </div>
          <div className="ssel-list" ref={listRef} role="listbox" aria-multiselectable="true">
            {filtered.length === 0 && <div className="ssel-empty">{emptyText}</div>}
            {filtered.map((o, idx) => {
              const showGroup = o.group && o.group !== lastGroup;
              lastGroup = o.group;
              const checked = selectedSet.has(o.value);
              return (
                <div key={o.value}>
                  {showGroup && <div className="ssel-group">{o.group}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={checked}
                    data-idx={idx}
                    className={`ssel-opt ${checked ? 'selected' : ''} ${idx === activeIdx ? 'active' : ''}`}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => toggleVal(o.value)}
                  >
                    <input type="checkbox" className="ssel-check" checked={checked} readOnly tabIndex={-1} />
                    {o.color && <span className="dep-dot" style={{ background: o.color, width: 8, height: 8 }} />}
                    <span className="ssel-opt-main">
                      <span className="ssel-opt-label">{o.label}</span>
                      {o.badge && <span className="chip accent lead-chip">{o.badge}</span>}
                    </span>
                    {o.sub && <span className="ssel-opt-sub">{o.sub}</span>}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
