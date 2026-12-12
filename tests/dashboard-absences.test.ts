import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDashboardAbsences,
  daysLeftLabel,
  daysUntilLabel,
  fmtHalfDays,
} from '../client/src/pages/dashboardAbsences.ts';
import type { Absence, Employee } from '../client/src/api.ts';

function emp(id: number, name: string, dayoff?: Employee['dayoff']): Employee {
  return {
    id,
    name,
    department: null,
    email: null,
    position: null,
    photo: null,
    sort_order: id,
    is_buffer: 0,
    dayoff_granted: 0,
    dayoff,
  };
}

test('buildDashboardAbsences splits current (vacation/dayoff/sick), upcoming (within horizon), and dayoff balances', () => {
  const today = '2026-12-12';
  const employees: Employee[] = [
    emp(1, 'Иванов Иван', { granted: 2, used: 1, left: 1, to_work: 1.5, open_grants: 1, legacy_granted: 0 }),
    emp(2, 'Петрова Анна', { granted: 3, used: 0, left: 3, to_work: 0, open_grants: 0, legacy_granted: 3 }),
    emp(3, 'Сидоров Олег', { granted: 0, used: 0, left: 0, to_work: 0, open_grants: 0, legacy_granted: 0 }),
    emp(4, 'Козлова Мария'),
  ];

  const absences: Absence[] = [
    // Current sick
    { id: 1, employee_id: 3, type: 'sick', date_from: '2026-12-10', date_to: '2026-12-15', comment: 'ОРВИ' },
    // Current vacation ending today
    { id: 2, employee_id: 1, type: 'vacation', date_from: '2026-12-08', date_to: '2026-12-12', comment: null },
    // Current dayoff
    { id: 3, employee_id: 2, type: 'dayoff', date_from: '2026-12-12', date_to: '2026-12-12', comment: null },
    // Upcoming vacation in 5 days (inside 14d & 30d)
    { id: 4, employee_id: 4, type: 'vacation', date_from: '2026-12-17', date_to: '2026-12-23', comment: 'Отпуск' },
    // Upcoming dayoff in 20 days (outside 14d, inside 30d)
    { id: 5, employee_id: 1, type: 'dayoff', date_from: '2027-01-01', date_to: '2027-01-01', comment: null },
    // Upcoming vacation in 50 days (outside 30d, inside 60d)
    { id: 6, employee_id: 2, type: 'vacation', date_from: '2027-01-31', date_to: '2027-02-07', comment: null },
    // Past absence — excluded
    { id: 7, employee_id: 4, type: 'vacation', date_from: '2026-11-01', date_to: '2026-11-10', comment: null },
  ];

  const view30 = buildDashboardAbsences(absences, employees, today, 30);
  assert.equal(view30.current.length, 3);
  assert.deepEqual(view30.currentCounts, { vacation: 1, dayoff: 1, sick: 1 });
  // Sorted: sick first, then vacation, then dayoff
  assert.deepEqual(view30.current.map((x) => x.type), ['sick', 'vacation', 'dayoff']);
  assert.equal(view30.current[0].daysLeft, 4); // 12..15 inclusive
  assert.equal(view30.current[1].daysLeft, 1); // ends today

  // Upcoming within 30d: id=4 (5 days) and id=5 (20 days)
  assert.deepEqual(view30.upcoming.map((x) => x.absence.id), [4, 5]);
  assert.equal(view30.upcoming[0].daysUntil, 5);
  assert.equal(view30.upcoming[0].totalDays, 7);

  // Horizon 14d only includes id=4; horizon 60d includes id=4, 5, 6
  assert.deepEqual(buildDashboardAbsences(absences, employees, today, 14).upcoming.map((x) => x.absence.id), [4]);
  assert.deepEqual(buildDashboardAbsences(absences, employees, today, 60).upcoming.map((x) => x.absence.id), [4, 5, 6]);

  // Dayoff balances: employee 1 (to_work 1.5) before employee 2 (left 3), employee 3 & 4 excluded
  assert.deepEqual(view30.dayoffs.map((d) => d.employee.id), [1, 2]);
  assert.equal(view30.totalToWork, 1.5);
  assert.equal(view30.totalLeft, 4);
});

test('formatting helpers format half days and relative labels cleanly', () => {
  assert.equal(fmtHalfDays(1.5), '1,5');
  assert.equal(fmtHalfDays(2), '2');
  assert.equal(daysUntilLabel(1), 'завтра');
  assert.equal(daysUntilLabel(2), 'послезавтра');
  assert.equal(daysUntilLabel(6), 'через 6 дн.');
  assert.equal(daysLeftLabel(1), 'последний день');
  assert.equal(daysLeftLabel(4), 'ещё 4 дн.');
});
