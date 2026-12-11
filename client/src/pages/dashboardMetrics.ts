// Чистые расчётные функции для Дашборда (часы по часам МСК, таблица учёта сотрудников, KPI)
import type { ActivityReport, Department, Employee } from '../api';
import { groupActivityByProject, type ProjectActivityGroup } from './activityProjects';

export interface HourlyBucket {
  hour: number; // 0..23 МСК
  label: string; // "09:00"
  totalSeconds: number;
  byEmp: { empId: number; seconds: number }[];
}

export interface DashboardEmployeeRow {
  employee: Employee;
  seconds: number;
  entries: number;
  tasks: number;
  status: number;
  stage: number;
  other: number;
  logged: boolean;
}

export interface DashboardSummary {
  totalSeconds: number;
  totalEntries: number;
  totalTasks: number;
  tasksWithTime: number;
  totalStatus: number;
  totalStage: number;
  totalOther: number;
  loggedEmployees: number;
  notLoggedEmployees: number;
  employeeRows: DashboardEmployeeRow[];
  projectGroups: ProjectActivityGroup[];
  hourlyBuckets: HourlyBucket[];
}

/** Извлекает час суток (0..23) по Москве (UTC+3) из ISO-даты */
export function mskHourOf(iso: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return 0;
  // МСК = UTC+3 круглый год (без летнего времени с 2014)
  return new Date(ms + 3 * 3600e3).getUTCHours();
}

/**
 * Почасовая разбивка учтённого времени за один день (МСК).
 * Диапазон часов покрывает рабочее окно 09..19 и расширяется, если есть записи раньше или позже.
 */
export function buildHourlyBuckets(report: ActivityReport): HourlyBucket[] {
  const map = new Map<number, Map<number, number>>();
  let minH = 9;
  let maxH = 19;

  for (const t of report.tasks) {
    for (const ev of t.events) {
      if (ev.kind !== 'time' || !ev.seconds) continue;
      const h = mskHourOf(ev.at);
      if (h < minH) minH = h;
      if (h > maxH) maxH = h;
      let empMap = map.get(h);
      if (!empMap) {
        empMap = new Map();
        map.set(h, empMap);
      }
      empMap.set(ev.emp, (empMap.get(ev.emp) || 0) + ev.seconds);
    }
  }

  const out: HourlyBucket[] = [];
  for (let h = minH; h <= maxH; h++) {
    const empMap = map.get(h);
    const byEmp = empMap
      ? [...empMap.entries()]
          .map(([empId, seconds]) => ({ empId, seconds }))
          .sort((a, b) => b.seconds - a.seconds)
      : [];
    const totalSeconds = byEmp.reduce((s, r) => s + r.seconds, 0);
    out.push({
      hour: h,
      label: `${String(h).padStart(2, '0')}:00`,
      totalSeconds,
      byEmp,
    });
  }
  return out;
}

/**
 * Сводка для дашборда: KPI, таблица «кто учёл время и сколько», разбивка по проектам и по часам.
 */
export function buildDashboardSummary(
  report: ActivityReport,
  employees: Employee[],
  departments: Department[],
): DashboardSummary {
  const empById = new Map(employees.map((e) => [e.id, e]));
  const ids = new Set<number>([...employees.map((e) => e.id), ...report.employees]);

  const employeeRows: DashboardEmployeeRow[] = [];
  let totalSeconds = 0;
  let totalEntries = 0;
  let totalStatus = 0;
  let totalStage = 0;
  let totalOther = 0;

  for (const id of ids) {
    const t = report.totals[id];
    const emp: Employee = empById.get(id) || {
      id,
      name: `#${id}`,
      department: null,
      email: null,
      position: null,
      photo: null,
      sort_order: 9999,
      is_buffer: 0,
      dayoff_granted: 0,
    };
    const seconds = t?.seconds || 0;
    const entries = t?.entries || 0;
    const tasks = t?.tasks || 0;
    const status = t?.status || 0;
    const stage = t?.stage || 0;
    const other = t?.other || 0;

    totalSeconds += seconds;
    totalEntries += entries;
    totalStatus += status;
    totalStage += stage;
    totalOther += other;

    employeeRows.push({
      employee: emp,
      seconds,
      entries,
      tasks,
      status,
      stage,
      other,
      logged: seconds > 0,
    });
  }

  employeeRows.sort((a, b) => {
    if (b.seconds !== a.seconds) return b.seconds - a.seconds;
    const actA = a.status + a.stage + a.other + a.tasks;
    const actB = b.status + b.stage + b.other + b.tasks;
    if (actB !== actA) return actB - actA;
    return a.employee.name.localeCompare(b.employee.name, 'ru');
  });

  const loggedEmployees = employeeRows.filter((r) => r.logged).length;
  const notLoggedEmployees = employeeRows.length - loggedEmployees;
  const tasksWithTime = report.tasks.filter((t) => t.seconds > 0).length;
  const projectGroups = groupActivityByProject(report.tasks, departments);
  const hourlyBuckets = buildHourlyBuckets(report);

  return {
    totalSeconds,
    totalEntries,
    totalTasks: report.tasks.length,
    tasksWithTime,
    totalStatus,
    totalStage,
    totalOther,
    loggedEmployees,
    notLoggedEmployees,
    employeeRows,
    projectGroups,
    hourlyBuckets,
  };
}
