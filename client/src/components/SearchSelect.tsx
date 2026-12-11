import { useEffect, useMemo, useRef, useState } from 'react';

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
        <div className="ssel-pop" onKeyDown={onKeyDown}>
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
