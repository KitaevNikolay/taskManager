// Активность сотрудников за период: учтённое время и изменения задач (статусы, стадии, прочие поля).
// Данные собирает сервер из Б24 (task.elapseditem + tasks.task.history), комментарии не учитываются.
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  addDays, api, fmtDateTime, fmtDuration, fmtYmd, fmtYmdShort, isWeekend, toYmd,
  type ActKind, type ActTask, type ActivityReport, type Employee,
} from '../api';
import { useApp } from '../App';
import { Avatar } from '../components/TaskCard';

type Preset = 'lastWeek' | 'week' | 'lastMonth' | 'month' | 'custom';
const PRESETS: { id: Preset; label: string }[] = [
  { id: 'lastWeek', label: 'Прошлая неделя' },
  { id: 'week', label: 'Эта неделя' },
  { id: 'lastMonth', label: 'Прошлый месяц' },
  { id: 'month', label: 'Этот месяц' },
  { id: 'custom', label: 'Период' },
];

const todayYmd = () => toYmd(new Date().toISOString());

function presetRange(p: Preset): [string, string] {
  const t = todayYmd();
  const mon = addDays(t, -((new Date(t + 'T00:00:00Z').getUTCDay() + 6) % 7));
  const first = t.slice(0, 8) + '01';
  if (p === 'lastWeek') return [addDays(mon, -7), addDays(mon, -1)];
  if (p === 'week') return [mon, t];
  if (p === 'month') return [first, t];
  const prevLast = addDays(first, -1);
  return [prevLast.slice(0, 8) + '01', prevLast];
}

const WD = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
const weekday = (ymd: string) => WD[new Date(ymd + 'T00:00:00Z').getUTCDay()];
const hours = (sec: number) => Math.round((sec / 3600) * 100) / 100;

const KIND_LABEL: Record<ActKind, string> = { time: 'Учёт времени', status: 'Статус', stage: 'Стадия', new: 'Создание', other: 'Изменение' };

// Цвет сотрудника — по его месту в общем списке, а не в отчёте: при смене фильтра цвета не «переезжают».
// Палитра на 8 цветов; девятый и дальше — серые «прочие».
const SLOTS = 8;

/** Круглые деления оси: 0, шаг 1/2/5×10ⁿ */
function niceTicks(max: number, count = 4) {
  if (max <= 0) return { top: count, ticks: Array.from({ length: count + 1 }, (_, i) => i) };
  const raw = max / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw)!;
  const top = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(Math.round(v * 100) / 100);
  return { top, ticks };
}

interface Tip { x: number; y: number; flip: boolean; content: ReactNode }

function useTip(wrap: React.RefObject<HTMLDivElement | null>) {
  const [tip, setTip] = useState<Tip | null>(null);
  const show = (el: HTMLElement, content: ReactNode, at: 'top' | 'middle' = 'top') => {
    const w = wrap.current?.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (!w) return;
    const x = r.left - w.left + r.width / 2;
    setTip({ x, y: at === 'top' ? 8 : r.top - w.top + r.height / 2, flip: x > w.width / 2, content });
  };
  const node = tip && (
    <div className="viz-tip" style={{ left: tip.x, top: tip.y, transform: `translate(${tip.flip ? 'calc(-100% - 14px)' : '14px'}, ${tip.y > 8 ? '-50%' : '0'})` }}>
      {tip.content}
    </div>
  );
  return { show, hide: () => setTip(null), node };
}

function TipRows({ title, total, rows }: { title: string; total?: number; rows: { key: number; color: string; name: string; sec: number }[] }) {
  return (
    <>
      <div className="viz-tip-title">{title}</div>
      {total !== undefined && rows.length > 1 && <div className="viz-tip-total"><b>{fmtDuration(total)}</b> <span className="muted">всего</span></div>}
      {rows.map((r) => (
        <div key={r.key} className="viz-tip-row">
          <span className="viz-key" style={{ background: r.color }} />
          <b>{fmtDuration(r.sec)}</b>
          <span className="muted">{r.name}</span>
        </div>
      ))}
    </>
  );
}

interface Series { emps: number[]; color: (id: number) => string; name: (id: number) => string }

function Legend({ emps, color, name }: Series) {
  if (emps.length < 2) return null;
  const shown = emps.filter((_, i) => i < SLOTS);
  const rest = emps.length - shown.length;
  return (
    <div className="viz-legend">
      {shown.map((e) => <span key={e}><i style={{ background: color(e) }} />{name(e)}</span>)}
      {rest > 0 && <span><i style={{ background: 'var(--s-other)' }} />Другие ({rest})</span>}
    </div>
  );
}

/** Столбцы «часы по дням», сегменты — сотрудники */
function DayChart({ days, daily, emps, color, name }: Series & { days: string[]; daily: ActivityReport['daily'] }) {
  const wrap = useRef<HTMLDivElement>(null);
  const tip = useTip(wrap);
  const [hover, setHover] = useState<string | null>(null);
  const totals = days.map((d) => emps.reduce((s, e) => s + (daily[e]?.[d] || 0), 0));
  const { top, ticks } = niceTicks(Math.max(0, ...totals) / 3600);
  const dense = days.length > 16;
  const showLabel = (d: string, i: number) => !dense || i === 0 || weekday(d) === 'Пн';

  const onDay = (el: HTMLElement, d: string, i: number) => {
    setHover(d);
    const rows = emps.filter((e) => daily[e]?.[d]).map((e) => ({ key: e, color: color(e), name: name(e), sec: daily[e][d] }));
    const title = `${weekday(d)}, ${fmtYmd(d)}`;
    tip.show(el, rows.length ? <TipRows title={title} total={totals[i]} rows={rows} /> : <><div className="viz-tip-title">{title}</div><div className="muted">Время не учтено</div></>);
  };
  const leave = () => { setHover(null); tip.hide(); };

  return (
    <div className="viz" ref={wrap} onPointerLeave={leave}>
      <div className="dch">
        <div className="dch-y nums">
          {ticks.map((t) => <span key={t} style={{ bottom: `${(t / top) * 100}%` }}>{t} ч</span>)}
        </div>
        <div className="dch-plot">
          {ticks.map((t) => <div key={t} className={`dch-grid ${t === 0 ? 'base' : ''}`} style={{ bottom: `${(t / top) * 100}%` }} />)}
          <div className="dch-cols">
            {days.map((d, i) => (
              <div
                key={d}
                className={`dch-col ${isWeekend(d) ? 'weekend' : ''} ${hover === d ? 'hover' : ''}`}
                tabIndex={0}
                aria-label={`${weekday(d)}, ${fmtYmd(d)}: ${totals[i] ? fmtDuration(totals[i]) : 'время не учтено'}`}
                onPointerEnter={(e) => onDay(e.currentTarget, d, i)}
                onFocus={(e) => onDay(e.currentTarget, d, i)}
                onBlur={leave}
              >
                {totals[i] > 0 && (
                  <div className="dch-stack" style={{ height: `${(totals[i] / 3600 / top) * 100}%` }}>
                    {emps.filter((e) => daily[e]?.[d]).map((e) => <div key={e} style={{ flexGrow: daily[e][d], background: color(e) }} />)}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="dch-x">
        {days.map((d, i) => (
          <span key={d} className={isWeekend(d) ? 'we' : ''}>{showLabel(d, i) ? (dense ? fmtYmdShort(d) : <>{weekday(d)}<br />{fmtYmdShort(d)}</>) : ''}</span>
        ))}
      </div>
      {tip.node}
    </div>
  );
}

/** Горизонтальные полосы: задачи с наибольшим учтённым временем */
function TopTasks({ tasks, emps, color, name, onOpen }: Series & { tasks: ActTask[]; onOpen: (t: ActTask) => void }) {
  const wrap = useRef<HTMLDivElement>(null);
  const tip = useTip(wrap);
  const top = tasks.filter((t) => t.seconds > 0).sort((a, b) => b.seconds - a.seconds).slice(0, 10);
  if (!top.length) return <div className="muted viz-empty">За период время не учитывалось</div>;
  const max = top[0].seconds;
  const segs = (t: ActTask) => emps.filter((e) => t.perEmp[e]?.seconds).map((e) => ({ key: e, color: color(e), name: name(e), sec: t.perEmp[e].seconds }));
  return (
    <div className="viz" ref={wrap} onPointerLeave={tip.hide}>
      <div className="tbar">
        {top.map((t) => (
          <Fragment key={t.id}>
            <button className="link tbar-label" title={t.title} onClick={() => onOpen(t)}>{t.title}</button>
            <div
              className="tbar-track"
              tabIndex={0}
              aria-label={`${t.title}: ${fmtDuration(t.seconds)}`}
              onPointerEnter={(e) => tip.show(e.currentTarget.firstElementChild as HTMLElement, <TipRows title={`#${t.id} ${t.title}`} total={t.seconds} rows={segs(t)} />, 'middle')}
              onFocus={(e) => tip.show(e.currentTarget.firstElementChild as HTMLElement, <TipRows title={`#${t.id} ${t.title}`} total={t.seconds} rows={segs(t)} />, 'middle')}
              onBlur={tip.hide}
            >
              <div className="tbar-bar" style={{ width: `${(t.seconds / max) * 100}%` }}>
                {segs(t).map((s) => <div key={s.key} style={{ flexGrow: s.sec, background: s.color }} />)}
              </div>
              <span className="tbar-val nums">{fmtDuration(t.seconds)}</span>
            </div>
          </Fragment>
        ))}
      </div>
      {tip.node}
    </div>
  );
}

function Counts({ c }: { c: { status: number; stage: number; other: number } }) {
  const z = (n: number) => (n ? n : <span className="muted">—</span>);
  return <><td className="nums">{z(c.status)}</td><td className="nums">{z(c.stage)}</td><td className="nums">{z(c.other)}</td></>;
}

async function exportXlsx(r: ActivityReport, name: (id: number) => string) {
  const { default: writeExcelFile } = await import('write-excel-file/browser');
  const head = (cols: string[]) => cols.map((v) => ({ value: v, fontWeight: 'bold' as const, backgroundColor: '#E8F0FE' }));
  const num = (v: number) => ({ value: v, type: Number });
  const tasks = r.tasks.flatMap((t) =>
    Object.entries(t.perEmp).map(([e, c]) => [
      num(t.id), t.title, t.group || '', t.status, name(Number(e)), num(hours(c.seconds)), num(c.entries), num(c.status), num(c.stage), num(c.other),
    ]),
  );
  const events = r.tasks
    .flatMap((t) => t.events.map((ev) => ({ t, ev })))
    .sort((a, b) => Date.parse(a.ev.at) - Date.parse(b.ev.at))
    .map(({ t, ev }) => [fmtDateTime(ev.at), name(ev.emp), num(t.id), t.title, KIND_LABEL[ev.kind], ev.text, ev.kind === 'time' ? num(Math.round((ev.seconds || 0) / 60)) : null]);
  const days = r.days.map((d) => [fmtYmd(d), ...r.employees.map((e) => num(hours(r.daily[e]?.[d] || 0))), num(hours(r.employees.reduce((s, e) => s + (r.daily[e]?.[d] || 0), 0)))]);
  await writeExcelFile([
    {
      data: [head(['ID', 'Задача', 'Группа', 'Статус', 'Сотрудник', 'Часы', 'Записей времени', 'Смен статуса', 'Смен стадии', 'Прочих изменений']), ...tasks] as any,
      sheet: 'Задачи',
      columns: [{ width: 9 }, { width: 60 }, { width: 22 }, { width: 16 }, { width: 28 }, { width: 8 }, { width: 10 }, { width: 10 }, { width: 10 }, { width: 10 }],
      stickyRowsCount: 1,
    },
    {
      data: [head(['Когда', 'Сотрудник', 'ID', 'Задача', 'Тип', 'Что сделано', 'Минут']), ...events] as any,
      sheet: 'События',
      columns: [{ width: 14 }, { width: 28 }, { width: 9 }, { width: 50 }, { width: 14 }, { width: 70 }, { width: 8 }],
      stickyRowsCount: 1,
    },
    {
      data: [head(['Дата', ...r.employees.map(name), 'Итого']), ...days] as any,
      sheet: 'Часы по дням',
      columns: [{ width: 12 }, ...r.employees.map(() => ({ width: 18 })), { width: 10 }],
      stickyRowsCount: 1,
    },
  ]).toFile(`активность ${r.from} — ${r.to}.xlsx`);
}

type TimeFilter = 'all' | 'with' | 'without';

export function ActivityPage() {
  const { employees, openTask, toast } = useApp();
  const [preset, setPreset] = useState<Preset>('lastWeek');
  const [range, setRange] = useState<[string, string]>(() => presetRange('lastWeek'));
  const [emp, setEmp] = useState<number | null>(() => Number(new URLSearchParams(location.hash.split('?')[1] || '').get('employee')) || null);
  const [data, setData] = useState<ActivityReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [timeFilter, setTimeFilter] = useState<TimeFilter>('all');
  const reqId = useRef(0);
  const [from, to] = range;
  const valid = !!from && !!to && from <= to;

  const load = (refresh = false) => {
    if (!valid) return;
    const id = ++reqId.current;
    setLoading(true);
    setError('');
    api
      .get<ActivityReport>(`/activity?from=${from}&to=${to}${emp ? `&employee=${emp}` : ''}${refresh ? '&refresh=1' : ''}`)
      .then((r) => { if (id === reqId.current) { setData(r); setOpen(new Set()); } })
      .catch((e) => { if (id === reqId.current) setError(e.message); })
      .finally(() => { if (id === reqId.current) setLoading(false); });
  };
  useEffect(() => load(), [from, to, emp]); // eslint-disable-line react-hooks/exhaustive-deps

  const pickPreset = (p: Preset) => {
    setPreset(p);
    if (p !== 'custom') setRange(presetRange(p));
  };

  const byId = useMemo(() => new Map(employees.map((e, i) => [e.id, { e, i }])), [employees]);
  const name = (id: number) => byId.get(id)?.e.name || `#${id}`;
  const color = (id: number) => {
    const i = byId.get(id)?.i ?? -1;
    return i >= 0 && i < SLOTS ? `var(--s${i + 1})` : 'var(--s-other)';
  };
  // Порядок как в списке сотрудников — тот же, что у цветов
  const emps = useMemo(
    () => (data ? [...data.employees].sort((a, b) => (byId.get(a)?.i ?? 999) - (byId.get(b)?.i ?? 999)) : []),
    [data, byId],
  );
  const series: Series = { emps, color, name };
  const many = emps.length > 1;

  const sum = useMemo(() => {
    const s = { seconds: 0, status: 0, stage: 0, other: 0 };
    for (const e of emps) {
      const t = data?.totals[e];
      if (!t) continue;
      s.seconds += t.seconds;
      s.status += t.status;
      s.stage += t.stage;
      s.other += t.other;
    }
    return s;
  }, [data, emps]);
  const tasks = data?.tasks || [];
  const noTime = tasks.filter((t) => !t.seconds).length;
  const shownTasks = tasks.filter((t) => (timeFilter === 'with' ? t.seconds > 0 : timeFilter === 'without' ? !t.seconds : true));

  const openCard = (t: ActTask) => (t.local ? openTask(t.id) : window.open(t.url, '_blank', 'noreferrer'));
  const toggle = (id: number) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <div className="page page-wide">
      <div className="page-head">
        <h1>Активность</h1>
        <span className="muted">учтённое время и изменения задач (статусы, стадии, поля) · комментарии не учитываются</span>
      </div>

      <div className="act-filters">
        <div className="seg">
          {PRESETS.map((p) => <button key={p.id} className={preset === p.id ? 'active' : ''} onClick={() => pickPreset(p.id)}>{p.label}</button>)}
        </div>
        {preset === 'custom' ? (
          <span className="row">
            <input type="date" value={from} max={to || undefined} onChange={(e) => setRange([e.target.value, to])} />
            —
            <input type="date" value={to} min={from || undefined} onChange={(e) => setRange([from, e.target.value])} />
          </span>
        ) : (
          <span className="muted nums">{fmtYmd(from)} — {fmtYmd(to)}</span>
        )}
        <select value={emp ?? ''} onChange={(e) => setEmp(Number(e.target.value) || null)}>
          <option value="">Все сотрудники</option>
          {employees.map((e: Employee) => <option key={e.id} value={e.id}>{e.name}</option>)}
        </select>
        <span className="act-filters-right">
          {loading && <span className="muted small">Собираю данные из Битрикс24…</span>}
          {data && !loading && <span className="muted small" title="Отчёт кешируется: прошедший период — на 30 мин, текущий — на 3 мин">данные на {fmtDateTime(data.generatedAt)}</span>}
          <button className="btn sm" onClick={() => load(true)} disabled={loading || !valid}>Обновить</button>
          <button className="btn sm" disabled={!data || loading} onClick={() => data && exportXlsx({ ...data, employees: emps }, name).catch((e) => toast(e.message, 'error'))}>XLSX</button>
        </span>
      </div>

      {!valid && <div className="form-hint">Начало периода должно быть не позже окончания</div>}
      {error && <div className="card danger-text">{error}</div>}
      {!employees.length && <div className="card muted">Добавьте сотрудников на странице «Сотрудники» — отчёт строится по ним</div>}

      {data && (
        <div className={`act-body ${loading ? 'stale' : ''}`}>
          <div className="act-stats">
            <div className="card act-stat"><span>Учтено времени</span><b>{fmtDuration(sum.seconds)}</b></div>
            <div className="card act-stat"><span>Задач с активностью</span><b>{tasks.length}</b>{noTime > 0 && <small className="muted">из них без учёта времени: {noTime}</small>}</div>
            <div className="card act-stat"><span>Смен статуса</span><b>{sum.status}</b></div>
            <div className="card act-stat"><span>Смен стадии</span><b>{sum.stage}</b></div>
            <div className="card act-stat"><span>Других изменений</span><b>{sum.other}</b></div>
          </div>

          <div className="act-charts">
            <div className="card">
              <div className="viz-head"><h3>Часы по дням</h3><Legend {...series} /></div>
              <DayChart key={data.generatedAt} days={data.days} daily={data.daily} {...series} />
            </div>
            <div className="card">
              <div className="viz-head"><h3>Больше всего времени</h3></div>
              <TopTasks key={data.generatedAt} tasks={tasks} {...series} onOpen={openCard} />
            </div>
          </div>

          {many && (
            <div className="card table-wrap">
              <table className="table">
                <thead>
                  <tr><th>Сотрудник</th><th>Время</th><th>Задач</th><th title="Сколько раз учитывал время">Записей</th><th>Статусы</th><th>Стадии</th><th>Прочее</th><th /></tr>
                </thead>
                <tbody>
                  {emps.map((e) => {
                    const t = data.totals[e];
                    return (
                      <tr key={e}>
                        <td><span className="who"><i className="viz-swatch" style={{ background: color(e) }} /><Avatar name={name(e)} icon={byId.get(e)?.e.photo} size={22} /> {name(e)}</span></td>
                        <td className="nums">{t.seconds ? <b>{fmtDuration(t.seconds)}</b> : <span className="muted">—</span>}</td>
                        <td className="nums">{t.tasks || <span className="muted">—</span>}</td>
                        <td className="nums">{t.entries || <span className="muted">—</span>}</td>
                        <Counts c={t} />
                        <td className="actions"><button className="btn ghost sm" onClick={() => setEmp(e)}>Подробнее</button></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className="card table-wrap">
            <div className="act-table-head">
              <h3>Задачи</h3>
              <div className="seg seg-sm">
                <button className={timeFilter === 'all' ? 'active' : ''} onClick={() => setTimeFilter('all')}>Все {tasks.length}</button>
                <button className={timeFilter === 'with' ? 'active' : ''} onClick={() => setTimeFilter('with')}>С учётом времени {tasks.length - noTime}</button>
                <button className={timeFilter === 'without' ? 'active' : ''} onClick={() => setTimeFilter('without')}>Без учёта {noTime}</button>
              </div>
            </div>
            <table className="table act-tasks">
              <thead>
                <tr><th>Задача</th>{many && <th>Кто</th>}<th>Время</th><th>Статусы</th><th>Стадии</th><th>Прочее</th><th>Последнее действие</th></tr>
              </thead>
              <tbody>
                {shownTasks.length === 0 && <tr><td colSpan={many ? 7 : 6} className="muted center">Нет задач</td></tr>}
                {shownTasks.map((t) => {
                  const c = Object.values(t.perEmp).reduce((s, x) => ({ status: s.status + x.status, stage: s.stage + x.stage, other: s.other + x.other }), { status: 0, stage: 0, other: 0 });
                  const isOpen = open.has(t.id);
                  return (
                    <Fragment key={t.id}>
                      <tr className={`act-row ${isOpen ? 'open' : ''}`} onClick={() => toggle(t.id)}>
                        <td>
                          <div className="act-task">
                            <span className="load-caret">{isOpen ? '▾' : '▸'}</span>
                            <div>
                              <button className="link" onClick={(ev) => { ev.stopPropagation(); openCard(t); }} title={t.local ? 'Открыть карточку' : 'Открыть в Битрикс24'}>
                                <span className="muted">#{t.id}</span> {t.title}
                              </button>
                              <div className="muted small">{t.status}{t.group ? ` · ${t.group}` : ''} · <a href={t.url} target="_blank" rel="noreferrer" onClick={(ev) => ev.stopPropagation()}>Б24 ↗</a></div>
                            </div>
                          </div>
                        </td>
                        {many && (
                          <td>
                            <span className="act-who">
                              {emps.filter((e) => t.perEmp[e]).map((e) => <span key={e} title={name(e)}><i className="viz-swatch" style={{ background: color(e) }} />{name(e).split(' ')[0]}</span>)}
                            </span>
                          </td>
                        )}
                        <td className="nums">{t.seconds ? <b>{fmtDuration(t.seconds)}</b> : <span className="chip warn" title="Изменения были, а время не учтено">не учтено</span>}</td>
                        <Counts c={c} />
                        <td className="muted nums">{fmtDateTime(t.lastAt)}</td>
                      </tr>
                      {isOpen && (
                        <tr className="act-events-row">
                          <td colSpan={many ? 7 : 6}>
                            <ul className="act-events">
                              {t.events.map((ev, i) => (
                                <li key={i} className={`k-${ev.kind}`}>
                                  <span className="muted nums">{fmtDateTime(ev.at)}</span>
                                  {many && <span className="act-ev-who"><i className="viz-swatch" style={{ background: color(ev.emp) }} />{name(ev.emp)}</span>}
                                  <span className="act-ev-text">
                                    {ev.kind === 'time' ? <><b>⏱ {fmtDuration(ev.seconds || 0)}</b>{ev.text && <span className="muted"> — {ev.text}</span>}</> : ev.text}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
