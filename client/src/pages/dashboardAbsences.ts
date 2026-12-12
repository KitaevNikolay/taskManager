// Чистые расчётные функции для блока «Отсутствия и отгулы» на Дашборде.
import { addDays, daysCount, type Absence, type AbsenceType, type Employee } from '../api';

export interface DashboardAbsenceItem {
  absence: Absence;
  employee: Employee;
  type: AbsenceType;
  totalDays: number;
  /** Для текущих: сколько дней осталось (включая сегодня). Для предстоящих: через сколько дней старт. */
  daysLeft: number;
  daysUntil: number;
}

export interface DashboardDayoffRow {
  employee: Employee;
  toWork: number;
  left: number;
  granted: number;
  used: number;
  openGrants: number;
}

export interface DashboardAbsencesView {
  current: DashboardAbsenceItem[];
  currentCounts: Record<AbsenceType, number>;
  upcoming: DashboardAbsenceItem[];
  dayoffs: DashboardDayoffRow[];
  totalToWork: number;
  totalLeft: number;
}

const TYPE_ORDER: Record<AbsenceType, number> = { sick: 0, vacation: 1, dayoff: 2 };

export function fmtHalfDays(n: number): string {
  const rounded = Math.round(n * 2) / 2 || 0;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace('.', ',');
}

export function daysUntilLabel(daysUntil: number): string {
  if (daysUntil <= 1) return 'завтра';
  if (daysUntil === 2) return 'послезавтра';
  return `через ${daysUntil} дн.`;
}

export function daysLeftLabel(daysLeft: number): string {
  if (daysLeft <= 1) return 'последний день';
  return `ещё ${daysLeft} дн.`;
}

/**
 * Разбивает отсутствия на текущие (сегодня: отпуска, отгулы, больничные),
 * предстоящие (отпуска и отгулы в пределах horizonDays) и сводку по балансу отгулов.
 */
export function buildDashboardAbsences(
  absences: Absence[],
  employees: Employee[],
  todayYmd: string,
  horizonDays: 14 | 30 | 60 = 30,
): DashboardAbsencesView {
  const empById = new Map(employees.map((e) => [e.id, e]));
  const horizonEnd = addDays(todayYmd, horizonDays);

  const current: DashboardAbsenceItem[] = [];
  const currentCounts: Record<AbsenceType, number> = { vacation: 0, dayoff: 0, sick: 0 };
  const upcoming: DashboardAbsenceItem[] = [];

  for (const a of absences) {
    const employee = empById.get(a.employee_id);
    if (!employee) continue;
    const totalDays = a.days ?? daysCount(a.date_from, a.date_to);

    if (a.date_from <= todayYmd && a.date_to >= todayYmd) {
      currentCounts[a.type] = (currentCounts[a.type] || 0) + 1;
      current.push({
        absence: a,
        employee,
        type: a.type,
        totalDays,
        daysLeft: daysCount(todayYmd, a.date_to),
        daysUntil: 0,
      });
    } else if (a.date_from > todayYmd && a.date_from <= horizonEnd) {
      // В предстоящих показываем отпуска и отгулы (плюс запланированный больничный, если внесён)
      if (a.type === 'vacation' || a.type === 'dayoff') {
        const until = daysCount(todayYmd, a.date_from) - 1;
        upcoming.push({
          absence: a,
          employee,
          type: a.type,
          totalDays,
          daysLeft: totalDays,
          daysUntil: until,
        });
      }
    }
  }

  current.sort((a, b) => {
    if (TYPE_ORDER[a.type] !== TYPE_ORDER[b.type]) return TYPE_ORDER[a.type] - TYPE_ORDER[b.type];
    if (a.absence.date_to !== b.absence.date_to) return a.absence.date_to.localeCompare(b.absence.date_to);
    return a.employee.name.localeCompare(b.employee.name, 'ru');
  });

  upcoming.sort((a, b) => {
    if (a.absence.date_from !== b.absence.date_from) return a.absence.date_from.localeCompare(b.absence.date_from);
    if (TYPE_ORDER[a.type] !== TYPE_ORDER[b.type]) return TYPE_ORDER[a.type] - TYPE_ORDER[b.type];
    return a.employee.name.localeCompare(b.employee.name, 'ru');
  });

  const dayoffs: DashboardDayoffRow[] = [];
  let totalToWork = 0;
  let totalLeft = 0;

  for (const employee of employees) {
    const d = employee.dayoff;
    if (!d) continue;
    const toWork = d.to_work || 0;
    const left = d.left || 0;
    if (toWork <= 0 && left <= 0) continue;
    totalToWork += toWork;
    totalLeft += left;
    dayoffs.push({
      employee,
      toWork,
      left,
      granted: d.granted || 0,
      used: d.used || 0,
      openGrants: d.open_grants || 0,
    });
  }

  dayoffs.sort((a, b) => {
    if (b.toWork !== a.toWork) return b.toWork - a.toWork;
    if (b.left !== a.left) return b.left - a.left;
    return a.employee.name.localeCompare(b.employee.name, 'ru');
  });

  return {
    current,
    currentCounts,
    upcoming,
    dayoffs,
    totalToWork: Math.round(totalToWork * 2) / 2 || 0,
    totalLeft: Math.round(totalLeft * 2) / 2 || 0,
  };
}
