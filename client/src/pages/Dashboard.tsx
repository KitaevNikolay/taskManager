// Дашборд активности команды за сегодня / вчера / текущую неделю.
// Читает серверные снимки из SQLite (обновляются фоном раз в час, без принудительного запроса в Б24).
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ABSENCE_TYPES, addDays, api, fmtDuration, fmtYmd, fmtYmdShort, isWeekend, toYmd,
  type Absence, type DashboardPeriod, type DashboardResponse,
} from '../api';
import { useApp } from '../App';
import { Avatar } from '../components/TaskCard';
import { AbsenceBadge } from '../components/AbsenceBadge';
import { DepartmentDot } from '../components/Departments';
import { employeeColor } from './activityProjects';
import { buildDashboardSummary, type DashboardEmployeeRow, type HourlyBucket } from './dashboardMetrics';
import {
  buildDashboardAbsences, daysLeftLabel, daysUntilLabel, fmtHalfDays,
  type DashboardAbsencesView,
} from './dashboardAbsences';

const PERIODS: { id: DashboardPeriod; label: string }[] = [
  { id: 'today', label: 'Сегодня' },
  { id: 'yesterday', label: 'Вчера' },
  { id: 'week', label: 'Эта неделя' },
];

const WD = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
const weekday = (ymd: string) => WD[new Date(ymd + 'T00:00:00Z').getUTCDay()];
const fmtTimeMsk = (iso: string) =>
  new Date(iso).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' });
const fmtUpdatedMsk = (iso: string, todayYmd: string) => {
  const ymd = toYmd(iso);
  const hm = fmtTimeMsk(iso);
  return ymd && ymd !== todayYmd ? `${fmtYmdShort(ymd)} в ${hm}` : `в ${hm}`;
};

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
  const show = (el: HTMLElement, content: ReactNode) => {
    const w = wrap.current?.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (!w) return;
    const x = r.left - w.left + r.width / 2;
    setTip({ x, y: 8, flip: x > w.width / 2, content });
  };
  const node = tip && (
    <div className="viz-tip" style={{ left: tip.x, top: tip.y, transform: `translate(${tip.flip ? 'calc(-100% - 12px)' : '12px'}, 0)` }}>
      {tip.content}
    </div>
  );
  return { show, hide: () => setTip(null), node };
}

export function DashboardPage() {
  const { employees, meta, openTask, toast, version, dashboardVersion } = useApp();
  const [period, setPeriod] = useState<DashboardPeriod>('today');
  const [data, setData] = useState<DashboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [absences, setAbsences] = useState<Absence[]>([]);
  const [horizon, setHorizon] = useState<14 | 30 | 60>(30);
  const [empFilter, setEmpFilter] = useState<'all' | 'logged' | 'not_logged'>('all');
  const [empSearch, setEmpSearch] = useState('');
  const [showAllEmpBars, setShowAllEmpBars] = useState(false);

  const [today, setToday] = useState(() => toYmd(new Date().toISOString()));
  const [pollTick, setPollTick] = useState(0);
  const lastFocusSyncRef = useRef(Date.now());

  // При возврате во вкладку или раз в 5 минут подтягиваем актуальный снимок из SQLite
  // (не дёргает Б24 принудительно, но гарантирует свежие «Вчера / Сегодня / Неделя» даже если SSE переподключался)
  useEffect(() => {
    const syncClockAndTick = () => {
      const curDay = toYmd(new Date().toISOString());
      setToday((prev) => (prev === curDay ? prev : curDay));
      setPollTick((x) => x + 1);
    };
    const onVis = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastFocusSyncRef.current < 30_000) return;
      lastFocusSyncRef.current = now;
      syncClockAndTick();
    };
    document.addEventListener('visibilitychange', onVis);
    const id = window.setInterval(syncClockAndTick, 5 * 60_000);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.clearInterval(id);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .get<Absence[]>(`/absences?from=${today}&to=${addDays(today, 60)}`)
      .then((list) => { if (!cancelled) setAbsences(list); })
      .catch(() => null);
    return () => { cancelled = true; };
  }, [today, version]);

  const absView = useMemo(
    () => buildDashboardAbsences(absences, employees, today, horizon),
    [absences, employees, today, horizon],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading((prev) => (data ? prev : true));
    api
      .get<DashboardResponse>(`/dashboard?period=${period}`)
      .then((res) => {
        if (!cancelled) {
          setData(res);
          setLoading(false);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          toast(e.message, 'error');
          setLoading(false);
        }
      });
    return () => { cancelled = true; };
  }, [period, dashboardVersion, pollTick, toast]); // eslint-disable-line react-hooks/exhaustive-deps

  const triggerManualRefresh = async () => {
    try {
      const res = await api.post<{ started: boolean; refreshing: boolean; cooldownSec?: number }>('/dashboard/refresh');
      if (res.started) {
        setData((prev) => (prev ? { ...prev, refreshing: true } : prev));
        toast('Обновляем «Сегодня», «Вчера» и «Эту неделю» в фоне…', 'info');
      } else if (res.refreshing) {
        setData((prev) => (prev ? { ...prev, refreshing: true } : prev));
      } else if (res.cooldownSec) {
        toast(`Данные только что обновлялись — повторите через ${res.cooldownSec} сек.`, 'info');
      }
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const report = data?.report || null;
  const departments = meta?.departments || [];

  const summary = useMemo(
    () => (report ? buildDashboardSummary(report, employees, departments) : null),
    [report, employees, departments],
  );

  const empOrder = useMemo(() => {
    const ids = employees.map((e) => e.id);
    if (report) {
      for (const id of report.employees) if (!ids.includes(id)) ids.push(id);
    }
    return ids;
  }, [employees, report]);

  const colorOf = (id: number) => employeeColor(Math.max(0, empOrder.indexOf(id)));
  const nameOf = (id: number) => employees.find((e) => e.id === id)?.name || `#${id}`;

  const filteredRows = useMemo(() => {
    if (!summary) return [];
    const q = empSearch.trim().toLowerCase();
    return summary.employeeRows.filter((r) => {
      if (empFilter === 'logged' && !r.logged) return false;
      if (empFilter === 'not_logged' && r.logged) return false;
      if (q) {
        const hay = `${r.employee.name} ${r.employee.department || ''} ${r.employee.position || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [summary, empFilter, empSearch]);

  const dateLabel = data
    ? data.from === data.to
      ? fmtYmd(data.from)
      : `${fmtYmd(data.from)} — ${fmtYmd(data.to)}`
    : '';

  const totalEmps = summary ? summary.employeeRows.length : employees.length;
  const loggedPct = summary && totalEmps > 0 ? Math.round((summary.loggedEmployees / totalEmps) * 100) : 0;

  return (
    <div className="page page-wide dash-page">
      <div className="page-head">
        <div>
          <h1>Дашборд</h1>
          <div className="muted small">Оперативная активность команды · обновляется автоматически раз в час</div>
        </div>
        <div className="seg seg-modes">
          {PERIODS.map((p) => (
            <button key={p.id} className={period === p.id ? 'active' : ''} onClick={() => setPeriod(p.id)}>
              {p.label}
            </button>
          ))}
        </div>
        <div className="toolbar">
          {dateLabel && <span className="muted small">{dateLabel}</span>}
          {data?.refreshing ? (
            <span className="sync-pill">Собираем данные в фоне…</span>
          ) : data?.updatedAt ? (
            <span className="muted small" title="Фоновое обновление происходит автоматически каждый час для «Вчера», «Сегодня» и «Этой недели»">
              обновлено {fmtUpdatedMsk(data.updatedAt, today)} МСК
            </span>
          ) : null}
          {data?.lastError && !data.refreshing && (
            <span className="danger-text small" title={data.lastError}>ошибка обновления</span>
          )}
          <button
            type="button"
            className="btn ghost sm"
            disabled={!!data?.refreshing}
            title="Обновить снимки за вчера, сегодня и эту неделю сейчас"
            onClick={() => void triggerManualRefresh()}
          >
            ↻ Обновить
          </button>
          <a className="btn ghost sm" href="#/activity">Подробный отчёт →</a>
        </div>
      </div>

      {loading && !data ? (
        <div className="card muted">Загрузка дашборда…</div>
      ) : employees.length === 0 ? (
        <div className="card muted">
          Добавьте сотрудников, чтобы видеть их активность на дашборде. <a href="#/employees">Добавить сотрудников →</a>
        </div>
      ) : !report || !summary ? (
        <>
          <div className="card dash-empty">
            <div className="dash-empty-title">
              {data?.refreshing ? 'Собираем первый снимок активности в фоне…' : 'Снимок активности ещё не собран'}
            </div>
            <p className="muted small">
              Данные подтянутся автоматически через несколько секунд — обновлять страницу вручную не нужно.
              После этого дашборд будет открываться мгновенно и обновляться раз в час.
            </p>
          </div>
          <DashboardAbsencesSection view={absView} horizon={horizon} onHorizon={setHorizon} />
        </>
      ) : (
        <>
          {/* Компактная полоса KPI */}
          <div className="dash-kpi-grid">
            <div className="card dash-kpi">
              <div className="dash-kpi-label">Учтено времени</div>
              <div className="dash-kpi-val">{summary.totalSeconds ? fmtDuration(summary.totalSeconds) : '0 мин'}</div>
              <div className="muted small">{summary.totalEntries} записей</div>
            </div>
            <div className="card dash-kpi">
              <div className="dash-kpi-label">Учли время</div>
              <div className="dash-kpi-val">
                {summary.loggedEmployees} <span className="dash-kpi-of">из {totalEmps}</span>
              </div>
              <div className="dash-kpi-bar" title={`${loggedPct}% сотрудников учли время`}>
                <div className="dash-kpi-bar-fill" style={{ width: `${loggedPct}%` }} />
              </div>
            </div>
            <div className="card dash-kpi">
              <div className="dash-kpi-label">Задач с активностью</div>
              <div className="dash-kpi-val">{summary.totalTasks}</div>
              <div className="muted small">со временем: {summary.tasksWithTime}</div>
            </div>
            <div className="card dash-kpi">
              <div className="dash-kpi-label">Статусы / Стадии</div>
              <div className="dash-kpi-val">{summary.totalStatus} / {summary.totalStage}</div>
              <div className="muted small">прочих правок: {summary.totalOther}</div>
            </div>
            <div className="card dash-kpi">
              <div className="dash-kpi-label">Активных проектов</div>
              <div className="dash-kpi-val">{summary.projectGroups.filter((g) => g.seconds > 0).length}</div>
              <div className="muted small">всего затронуто: {summary.projectGroups.length}</div>
            </div>
          </div>

          {/* Текущие отсутствия, предстоящие отпуска/отгулы и баланс отгулов */}
          <DashboardAbsencesSection view={absView} horizon={horizon} onHorizon={setHorizon} />

          {/* 4 визуальных графика (2×2) */}
          <div className="dash-charts-grid">
            <EmployeeBarsCard
              rows={summary.employeeRows}
              colorOf={colorOf}
              showAll={showAllEmpBars}
              onToggleAll={() => setShowAllEmpBars((v) => !v)}
            />
            <ProjectBarsCard groups={summary.projectGroups} totalSeconds={summary.totalSeconds} />
            {period === 'week' ? (
              <WeekDailyChart report={report} colorOf={colorOf} nameOf={nameOf} />
            ) : (
              <HourlyChart
                buckets={summary.hourlyBuckets}
                colorOf={colorOf}
                nameOf={nameOf}
                title={period === 'today' ? 'Активность по часам сегодня (МСК)' : 'Активность по часам вчера (МСК)'}
              />
            )}
            <TopTasksCard tasks={report.tasks} colorOf={colorOf} departments={departments} openTask={openTask} />
          </div>

          {/* Компактная таблица: кто из сотрудников учёл время и сколько */}
          <section className="card dash-table-card">
            <div className="dash-table-head">
              <div>
                <h2>Учёт времени по сотрудникам</h2>
                <div className="muted small">
                  Учли время: <b>{summary.loggedEmployees}</b> · Без учёта: <b>{summary.notLoggedEmployees}</b>
                </div>
              </div>
              <div className="toolbar">
                <div className="seg seg-sm">
                  <button className={empFilter === 'all' ? 'active' : ''} onClick={() => setEmpFilter('all')}>
                    Все ({totalEmps})
                  </button>
                  <button className={empFilter === 'logged' ? 'active' : ''} onClick={() => setEmpFilter('logged')}>
                    Учли ({summary.loggedEmployees})
                  </button>
                  <button className={empFilter === 'not_logged' ? 'active' : ''} onClick={() => setEmpFilter('not_logged')}>
                    Не учли ({summary.notLoggedEmployees})
                  </button>
                </div>
                <input
                  className="search"
                  placeholder="Поиск сотрудника…"
                  value={empSearch}
                  onChange={(e) => setEmpSearch(e.target.value)}
                />
              </div>
            </div>

            <div className="dash-table-wrap">
              <table className="dash-table">
                <thead>
                  <tr>
                    <th>Сотрудник</th>
                    <th>Учтено времени</th>
                    <th className="num">Записей</th>
                    <th className="num">Задач</th>
                    <th className="num">Статусы / Стадии</th>
                    <th className="num">Канбан</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRows.length === 0 ? (
                    <tr><td colSpan={6} className="muted center">Никого не найдено</td></tr>
                  ) : (
                    filteredRows.map((row) => {
                      const maxSec = Math.max(summary.employeeRows[0]?.seconds || 0, 8 * 3600);
                      const pct = row.seconds ? Math.max(4, Math.round((row.seconds / maxSec) * 100)) : 0;
                      const c = colorOf(row.employee.id);
                      return (
                        <tr key={row.employee.id} className={row.logged ? '' : 'dash-row-zero'}>
                          <td>
                            <div className="dash-emp-cell">
                              <span className="dash-emp-dot" style={{ background: c }} />
                              <Avatar name={row.employee.name} icon={row.employee.photo} size={24} />
                              <div className="dash-emp-info">
                                <span className="dash-emp-name">
                                  {row.employee.name}
                                  {!!row.employee.lead_departments?.length && <span className="chip accent lead-chip">РП</span>}
                                  {!!row.employee.is_buffer && <span className="chip warn buffer-chip">буфер</span>}
                                  <AbsenceBadge employee={row.employee} compact />
                                </span>
                                {row.employee.department && <span className="muted small">{row.employee.department}</span>}
                              </div>
                            </div>
                          </td>
                          <td className="dash-time-col">
                            {row.logged ? (
                              <div className="dash-inline-bar">
                                <span className="dash-inline-val">{fmtDuration(row.seconds)}</span>
                                <div className="dash-inline-track">
                                  <div className="dash-inline-fill" style={{ width: `${pct}%`, background: c }} />
                                </div>
                              </div>
                            ) : (
                              <span className="chip muted">не учтено</span>
                            )}
                          </td>
                          <td className="num">{row.entries || '—'}</td>
                          <td className="num">{row.tasks || '—'}</td>
                          <td className="num">
                            {row.status || row.stage ? `${row.status} / ${row.stage}` : '—'}
                          </td>
                          <td className="num">
                            <a className="link small" href={`#/queues?employee=${row.employee.id}`}>Открыть →</a>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function EmployeeBarsCard({
  rows, colorOf, showAll, onToggleAll,
}: {
  rows: DashboardEmployeeRow[];
  colorOf: (id: number) => string;
  showAll: boolean;
  onToggleAll: () => void;
}) {
  const logged = rows.filter((r) => r.seconds > 0);
  const max = logged[0]?.seconds || 1;
  const shown = showAll ? logged : logged.slice(0, 10);
  return (
    <section className="card dash-chart-card">
      <div className="dash-chart-head">
        <h3>Время по сотрудникам</h3>
        {logged.length > 10 && (
          <button type="button" className="btn ghost xs" onClick={onToggleAll}>
            {showAll ? 'Топ-10' : `Все (${logged.length})`}
          </button>
        )}
      </div>
      {logged.length === 0 ? (
        <div className="muted small dash-chart-empty">За выбранный период время ещё не списывалось</div>
      ) : (
        <div className="dash-hbar-list">
          {shown.map((r) => {
            const pct = Math.max(3, Math.round((r.seconds / max) * 100));
            return (
              <div key={r.employee.id} className="dash-hbar-row">
                <a className="dash-hbar-label" href={`#/queues?employee=${r.employee.id}`} title={r.employee.name}>
                  {r.employee.name}
                </a>
                <div className="dash-hbar-track">
                  <div className="dash-hbar-fill" style={{ width: `${pct}%`, background: colorOf(r.employee.id) }} />
                </div>
                <span className="dash-hbar-val">{fmtDuration(r.seconds)}</span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function ProjectBarsCard({
  groups, totalSeconds,
}: {
  groups: ReturnType<typeof buildDashboardSummary>['projectGroups'];
  totalSeconds: number;
}) {
  const withTime = groups.filter((g) => g.seconds > 0);
  const max = withTime[0]?.seconds || 1;
  return (
    <section className="card dash-chart-card">
      <div className="dash-chart-head">
        <h3>Время по проектам</h3>
        <span className="muted small">{withTime.length} проектов</span>
      </div>
      {withTime.length === 0 ? (
        <div className="muted small dash-chart-empty">Нет учтённого времени по проектам</div>
      ) : (
        <div className="dash-hbar-list">
          {withTime.slice(0, 10).map((g, idx) => {
            const pct = Math.max(3, Math.round((g.seconds / max) * 100));
            const share = totalSeconds > 0 ? Math.round((g.seconds / totalSeconds) * 100) : 0;
            const fill = g.color || employeeColor(idx + 3);
            return (
              <div key={g.key} className="dash-hbar-row">
                <span className="dash-hbar-label" title={`${g.title}${g.leadName ? ` · РП: ${g.leadName}` : ''}`}>
                  <DepartmentDot color={fill} size={8} />
                  {g.title}
                </span>
                <div className="dash-hbar-track">
                  <div className="dash-hbar-fill" style={{ width: `${pct}%`, background: fill }} />
                </div>
                <span className="dash-hbar-val">{fmtDuration(g.seconds)} <small className="muted">{share}%</small></span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function HourlyChart({
  buckets, colorOf, nameOf, title,
}: {
  buckets: HourlyBucket[];
  colorOf: (id: number) => string;
  nameOf: (id: number) => string;
  title: string;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const tip = useTip(wrap);
  const [hover, setHover] = useState<number | null>(null);
  const maxSec = Math.max(...buckets.map((b) => b.totalSeconds), 0);
  const { top, ticks } = niceTicks(maxSec / 3600, 4);
  const topSec = top * 3600;

  const onCol = (el: HTMLElement, b: HourlyBucket) => {
    setHover(b.hour);
    tip.show(el, (
      <>
        <div className="viz-tip-title">{b.label} — {String(b.hour + 1).padStart(2, '0')}:00 МСК</div>
        {b.totalSeconds > 0 ? (
          <>
            <div className="viz-tip-total"><b>{fmtDuration(b.totalSeconds)}</b></div>
            {b.byEmp.map((r) => (
              <div key={r.empId} className="viz-tip-row">
                <span className="viz-key" style={{ background: colorOf(r.empId) }} />
                <b>{fmtDuration(r.seconds)}</b>
                <span className="muted">{nameOf(r.empId)}</span>
              </div>
            ))}
          </>
        ) : (
          <div className="muted">Время не учтено</div>
        )}
      </>
    ));
  };
  const leave = () => { setHover(null); tip.hide(); };

  return (
    <section className="card dash-chart-card">
      <div className="dash-chart-head">
        <h3>{title}</h3>
      </div>
      {maxSec === 0 ? (
        <div className="muted small dash-chart-empty">За этот день пока нет записей времени</div>
      ) : (
        <div className="viz" ref={wrap} onPointerLeave={leave}>
          <div className="dch">
            <div className="dch-y nums">
              {ticks.map((v) => (
                <span key={v} style={{ bottom: `${(v / top) * 100}%` }}>{v} ч</span>
              ))}
            </div>
            <div className="dch-plot">
              {ticks.map((v) => (
                <div key={v} className={`dch-grid ${v === 0 ? 'base' : ''}`} style={{ bottom: `${(v / top) * 100}%` }} />
              ))}
              <div className="dch-cols">
                {buckets.map((b) => (
                  <div
                    key={b.hour}
                    className={`dch-col ${hover === b.hour ? 'hover' : ''}`}
                    tabIndex={0}
                    aria-label={`${b.label}: ${b.totalSeconds ? fmtDuration(b.totalSeconds) : 'время не учтено'}`}
                    onPointerEnter={(ev) => onCol(ev.currentTarget, b)}
                    onFocus={(ev) => onCol(ev.currentTarget, b)}
                    onBlur={leave}
                  >
                    {b.totalSeconds > 0 && (
                      <div className="dch-stack" style={{ height: `${Math.max(4, (b.totalSeconds / topSec) * 100)}%` }}>
                        {b.byEmp.map((r) => (
                          <div key={r.empId} style={{ flexGrow: r.seconds, background: colorOf(r.empId) }} />
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
          <div className="dch-x nums">
            {buckets.map((b) => (
              <span key={b.hour}>{String(b.hour).padStart(2, '0')}</span>
            ))}
          </div>
          {tip.node}
        </div>
      )}
    </section>
  );
}

function WeekDailyChart({
  report, colorOf, nameOf,
}: {
  report: NonNullable<DashboardResponse['report']>;
  colorOf: (id: number) => string;
  nameOf: (id: number) => string;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const tip = useTip(wrap);
  const [hover, setHover] = useState<string | null>(null);
  const cols = report.days.map((day) => {
    const byEmp = report.employees
      .map((empId) => ({ empId, seconds: report.daily[empId]?.[day] || 0 }))
      .filter((r) => r.seconds > 0)
      .sort((a, b) => b.seconds - a.seconds);
    const totalSeconds = byEmp.reduce((s, r) => s + r.seconds, 0);
    return { day, totalSeconds, byEmp };
  });
  const maxSec = Math.max(...cols.map((c) => c.totalSeconds), 0);
  const { top, ticks } = niceTicks(maxSec / 3600, 4);
  const topSec = top * 3600;

  const onCol = (el: HTMLElement, c: (typeof cols)[number]) => {
    setHover(c.day);
    tip.show(el, (
      <>
        <div className="viz-tip-title">{weekday(c.day)}, {fmtYmd(c.day)}</div>
        {c.totalSeconds > 0 ? (
          <>
            <div className="viz-tip-total"><b>{fmtDuration(c.totalSeconds)}</b></div>
            {c.byEmp.map((r) => (
              <div key={r.empId} className="viz-tip-row">
                <span className="viz-key" style={{ background: colorOf(r.empId) }} />
                <b>{fmtDuration(r.seconds)}</b>
                <span className="muted">{nameOf(r.empId)}</span>
              </div>
            ))}
          </>
        ) : (
          <div className="muted">Время не учтено</div>
        )}
      </>
    ));
  };
  const leave = () => { setHover(null); tip.hide(); };

  return (
    <section className="card dash-chart-card">
      <div className="dash-chart-head">
        <h3>Часы по дням недели</h3>
      </div>
      {maxSec === 0 ? (
        <div className="muted small dash-chart-empty">На этой неделе время ещё не списывалось</div>
      ) : (
        <div className="viz" ref={wrap} onPointerLeave={leave}>
          <div className="dch">
            <div className="dch-y nums">
              {ticks.map((v) => (
                <span key={v} style={{ bottom: `${(v / top) * 100}%` }}>{v} ч</span>
              ))}
            </div>
            <div className="dch-plot">
              {ticks.map((v) => (
                <div key={v} className={`dch-grid ${v === 0 ? 'base' : ''}`} style={{ bottom: `${(v / top) * 100}%` }} />
              ))}
              <div className="dch-cols">
                {cols.map((c) => (
                  <div
                    key={c.day}
                    className={`dch-col ${isWeekend(c.day) ? 'weekend' : ''} ${hover === c.day ? 'hover' : ''}`}
                    tabIndex={0}
                    aria-label={`${weekday(c.day)}, ${fmtYmd(c.day)}: ${c.totalSeconds ? fmtDuration(c.totalSeconds) : 'время не учтено'}`}
                    onPointerEnter={(ev) => onCol(ev.currentTarget, c)}
                    onFocus={(ev) => onCol(ev.currentTarget, c)}
                    onBlur={leave}
                  >
                    {c.totalSeconds > 0 && (
                      <div className="dch-stack" style={{ height: `${Math.max(4, (c.totalSeconds / topSec) * 100)}%` }}>
                        {c.byEmp.map((r) => (
                          <div key={r.empId} style={{ flexGrow: r.seconds, background: colorOf(r.empId) }} />
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
          <div className="dch-x">
            {cols.map((c) => (
              <span key={c.day} className={isWeekend(c.day) ? 'we' : ''}>
                {weekday(c.day)}<br />{fmtYmdShort(c.day)}
              </span>
            ))}
          </div>
          {tip.node}
        </div>
      )}
    </section>
  );
}

function TopTasksCard({
  tasks, colorOf, departments, openTask,
}: {
  tasks: NonNullable<DashboardResponse['report']>['tasks'];
  colorOf: (id: number) => string;
  departments: { group_id: number; color: string }[];
  openTask: (id: number) => void;
}) {
  const top = tasks.filter((t) => t.seconds > 0).slice(0, 8);
  const max = top[0]?.seconds || 1;
  return (
    <section className="card dash-chart-card">
      <div className="dash-chart-head">
        <h3>Топ задач по времени</h3>
      </div>
      {top.length === 0 ? (
        <div className="muted small dash-chart-empty">Нет задач с учтённым временем</div>
      ) : (
        <div className="dash-hbar-list">
          {top.map((t) => {
            const pct = Math.max(4, Math.round((t.seconds / max) * 100));
            const segs = Object.entries(t.perEmp)
              .map(([empId, c]) => ({ empId: Number(empId), seconds: c.seconds }))
              .filter((x) => x.seconds > 0)
              .sort((a, b) => b.seconds - a.seconds);
            const depColor = departments.find((d) => d.group_id === t.groupId)?.color;
            return (
              <div key={t.id} className="dash-hbar-row">
                {t.local ? (
                  <button type="button" className="link dash-hbar-label" onClick={() => openTask(t.id)} title={t.title}>
                    {depColor && <DepartmentDot color={depColor} size={7} />}
                    {t.title}
                  </button>
                ) : (
                  <a className="dash-hbar-label" href={t.url} target="_blank" rel="noreferrer" title={t.title}>
                    {depColor && <DepartmentDot color={depColor} size={7} />}
                    {t.title}
                  </a>
                )}
                <div className="dash-hbar-track">
                  <div className="dash-hbar-stack" style={{ width: `${pct}%` }}>
                    {segs.map((s) => (
                      <span key={s.empId} style={{ flexGrow: s.seconds, background: colorOf(s.empId) }} />
                    ))}
                  </div>
                </div>
                <span className="dash-hbar-val">{fmtDuration(t.seconds)}</span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

const HORIZONS: (14 | 30 | 60)[] = [14, 30, 60];

function DashboardAbsencesSection({
  view,
  horizon,
  onHorizon,
}: {
  view: DashboardAbsencesView;
  horizon: 14 | 30 | 60;
  onHorizon: (h: 14 | 30 | 60) => void;
}) {
  const { current, currentCounts, upcoming, dayoffs, totalToWork, totalLeft } = view;
  const fmtRange = (from: string, to: string) =>
    from === to ? fmtYmdShort(from) : `${fmtYmdShort(from)} – ${fmtYmdShort(to)}`;

  return (
    <section className="dash-abs-section">
      <div className="dash-abs-head">
        <h2>Отсутствия и отгулы</h2>
        <a className="btn ghost sm" href="#/absences">Все отсутствия →</a>
      </div>

      <div className="dash-abs-grid">
        {/* 1. Текущие отсутствия: отпуск, отгул, больничный */}
        <div className="card dash-abs-card">
          <div className="dash-chart-head">
            <h3>Сейчас отсутствуют</h3>
            <div className="dash-abs-pills">
              {currentCounts.vacation > 0 && (
                <span className="dash-abs-type-chip" style={{ ['--abs' as string]: ABSENCE_TYPES.vacation.color }}>
                  Отпуск: {currentCounts.vacation}
                </span>
              )}
              {currentCounts.dayoff > 0 && (
                <span className="dash-abs-type-chip" style={{ ['--abs' as string]: ABSENCE_TYPES.dayoff.color }}>
                  Отгул: {currentCounts.dayoff}
                </span>
              )}
              {currentCounts.sick > 0 && (
                <span className="dash-abs-type-chip" style={{ ['--abs' as string]: ABSENCE_TYPES.sick.color }}>
                  Больничный: {currentCounts.sick}
                </span>
              )}
            </div>
          </div>

          {current.length === 0 ? (
            <div className="muted small dash-abs-empty">Все сотрудники сегодня на месте ✓</div>
          ) : (
            <div className="dash-abs-list">
              {current.map((item) => {
                const metaType = ABSENCE_TYPES[item.type];
                return (
                  <div key={item.absence.id} className="dash-abs-row" title={item.absence.comment || undefined}>
                    <Avatar name={item.employee.name} icon={item.employee.photo} size={24} />
                    <div className="dash-abs-main">
                      <div className="dash-abs-top">
                        <a className="dash-abs-name" href={`#/queues?employee=${item.employee.id}`}>
                          {item.employee.name}
                        </a>
                        <span className="dash-abs-type-chip" style={{ ['--abs' as string]: metaType.color }}>
                          {metaType.label}
                        </span>
                      </div>
                      <div className="dash-abs-sub muted small">
                        <span>{fmtRange(item.absence.date_from, item.absence.date_to)}</span>
                        <span>· {daysLeftLabel(item.daysLeft)}</span>
                        {item.absence.comment && <span className="dash-abs-comment">· {item.absence.comment}</span>}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 2. Предстоящие отпуска и отгулы */}
        <div className="card dash-abs-card">
          <div className="dash-chart-head">
            <h3>Предстоящие отпуска и отгулы</h3>
            <div className="seg seg-sm" role="group" aria-label="Горизонт">
              {HORIZONS.map((h) => (
                <button key={h} type="button" className={horizon === h ? 'active' : ''} onClick={() => onHorizon(h)}>
                  {h} дн.
                </button>
              ))}
            </div>
          </div>

          {upcoming.length === 0 ? (
            <div className="muted small dash-abs-empty">В ближайшие {horizon} дн. отпусков и отгулов нет</div>
          ) : (
            <div className="dash-abs-list">
              {upcoming.map((item) => {
                const metaType = ABSENCE_TYPES[item.type];
                return (
                  <div key={item.absence.id} className="dash-abs-row" title={item.absence.comment || undefined}>
                    <Avatar name={item.employee.name} icon={item.employee.photo} size={24} />
                    <div className="dash-abs-main">
                      <div className="dash-abs-top">
                        <a className="dash-abs-name" href={`#/queues?employee=${item.employee.id}`}>
                          {item.employee.name}
                        </a>
                        <span className="dash-abs-type-chip" style={{ ['--abs' as string]: metaType.color }}>
                          {metaType.label}
                        </span>
                      </div>
                      <div className="dash-abs-sub muted small">
                        <b className="dash-abs-until">{daysUntilLabel(item.daysUntil)}</b>
                        <span>· {fmtRange(item.absence.date_from, item.absence.date_to)} ({item.totalDays} дн.)</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 3. Баланс отгулов сотрудников (к отработке и доступно) */}
        <div className="card dash-abs-card">
          <div className="dash-chart-head">
            <h3>Отгулы сотрудников</h3>
            <div className="dash-abs-pills">
              {totalToWork > 0 && <span className="chip warn">к отработке: {fmtHalfDays(totalToWork)} дн.</span>}
              {totalLeft > 0 && <span className="chip accent">доступно: {fmtHalfDays(totalLeft)} дн.</span>}
            </div>
          </div>

          {dayoffs.length === 0 ? (
            <div className="muted small dash-abs-empty">Нет активных отгулов и отработок</div>
          ) : (
            <div className="dash-abs-list">
              {dayoffs.map((row) => (
                <a key={row.employee.id} className="dash-abs-row dash-abs-link-row" href="#/absences">
                  <Avatar name={row.employee.name} icon={row.employee.photo} size={24} />
                  <div className="dash-abs-main">
                    <div className="dash-abs-top">
                      <span className="dash-abs-name">{row.employee.name}</span>
                      <div className="dash-abs-pills">
                        {row.toWork > 0 && (
                          <span className="chip warn" title="Выдано отгулов, нужно отработать">
                            отработать {fmtHalfDays(row.toWork)} дн.
                          </span>
                        )}
                        {row.left > 0 && (
                          <span className="chip accent" title={`Выдано: ${fmtHalfDays(row.granted)}, использовано: ${fmtHalfDays(row.used)}`}>
                            доступно {fmtHalfDays(row.left)} дн.
                          </span>
                        )}
                      </div>
                    </div>
                    {row.employee.department && <div className="muted small">{row.employee.department}</div>}
                  </div>
                </a>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
