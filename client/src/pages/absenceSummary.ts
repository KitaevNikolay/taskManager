import { daysCount, type Absence, type Employee } from '../api';

export interface EmployeeYearSummary {
  vacationDays: number;
  vacationPeriods: number;
  sickDays: number;
  dayoffDays: number;
  hasVacation: boolean;
}

export interface VacationCompleteness {
  year: number;
  totalEligible: number;
  filledCount: number;
  missingIds: number[];
  totalVacationDays: number;
  byEmployee: Record<number, EmployeeYearSummary>;
}

/** Количество календарных дней отсутствия, приходящихся на указанный год */
export function daysInYear(a: Pick<Absence, 'date_from' | 'date_to'>, year: number): number {
  const y = String(year).padStart(4, '0');
  const yearStart = `${y}-01-01`;
  const yearEnd = `${y}-12-31`;
  const s = a.date_from < yearStart ? yearStart : a.date_from;
  const f = a.date_to > yearEnd ? yearEnd : a.date_to;
  return s <= f ? daysCount(s, f) : 0;
}

/** Сводка отсутствий за год и контроль полноты заполнения отпусков (без буферных сотрудников) */
export function vacationCompleteness(
  employees: Pick<Employee, 'id' | 'is_buffer'>[],
  absences: Pick<Absence, 'employee_id' | 'type' | 'date_from' | 'date_to'>[],
  year: number,
): VacationCompleteness {
  const byEmployee: Record<number, EmployeeYearSummary> = {};
  for (const e of employees) {
    byEmployee[e.id] = {
      vacationDays: 0,
      vacationPeriods: 0,
      sickDays: 0,
      dayoffDays: 0,
      hasVacation: false,
    };
  }

  for (const a of absences) {
    const summary = byEmployee[a.employee_id];
    if (!summary) continue;
    const d = daysInYear(a, year);
    if (d <= 0) continue;
    if (a.type === 'vacation') {
      summary.vacationDays += d;
      summary.vacationPeriods += 1;
      summary.hasVacation = true;
    } else if (a.type === 'sick') {
      summary.sickDays += d;
    } else if (a.type === 'dayoff') {
      summary.dayoffDays += d;
    }
  }

  let totalEligible = 0;
  let filledCount = 0;
  let totalVacationDays = 0;
  const missingIds: number[] = [];

  for (const e of employees) {
    if (e.is_buffer) continue;
    totalEligible += 1;
    const summary = byEmployee[e.id];
    totalVacationDays += summary.vacationDays;
    if (summary.hasVacation) {
      filledCount += 1;
    } else {
      missingIds.push(e.id);
    }
  }

  return {
    year,
    totalEligible,
    filledCount,
    missingIds,
    totalVacationDays,
    byEmployee,
  };
}
