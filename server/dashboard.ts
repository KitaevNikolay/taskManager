// Дашборд: фоновый почасовой сбор снимков активности («Сегодня», «Вчера», «Эта неделя») в SQLite.
// При открытии кабинета дашборд читается мгновенно из БД, без принудительных тяжёлых запросов в Б24.
// Все три периода (today, yesterday, week) поддерживаются актуальными каждый час,
// чтобы доотмеченное сегодня время за вчера автоматически попадало в снимки.
import { Router } from 'express';
import { q } from './db.ts';
import { buildReport, type ActCounters, type ActTask, type ActivityReport } from './activity.ts';
import { addDays, daysIn, mskIso, mskParts, todayYmd } from './calendar.ts';
import { emit } from './bus.ts';
import { ScopeError, allUserIds } from './scope.ts';

export type DashboardPeriod = 'today' | 'yesterday' | 'week';
const PERIODS: DashboardPeriod[] = ['today', 'yesterday', 'week'];
const REFRESH_MS = 60 * 60 * 1000; // актуальность снимка — 1 час
const CHECK_INTERVAL_MS = 5 * 60 * 1000; // проверяем устаревшие снимки каждые 5 минут (без пропусков из-за дрейфа)
const MANUAL_COOLDOWN_MS = 2 * 60 * 1000; // защита от частых ручных нажатий «Обновить»

export const dashboardApi = Router();
const uid = (req: any) => req.user.id as number;

/** Диапазон [from, to] (YYYY-MM-DD по Москве) для периода дашборда */
export function dashboardPeriodRange(period: DashboardPeriod, baseToday = todayYmd()): [string, string] {
  if (period === 'today') return [baseToday, baseToday];
  if (period === 'yesterday') {
    const y = addDays(baseToday, -1);
    return [y, y];
  }
  const dow = (new Date(baseToday + 'T00:00:00Z').getUTCDay() + 6) % 7; // 0 = Пн .. 6 = Вс
  return [addDays(baseToday, -dow), baseToday];
}

const zero = () => ({ seconds: 0, entries: 0, status: 0, stage: 0, other: 0 });

/** Нарезать уже собранный отчёт по поддиапазону [from, to] (МСК), чтобы не опрашивать Б24 трижды */
export function sliceReportByRange(report: ActivityReport, from: string, to: string): ActivityReport {
  const fromMs = Date.parse(mskIso(from, '00:00:00'));
  const toMs = Date.parse(mskIso(addDays(to, 1), '00:00:00'));

  const daily: ActivityReport['daily'] = {};
  const totals: ActivityReport['totals'] = {};
  for (const id of report.employees) totals[id] = { ...zero(), tasks: 0 };

  const tasks: ActTask[] = [];
  for (const src of report.tasks) {
    const events = src.events.filter((ev) => {
      const at = Date.parse(ev.at);
      return at >= fromMs && at < toMs;
    });
    if (!events.length) continue;

    let seconds = 0;
    let lastAt = '';
    const perEmp: Record<number, ActCounters> = {};
    for (const ev of events) {
      const c = (perEmp[ev.emp] ||= zero());
      if (ev.kind === 'time') {
        const sec = ev.seconds || 0;
        c.seconds += sec;
        c.entries++;
        seconds += sec;
        const day = mskParts(ev.at).ymd;
        const d = (daily[ev.emp] ||= {});
        d[day] = (d[day] || 0) + sec;
      } else if (ev.kind === 'status') {
        c.status++;
      } else if (ev.kind === 'stage') {
        c.stage++;
      } else {
        c.other++;
      }
      if (ev.at > lastAt) lastAt = ev.at;
    }

    for (const [empKey, c] of Object.entries(perEmp)) {
      const s = totals[Number(empKey)];
      if (!s) continue;
      s.tasks++;
      s.seconds += c.seconds;
      s.entries += c.entries;
      s.status += c.status;
      s.stage += c.stage;
      s.other += c.other;
    }

    tasks.push({ ...src, seconds, lastAt, perEmp, events });
  }

  tasks.sort((a, b) => b.seconds - a.seconds || b.lastAt.localeCompare(a.lastAt));

  return {
    from,
    to,
    generatedAt: report.generatedAt,
    employees: report.employees,
    days: daysIn(from, to),
    daily,
    totals,
    tasks,
  };
}

interface SnapshotRow {
  user_id: number;
  period: DashboardPeriod;
  date_from: string;
  date_to: string;
  payload: string;
  updated_at: string;
}

const inFlight = new Map<number, Promise<void>>();
const lastErrorByUser = new Map<number, string>();

function saveSnapshot(userId: number, period: DashboardPeriod, report: ActivityReport, updatedAt: string) {
  q.run(
    `INSERT INTO dashboard_snapshots(user_id, period, date_from, date_to, payload, updated_at)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(user_id, period) DO UPDATE SET
       date_from = excluded.date_from,
       date_to = excluded.date_to,
       payload = excluded.payload,
       updated_at = excluded.updated_at`,
    userId, period, report.from, report.to, JSON.stringify(report), updatedAt,
  );
}

/** Собрать и сохранить в SQLite снимки Дашборда (today / yesterday / week) для одного пользователя */
export function refreshDashboardForUser(userId: number, baseToday = todayYmd()): Promise<void> {
  const existing = inFlight.get(userId);
  if (existing) return existing;

  const job = (async () => {
    try {
      const empIds = q.all<{ id: number }>('SELECT id FROM employees WHERE user_id = ? ORDER BY sort_order, name', userId).map((r) => r.id);
      const [weekFrom, weekTo] = dashboardPeriodRange('week', baseToday);
      const [todayFrom, todayTo] = dashboardPeriodRange('today', baseToday);
      const [yestFrom, yestTo] = dashboardPeriodRange('yesterday', baseToday);

      if (!empIds.length) {
        const savedAt = new Date().toISOString();
        q.tx(() => {
          for (const [period, [f, t]] of [
            ['week', [weekFrom, weekTo]],
            ['today', [todayFrom, todayTo]],
            ['yesterday', [yestFrom, yestTo]],
          ] as const) {
            saveSnapshot(userId, period, {
              from: f, to: t, generatedAt: savedAt, employees: [], days: daysIn(f, t), daily: {}, totals: {}, tasks: [],
            }, savedAt);
          }
        });
        lastErrorByUser.delete(userId);
        return;
      }

      // Один запрос за текущую неделю покрывает и week, и today, и (Вт–Вс) yesterday (включая доотмеченное за вчера время).
      // В понедельник yesterday относится к прошлой неделе — добираем отдельным запросом.
      const weekReport = await buildReport(userId, empIds, weekFrom, weekTo);
      const todayReport = sliceReportByRange(weekReport, todayFrom, todayTo);
      const yestReport = yestFrom >= weekFrom
        ? sliceReportByRange(weekReport, yestFrom, yestTo)
        : await buildReport(userId, empIds, yestFrom, yestTo);

      const savedAt = new Date().toISOString();
      q.tx(() => {
        saveSnapshot(userId, 'week', weekReport, savedAt);
        saveSnapshot(userId, 'today', todayReport, savedAt);
        saveSnapshot(userId, 'yesterday', yestReport, savedAt);
      });
      lastErrorByUser.delete(userId);
    } catch (e: any) {
      lastErrorByUser.set(userId, e?.message || String(e));
      throw e;
    }
  })().finally(() => {
    inFlight.delete(userId);
    // Всегда уведомляем клиент по завершении (и при успехе, и при ошибке), чтобы индикатор refreshing не зависал
    emit({ type: 'dashboard', userId });
  });

  inFlight.set(userId, job);
  return job;
}

function isSnapshotFresh(row: SnapshotRow | undefined, expectedFrom: string, expectedTo: string, nowMs = Date.now()): boolean {
  if (!row) return false;
  if (row.date_from !== expectedFrom || row.date_to !== expectedTo) return false;
  const age = nowMs - Date.parse(row.updated_at);
  return Number.isFinite(age) && age >= 0 && age < REFRESH_MS;
}

/** Все три периода (today, yesterday, week) присутствуют, соответствуют текущим датам и моложе 1 часа */
export function areAllPeriodsFresh(userId: number, baseToday = todayYmd(), nowMs = Date.now()): boolean {
  const rows = q.all<SnapshotRow>('SELECT * FROM dashboard_snapshots WHERE user_id = ?', userId);
  const byPeriod = new Map(rows.map((r) => [r.period, r]));
  for (const period of PERIODS) {
    const [from, to] = dashboardPeriodRange(period, baseToday);
    if (!isSnapshotFresh(byPeriod.get(period), from, to, nowMs)) return false;
  }
  return true;
}

/** Фоновое обновление устаревших снимков (today / yesterday / week) для всех пользователей с сотрудниками */
export async function refreshDueDashboards(baseToday = todayYmd()) {
  for (const userId of allUserIds()) {
    const hasEmps = q.get<{ n: number }>('SELECT COUNT(*) AS n FROM employees WHERE user_id = ?', userId)?.n ?? 0;
    if (!hasEmps) continue;
    if (areAllPeriodsFresh(userId, baseToday)) continue;
    try {
      await refreshDashboardForUser(userId, baseToday);
    } catch (e: any) {
      console.error(`[dashboard] user=${userId}:`, e?.message || e);
    }
  }
}

dashboardApi.get('/dashboard', (req, res) => {
  const u = uid(req);
  const rawPeriod = String(req.query.period || 'today');
  if (!PERIODS.includes(rawPeriod as DashboardPeriod)) {
    throw new ScopeError(400, 'Период должен быть: today, yesterday или week');
  }
  const period = rawPeriod as DashboardPeriod;
  const today = todayYmd();
  const [from, to] = dashboardPeriodRange(period, today);
  const row = q.get<SnapshotRow>('SELECT * FROM dashboard_snapshots WHERE user_id = ? AND period = ?', u, period);
  const fresh = isSnapshotFresh(row, from, to);
  const allFresh = fresh && areAllPeriodsFresh(u, today);

  // Никогда не блокируем ответ запросом в Б24: если любой из 3 снимков (today/yesterday/week) устарел — обновляем все 3 в фоне
  const hasEmps = (q.get<{ n: number }>('SELECT COUNT(*) AS n FROM employees WHERE user_id = ?', u)?.n ?? 0) > 0;
  if (!allFresh && hasEmps && !req.query.noWarm && !inFlight.has(u)) {
    void refreshDashboardForUser(u, today).catch((e: any) => console.error(`[dashboard] warm user=${u}:`, e?.message || e));
  }

  let report: ActivityReport | null = null;
  if (row) {
    try {
      report = JSON.parse(row.payload) as ActivityReport;
    } catch {
      report = null;
    }
  }

  res.json({
    period,
    from: row?.date_from || from,
    to: row?.date_to || to,
    updatedAt: row?.updated_at || null,
    refreshing: inFlight.has(u),
    stale: !fresh,
    lastError: lastErrorByUser.get(u) || null,
    nextRefreshMin: 60,
    report,
  });
});

/** Явный ручной запуск пересборки снимков (today / yesterday / week) в фоне, с защитой от спама */
dashboardApi.post('/dashboard/refresh', (req, res) => {
  const u = uid(req);
  const hasEmps = (q.get<{ n: number }>('SELECT COUNT(*) AS n FROM employees WHERE user_id = ?', u)?.n ?? 0) > 0;
  if (!hasEmps) return res.json({ started: false, refreshing: false });
  if (inFlight.has(u)) return res.json({ started: false, refreshing: true });

  const today = todayYmd();
  const force = Boolean(req.query.force);
  if (!force && areAllPeriodsFresh(u, today)) {
    const latest = q.get<{ updated_at: string }>('SELECT MIN(updated_at) AS updated_at FROM dashboard_snapshots WHERE user_id = ?', u);
    const age = latest ? Date.now() - Date.parse(latest.updated_at) : Infinity;
    if (Number.isFinite(age) && age >= 0 && age < MANUAL_COOLDOWN_MS) {
      return res.json({
        started: false,
        refreshing: false,
        cooldownSec: Math.ceil((MANUAL_COOLDOWN_MS - age) / 1000),
      });
    }
  }

  void refreshDashboardForUser(u, today).catch((e: any) => console.error(`[dashboard] manual user=${u}:`, e?.message || e));
  res.json({ started: true, refreshing: true });
});

let bootTimer: NodeJS.Timeout | null = null;
let loopTimer: NodeJS.Timeout | null = null;

export function startDashboardLoop() {
  stopDashboardLoop();
  // Запускаем прогрев через 8 сек после старта (после первичного sync задач),
  // далее проверяем устаревшие снимки каждые 5 минут (обновление каждого пользователя — раз в час).
  bootTimer = setTimeout(() => {
    void refreshDueDashboards();
    loopTimer = setInterval(() => void refreshDueDashboards(), CHECK_INTERVAL_MS);
    loopTimer.unref?.();
  }, 8000);
  bootTimer.unref?.();
}

export function stopDashboardLoop() {
  if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
  if (loopTimer) { clearInterval(loopTimer); loopTimer = null; }
}
