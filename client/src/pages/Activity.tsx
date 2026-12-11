// Активность сотрудников за период: учтённое время и изменения задач (статусы, стадии, прочие поля).
// Данные собирает сервер из Б24 (task.elapseditem + tasks.task.history), комментарии не учитываются.
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  addDays, api, fmtDateTime, fmtDuration, fmtYmd, fmtYmdShort, isWeekend, toYmd,
  type ActKind, type ActTask, type ActivityProjectOption, type ActivityReport, type Department, type Employee,
} from '../api';
import { useApp } from '../App';
import { DepartmentDot } from '../components/Departments';
import { MultiSearchSelect, type SearchOption } from '../components/SearchSelect';
import { Avatar } from '../components/TaskCard';
import { employeeColor, groupActivityByProject, projectReportView, resolveTaskProject } from './activityProjects';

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
function ruTasks(n: number) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return `${n} задача`;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return `${n} задачи`;
  return `${n} задач`;
}

const KIND_LABEL: Record<ActKind, string> = { time: 'Учёт времени', status: 'Статус', stage: 'Стадия', new: 'Создание', other: 'Изменение' };

// Порог компактного отображения легенды (все сотрудники имеют свой уникальный цвет из employeeColor)
const LEGEND_LIMIT = 10;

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

function Legend({ emps, color, name, totals }: Series & { totals: ActivityReport['totals'] }) {
  const [expanded, setExpanded] = useState(false);
  const active = useMemo(
    () => emps.filter((e) => (totals[e]?.seconds || 0) > 0).sort((a, b) => (totals[b]?.seconds || 0) - (totals[a]?.seconds || 0)),
    [emps, totals],
  );
  if (active.length < 2) return null;
  const shown = expanded ? active : active.slice(0, LEGEND_LIMIT);
  const rest = active.length - shown.length;
  return (
    <div className="viz-legend">
      {shown.map((e) => <span key={e}><i style={{ background: color(e) }} />{name(e)}</span>)}
      {rest > 0 && (
        <button type="button" className="viz-legend-more" onClick={() => setExpanded(true)}>
          + ещё {rest}
        </button>
      )}
      {expanded && active.length > LEGEND_LIMIT && (
        <button type="button" className="viz-legend-more" onClick={() => setExpanded(false)}>
          Свернуть
        </button>
      )}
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

async function exportXlsx(r: ActivityReport, name: (id: number) => string, departments: Department[]) {
  const { default: writeExcelFile } = await import('write-excel-file/browser');
  const head = (cols: string[]) => cols.map((v) => ({ value: v, fontWeight: 'bold' as const, backgroundColor: '#E8F0FE' }));
  const num = (v: number) => ({ value: v, type: Number });
  const projects = groupActivityByProject(r.tasks, departments).map((g) => [
    g.title,
    g.leadName || '',
    num(g.tasks.length),
    num(Object.keys(g.perEmp).length),
    num(hours(g.seconds)),
    num(g.entries),
    num(g.status),
    num(g.stage),
    num(g.other),
  ]);
  const tasks = r.tasks.flatMap((t) => {
    const proj = resolveTaskProject(t, departments);
    return Object.entries(t.perEmp).map(([e, c]) => [
      num(t.id), t.title, proj.title, proj.leadName || '', t.status, name(Number(e)),
      num(hours(c.seconds)), num(c.entries), num(c.status), num(c.stage), num(c.other),
    ]);
  });
  const events = r.tasks
    .flatMap((t) => t.events.map((ev) => ({ t, ev })))
    .sort((a, b) => Date.parse(a.ev.at) - Date.parse(b.ev.at))
    .map(({ t, ev }) => [fmtDateTime(ev.at), name(ev.emp), num(t.id), t.title, KIND_LABEL[ev.kind], ev.text, ev.kind === 'time' ? num(Math.round((ev.seconds || 0) / 60)) : null]);
  const days = r.days.map((d) => [fmtYmd(d), ...r.employees.map((e) => num(hours(r.daily[e]?.[d] || 0))), num(hours(r.employees.reduce((s, e) => s + (r.daily[e]?.[d] || 0), 0)))]);
  await writeExcelFile([
    {
      data: [head(['Проект', 'Руководитель', 'Задач', 'Участников', 'Часы', 'Записей времени', 'Смен статуса', 'Смен стадии', 'Прочих изменений']), ...projects] as any,
      sheet: 'По проектам',
      columns: [{ width: 26 }, { width: 24 }, { width: 8 }, { width: 12 }, { width: 8 }, { width: 10 }, { width: 10 }, { width: 10 }, { width: 10 }],
      stickyRowsCount: 1,
    },
    {
      data: [head(['ID', 'Задача', 'Проект', 'Руководитель проекта', 'Статус', 'Сотрудник', 'Часы', 'Записей времени', 'Смен статуса', 'Смен стадии', 'Прочих изменений']), ...tasks] as any,
      sheet: 'Задачи',
      columns: [{ width: 9 }, { width: 60 }, { width: 24 }, { width: 24 }, { width: 16 }, { width: 28 }, { width: 8 }, { width: 10 }, { width: 10 }, { width: 10 }, { width: 10 }],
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
type ViewMode = 'tasks' | 'projects';

export function ActivityPage() {
  const { employees, meta, version, openTask, toast } = useApp();
  const [preset, setPreset] = useState<Preset>('lastWeek');
  const [range, setRange] = useState<[string, string]>(() => presetRange('lastWeek'));
  const [selectedEmps, setSelectedEmps] = useState<number[]>(() => {
    const id = Number(new URLSearchParams(location.hash.split('?')[1] || '').get('employee')) || 0;
    return id > 0 ? [id] : [];
  });
  const [selectedProjects, setSelectedProjects] = useState<string[]>([]);
  const [availProjects, setAvailProjects] = useState<ActivityProjectOption[]>([]);
  const [viewMode, setViewMode] = useState<ViewMode>('tasks');
  const [data, setData] = useState<ActivityReport | null>(null);
  const [loadedParams, setLoadedParams] = useState<{ from: string; to: string; emps: string; projects: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(new Set());
  const [timeFilter, setTimeFilter] = useState<TimeFilter>('all');
  const reqId = useRef(0);
  const [from, to] = range;
  const valid = !!from && !!to && from <= to;
  const departments = useMemo(() => meta?.departments || [], [meta]);

  useEffect(() => {
    let cancelled = false;
    api.get<ActivityProjectOption[]>('/activity/projects').then((list) => { if (!cancelled) setAvailProjects(list); }).catch(() => null);
    return () => { cancelled = true; };
  }, [version, meta]);

  const sortedKey = (arr: (string | number)[]) => [...arr].map(String).sort().join(',');
  const curEmpsKey = sortedKey(selectedEmps);
  const curProjectsKey = sortedKey(selectedProjects);

  // Если уже собран полный отчёт по всем проектам (loadedParams.projects === ''), переключение проектов
  // работает мгновенно локально без повторного запроса в Б24; иначе смена проектов требует пересбора.
  const dirty = data !== null && loadedParams !== null && (
    loadedParams.from !== from
    || loadedParams.to !== to
    || loadedParams.emps !== curEmpsKey
    || (loadedParams.projects !== curProjectsKey && loadedParams.projects !== '')
  );

  const projectsQueryParam = (projKeys: string[]) => {
    if (!projKeys.length) return '';
    const tokens = projKeys
      .map((k) => (k === 'none' ? '0' : k.startsWith('g:') ? k.slice(2) : ''))
      .filter(Boolean);
    return tokens.length ? `&projects=${tokens.join(',')}` : '';
  };

  const load = (refresh = false, empsOverride?: number[], projectsOverride?: string[]) => {
    if (!valid || !employees.length) return;
    const targetEmps = empsOverride !== undefined ? empsOverride : selectedEmps;
    const targetProjects = projectsOverride !== undefined ? projectsOverride : selectedProjects;
    const id = ++reqId.current;
    setLoading(true);
    setError('');
    const empParam = targetEmps.length ? `&employees=${targetEmps.join(',')}` : '';
    api
      .get<ActivityReport>(
        `/activity?from=${from}&to=${to}${empParam}${projectsQueryParam(targetProjects)}${refresh ? '&refresh=1' : ''}`,
      )
      .then((r) => {
        if (id === reqId.current) {
          setData(r);
          setLoadedParams({ from, to, emps: sortedKey(targetEmps), projects: sortedKey(targetProjects) });
          setOpen(new Set());
          setCollapsedProjects(new Set());
        }
      })
      .catch((e) => { if (id === reqId.current) setError(e.message); })
      .finally(() => { if (id === reqId.current) setLoading(false); });
  };

  const pickPreset = (p: Preset) => {
    setPreset(p);
    if (p !== 'custom') setRange(presetRange(p));
  };

  const allProjectGroups = useMemo(
    () => (data ? groupActivityByProject(data.tasks, departments) : []),
    [data, departments],
  );

  // Объединённый каталог проектов: локальные отделы + группы из задач + группы, пришедшие из загруженного отчёта Б24
  const mergedProjects = useMemo(() => {
    const map = new Map<string, {
      key: string;
      title: string;
      color: string | null;
      connected: boolean;
      leadId: number | null;
      leadName: string | null;
      empIds: Set<number>;
      reportTasks: number | null;
      localTasks: number;
    }>();

    for (const p of availProjects) {
      const ids = new Set(p.employee_ids);
      if (p.lead_id) ids.add(p.lead_id);
      map.set(p.key, {
        key: p.key,
        title: p.title,
        color: p.color,
        connected: p.connected,
        leadId: p.lead_id,
        leadName: p.lead_name,
        empIds: ids,
        reportTasks: null,
        localTasks: p.tasks_count,
      });
    }
    // Фолбэк до прихода /activity/projects
    if (!availProjects.length) {
      for (const d of departments) {
        const key = `g:${d.group_id}`;
        const ids = new Set<number>();
        if (d.lead_id) ids.add(d.lead_id);
        map.set(key, {
          key,
          title: d.title,
          color: d.color || null,
          connected: true,
          leadId: d.lead_id ?? null,
          leadName: d.lead_name ?? null,
          empIds: ids,
          reportTasks: null,
          localTasks: d.open_count ?? 0,
        });
      }
    }
    for (const g of allProjectGroups) {
      const existing = map.get(g.key);
      const contrib = Object.keys(g.perEmp).map(Number);
      if (existing) {
        existing.reportTasks = g.tasks.length;
        for (const id of contrib) existing.empIds.add(id);
      } else {
        map.set(g.key, {
          key: g.key,
          title: g.title,
          color: g.color,
          connected: false,
          leadId: g.leadId,
          leadName: g.leadName,
          empIds: new Set(contrib),
          reportTasks: g.tasks.length,
          localTasks: 0,
        });
      }
    }
    return [...map.values()];
  }, [availProjects, departments, allProjectGroups]);

  const projectByKey = useMemo(() => new Map(mergedProjects.map((p) => [p.key, p])), [mergedProjects]);
  const selectedProjectInfos = useMemo(
    () => selectedProjects.map((k) => projectByKey.get(k)).filter((x): x is NonNullable<typeof x> => !!x),
    [selectedProjects, projectByKey],
  );
  const allowedEmpIdsForProjects = (projKeys: string[]) => {
    const union = new Set<number>();
    for (const k of projKeys) {
      const info = projectByKey.get(k);
      if (!info) continue;
      for (const id of info.empIds) union.add(id);
    }
    return union;
  };

  // Двусторонняя синхронизация мультифильтров «Проекты» ↔ «Сотрудники»
  const handleProjectsChange = (nextProjects: string[]) => {
    setSelectedProjects(nextProjects);
    if (nextProjects.length > 0 && selectedEmps.length > 0) {
      const allowed = allowedEmpIdsForProjects(nextProjects);
      if (allowed.size > 0) {
        const kept = selectedEmps.filter((id) => allowed.has(id));
        if (kept.length !== selectedEmps.length) setSelectedEmps(kept);
      }
    }
  };

  const handleEmpsChange = (nextRaw: string[]) => {
    const nextEmps = nextRaw.map(Number).filter((n) => n > 0);
    setSelectedEmps(nextEmps);
    if (nextEmps.length > 0 && selectedProjects.length > 0) {
      const empSet = new Set(nextEmps);
      const kept = selectedProjects.filter((k) => {
        const info = projectByKey.get(k);
        if (!info || info.empIds.size === 0) return true;
        for (const id of empSet) if (info.empIds.has(id)) return true;
        return false;
      });
      if (kept.length !== selectedProjects.length) setSelectedProjects(kept);
    }
  };

  // При локальном срезе полного отчёта применяем projectReportView; если отчёт уже собран под конкретные проекты — показываем как есть
  const effectiveSliceKeys = loadedParams?.projects === '' ? selectedProjects : [];
  const effectiveSliceKey = sortedKey(effectiveSliceKeys);
  const viewData = useMemo(
    () => (data ? projectReportView(data, effectiveSliceKeys) : null),
    [data, effectiveSliceKeys],
  );

  const byId = useMemo(() => new Map(employees.map((e, i) => [e.id, { e, i }])), [employees]);
  const name = (id: number) => byId.get(id)?.e.name || `#${id}`;
  const color = (id: number) => employeeColor(byId.get(id)?.i ?? (Math.abs(id) % 24));

  const scopedEmployees = useMemo(() => {
    if (!selectedProjects.length) return employees;
    const allowed = allowedEmpIdsForProjects(selectedProjects);
    if (allowed.size === 0) return employees;
    return employees.filter((e) => allowed.has(e.id));
  }, [employees, selectedProjects, projectByKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const singleLeadId = selectedProjectInfos.length === 1 ? selectedProjectInfos[0].leadId : null;
  const empOptions = useMemo<SearchOption[]>(() =>
    scopedEmployees.map((e: Employee) => ({
      value: String(e.id),
      label: e.name,
      sub: e.department || e.position || undefined,
      badge: singleLeadId === e.id
        ? 'РП'
        : (!selectedProjectInfos.length && e.lead_departments?.length ? 'РП' : undefined),
      keywords: [e.position, e.department, ...(e.lead_departments?.map((d) => d.title) || [])].filter(Boolean).join(' '),
    })),
  [scopedEmployees, singleLeadId, selectedProjectInfos.length]);

  const scopedProjects = useMemo(() => {
    if (!selectedEmps.length) return mergedProjects;
    const empSet = new Set(selectedEmps);
    const selectedSet = new Set(selectedProjects);
    return mergedProjects.filter((p) => {
      if (selectedSet.has(p.key)) return true;
      for (const id of empSet) if (p.empIds.has(id)) return true;
      return false;
    });
  }, [mergedProjects, selectedEmps, selectedProjects]);

  const projectOptions = useMemo<SearchOption[]>(() => {
    const connected = scopedProjects.filter((p) => p.connected);
    const external = scopedProjects.filter((p) => !p.connected && p.key !== 'none');
    const noneProj = scopedProjects.find((p) => p.key === 'none');
    const useGroups = connected.length > 0 && external.length > 0;
    const subFor = (p: (typeof scopedProjects)[number]) => {
      if (p.reportTasks !== null) return `${p.reportTasks} зад.`;
      if (p.empIds.size > 0) return `${p.empIds.size} чел.`;
      return undefined;
    };
    const out: SearchOption[] = [];
    for (const p of connected) {
      out.push({
        value: p.key,
        label: p.title,
        color: p.color,
        group: useGroups ? 'Отделы' : undefined,
        sub: subFor(p),
        keywords: p.leadName || undefined,
      });
    }
    for (const p of external) {
      out.push({
        value: p.key,
        label: p.title,
        group: useGroups ? 'Проекты из задач' : undefined,
        sub: subFor(p),
      });
    }
    if (noneProj) {
      out.push({
        value: 'none',
        label: noneProj.title,
        sub: subFor(noneProj),
      });
    }
    return out;
  }, [scopedProjects]);

  const collectLabel = useMemo(() => {
    const empPart = selectedEmps.length === 1
      ? name(selectedEmps[0])
      : selectedEmps.length > 1
        ? `${selectedEmps.length} сотр.`
        : null;
    const projPart = selectedProjectInfos.length === 1
      ? selectedProjectInfos[0].title
      : selectedProjectInfos.length > 1
        ? `${selectedProjectInfos.length} проекта`
        : null;
    if (empPart && projPart) return `Собрать отчёт: ${empPart} · ${projPart}`;
    if (empPart) return `Собрать отчёт: ${empPart}`;
    if (projPart) return `Собрать отчёт: ${projPart} (${scopedEmployees.length} чел.)`;
    return `Собрать отчёт по всем (${employees.length} чел.)`;
  }, [selectedEmps, selectedProjectInfos, scopedEmployees.length, employees.length, byId]); // eslint-disable-line react-hooks/exhaustive-deps
  const leadBadge = (id: number) => {
    const deps = byId.get(id)?.e.lead_departments;
    if (!deps?.length) return null;
    const titles = deps.map((d) => d.title).join(', ');
    return <span className="chip accent lead-chip" title={`Руководитель проекта: ${titles}`}>РП</span>;
  };
  // Порядок как в списке сотрудников — тот же, что у цветов
  const emps = useMemo(
    () => (viewData ? [...viewData.employees].sort((a, b) => (byId.get(a)?.i ?? 999) - (byId.get(b)?.i ?? 999)) : []),
    [viewData, byId],
  );
  const series: Series = { emps, color, name };
  const many = emps.length > 1;

  const sum = useMemo(() => {
    const s = { seconds: 0, status: 0, stage: 0, other: 0 };
    for (const e of emps) {
      const t = viewData?.totals[e];
      if (!t) continue;
      s.seconds += t.seconds;
      s.status += t.status;
      s.stage += t.stage;
      s.other += t.other;
    }
    return s;
  }, [viewData, emps]);
  const tasks = viewData?.tasks || [];
  const noTime = tasks.filter((t) => !t.seconds).length;
  const shownTasks = tasks.filter((t) => (timeFilter === 'with' ? t.seconds > 0 : timeFilter === 'without' ? !t.seconds : true));
  const projectGroups = useMemo(
    () => (viewMode === 'projects' ? groupActivityByProject(shownTasks, departments) : []),
    [viewMode, shownTasks, departments],
  );

  const openCard = (t: ActTask) => (t.local ? openTask(t.id) : window.open(t.url, '_blank', 'noreferrer'));
  const toggle = (id: number) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const toggleProject = (key: string) =>
    setCollapsedProjects((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });

  const renderTaskRow = (t: ActTask) => {
    const c = Object.values(t.perEmp).reduce(
      (s, x) => ({ status: s.status + x.status, stage: s.stage + x.stage, other: s.other + x.other }),
      { status: 0, stage: 0, other: 0 },
    );
    const isOpen = open.has(t.id);
    const proj = resolveTaskProject(t, departments);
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
                <div className="muted small act-task-meta">
                  <span>{t.status}</span>
                  {proj.key !== 'none' && (
                    <span className="act-task-proj">
                      · {proj.color && <DepartmentDot color={proj.color} size={7} />} {proj.title}
                    </span>
                  )}
                  <span>· <a href={t.url} target="_blank" rel="noreferrer" onClick={(ev) => ev.stopPropagation()}>Б24 ↗</a></span>
                </div>
              </div>
            </div>
          </td>
          {many && (
            <td>
              <span className="act-who">
                {emps.filter((e) => t.perEmp[e]).map((e) => (
                  <span key={e} title={name(e)}>
                    <i className="viz-swatch" style={{ background: color(e) }} />
                    {name(e).split(' ')[0]}
                  </span>
                ))}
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
                    {many && (
                      <span className="act-ev-who">
                        <i className="viz-swatch" style={{ background: color(ev.emp) }} />
                        <span className="act-ev-name">{name(ev.emp)}</span>
                        {leadBadge(ev.emp)}
                      </span>
                    )}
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
  };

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
        <MultiSearchSelect
          values={selectedProjects}
          options={projectOptions}
          onChange={handleProjectsChange}
          allLabel={`Все проекты (${scopedProjects.length})`}
          countLabel={(n) => `Проектов: ${n}`}
          searchPlaceholder="Поиск проекта…"
          ariaLabel="Фильтр по проектам"
        />
        <MultiSearchSelect
          values={selectedEmps.map(String)}
          options={empOptions}
          onChange={handleEmpsChange}
          allLabel={selectedProjects.length ? `Все по выбранным (${scopedEmployees.length})` : `Все сотрудники (${employees.length})`}
          countLabel={(n) => `Сотрудников: ${n}`}
          searchPlaceholder="Поиск сотрудника, отдела…"
          ariaLabel="Фильтр по сотрудникам"
        />
        <span className="act-filters-right">
          {loading && <span className="muted small">Собираю данные из Битрикс24…</span>}
          {data && !loading && <span className="muted small" title="Отчёт кешируется: прошедший период — на 30 мин, текущий — на 3 мин">данные на {fmtDateTime(data.generatedAt)}</span>}
          {(!data || dirty) ? (
            <button className="btn primary sm" onClick={() => load(false)} disabled={loading || !valid || !employees.length}>
              {loading ? 'Собираю…' : 'Собрать отчёт'}
            </button>
          ) : (
            <button className="btn sm" onClick={() => load(true)} disabled={loading || !valid || !employees.length}>Обновить</button>
          )}
          <button className="btn sm" disabled={!viewData || loading} onClick={() => viewData && exportXlsx({ ...viewData, employees: emps }, name, departments).catch((e) => toast(e.message, 'error'))}>XLSX</button>
        </span>
      </div>

      {!valid && <div className="form-hint">Начало периода должно быть не позже окончания</div>}
      {error && <div className="card danger-text">{error}</div>}
      {!employees.length && <div className="card muted">Добавьте сотрудников на странице «Сотрудники» — отчёт строится по ним</div>}

      {!data && !loading && employees.length > 0 && (
        <div className="card act-empty">
          <p className="muted">
            Выберите период, проект и сотрудника (или оставьте <b>«Все проекты» / «Все сотрудники»</b>) и запустите сбор отчёта вручную — так страница не нагружает Битрикс24 при каждом открытии.
          </p>
          <button className="btn primary" onClick={() => load(false)} disabled={!valid}>
            {collectLabel}
          </button>
        </div>
      )}

      {dirty && data && !loading && (
        <div className="act-dirty-bar">
          <span>Параметры фильтра изменены — показан предыдущий отчёт ({fmtYmd(data.from)} — {fmtYmd(data.to)}).</span>
          <button className="btn primary sm" onClick={() => load(false)} disabled={!valid}>Собрать отчёт</button>
        </div>
      )}

      {viewData && (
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
              <div className="viz-head"><h3>Часы по дням</h3><Legend {...series} totals={viewData.totals} /></div>
              <DayChart key={`${viewData.generatedAt}:${effectiveSliceKey}`} days={viewData.days} daily={viewData.daily} {...series} />
            </div>
            <div className="card">
              <div className="viz-head"><h3>Больше всего времени</h3></div>
              <TopTasks key={`${viewData.generatedAt}:${effectiveSliceKey}`} tasks={tasks} {...series} onOpen={openCard} />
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
                    const t = viewData.totals[e];
                    return (
                      <tr key={e}>
                        <td>
                          <span className="who">
                            <i className="viz-swatch" style={{ background: color(e) }} />
                            <Avatar name={name(e)} icon={byId.get(e)?.e.photo} size={22} />
                            <span>{name(e)}</span>
                            {leadBadge(e)}
                          </span>
                        </td>
                        <td className="nums">{t.seconds ? <b>{fmtDuration(t.seconds)}</b> : <span className="muted">—</span>}</td>
                        <td className="nums">{t.tasks || <span className="muted">—</span>}</td>
                        <td className="nums">{t.entries || <span className="muted">—</span>}</td>
                        <Counts c={t} />
                        <td className="actions"><button className="btn ghost sm" onClick={() => { setSelectedEmps([e]); load(false, [e], selectedProjects); }}>Подробнее</button></td>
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
              <div className="act-table-controls">
                <div className="seg seg-sm" role="group" aria-label="Вид списка задач">
                  <button className={viewMode === 'tasks' ? 'active' : ''} onClick={() => setViewMode('tasks')}>По задачам</button>
                  <button className={viewMode === 'projects' ? 'active' : ''} onClick={() => setViewMode('projects')}>По проектам</button>
                </div>
                <div className="seg seg-sm">
                  <button className={timeFilter === 'all' ? 'active' : ''} onClick={() => setTimeFilter('all')}>Все {tasks.length}</button>
                  <button className={timeFilter === 'with' ? 'active' : ''} onClick={() => setTimeFilter('with')}>С учётом времени {tasks.length - noTime}</button>
                  <button className={timeFilter === 'without' ? 'active' : ''} onClick={() => setTimeFilter('without')}>Без учёта {noTime}</button>
                </div>
              </div>
            </div>
            <table className="table act-tasks">
              <thead>
                <tr><th>Задача</th>{many && <th>Кто</th>}<th>Время</th><th>Статусы</th><th>Стадии</th><th>Прочее</th><th>Последнее действие</th></tr>
              </thead>
              <tbody>
                {shownTasks.length === 0 && <tr><td colSpan={many ? 7 : 6} className="muted center">Нет задач</td></tr>}
                {viewMode === 'tasks'
                  ? shownTasks.map((t) => renderTaskRow(t))
                  : projectGroups.map((g) => {
                      const isCollapsed = collapsedProjects.has(g.key);
                      const lastAt = g.tasks.reduce((m, t) => (t.lastAt > m ? t.lastAt : m), '');
                      const contributors = emps.filter((e) => g.perEmp[e]);
                      return (
                        <Fragment key={g.key}>
                          <tr className={`act-proj-row ${isCollapsed ? 'collapsed' : ''}`} onClick={() => toggleProject(g.key)}>
                            <td>
                              <div className="act-proj-head">
                                <span className="load-caret">{isCollapsed ? '▸' : '▾'}</span>
                                {g.color && <DepartmentDot color={g.color} size={10} />}
                                <span className="act-proj-title">{g.title}</span>
                                {g.leadName && <span className="chip accent lead-chip" title="Руководитель проекта">РП: {g.leadName}</span>}
                                <span className="muted small nums">{ruTasks(g.tasks.length)}</span>
                              </div>
                            </td>
                            {many && (
                              <td>
                                <span className="act-who">
                                  {contributors.map((e) => {
                                    const c = g.perEmp[e];
                                    return (
                                      <span
                                        key={e}
                                        title={`${name(e)}${g.leadId === e ? ' (РП)' : ''}${c.seconds ? `: ${fmtDuration(c.seconds)}` : ''}`}
                                      >
                                        <i className="viz-swatch" style={{ background: color(e) }} />
                                        {name(e).split(' ')[0]}
                                        {c.seconds > 0 && <span className="muted nums">{fmtDuration(c.seconds)}</span>}
                                      </span>
                                    );
                                  })}
                                </span>
                              </td>
                            )}
                            <td className="nums">{g.seconds ? <b>{fmtDuration(g.seconds)}</b> : <span className="muted">—</span>}</td>
                            <Counts c={g} />
                            <td className="muted nums">{lastAt ? fmtDateTime(lastAt) : ''}</td>
                          </tr>
                          {!isCollapsed && g.tasks.map((t) => renderTaskRow(t))}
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
