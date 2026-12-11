import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDashboardSummary, buildHourlyBuckets, mskHourOf } from '../client/src/pages/dashboardMetrics.ts';
import { applyPendingPatches, topKanbanEmployees } from '../client/src/pages/kanbanHelpers.ts';
import type { ActivityReport, Department, Employee, Task } from '../client/src/api.ts';

function emp(id: number, name: string, extra: Partial<Employee> = {}): Employee {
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
    ...extra,
  };
}

test('mskHourOf extracts Moscow (UTC+3) hour accurately', () => {
  assert.equal(mskHourOf('2026-12-10T11:30:00+03:00'), 11);
  assert.equal(mskHourOf('2026-12-10T07:15:00Z'), 10);
  assert.equal(mskHourOf('2026-12-10T22:10:00Z'), 1);
});

test('buildDashboardSummary computes KPIs, hourly buckets, logged/not-logged counts and project groups', () => {
  const employees: Employee[] = [
    emp(10, 'Иванов Иван'),
    emp(11, 'Петрова Анна'),
    emp(12, 'Сидоров Олег'),
  ];
  const departments: Department[] = [
    { id: 1, group_id: 7, title: 'Маркетинг', color: '#2f6fed', sort_order: 1, lead_id: 10, lead_name: 'Иванов Иван' },
  ];
  const report: ActivityReport = {
    from: '2026-12-10',
    to: '2026-12-10',
    generatedAt: '2026-12-10T15:00:00Z',
    employees: [10, 11, 12],
    days: ['2026-12-10'],
    daily: { 10: { '2026-12-10': 5400 }, 11: { '2026-12-10': 1800 } },
    totals: {
      10: { seconds: 5400, entries: 2, status: 1, stage: 2, other: 0, tasks: 2 },
      11: { seconds: 1800, entries: 1, status: 0, stage: 1, other: 3, tasks: 1 },
      12: { seconds: 0, entries: 0, status: 0, stage: 0, other: 1, tasks: 1 },
    },
    tasks: [
      {
        id: 1, title: 'Задача 1', status: 'В работе', groupId: 7, group: 'Маркетинг', url: '', local: true,
        seconds: 5400, lastAt: '2026-12-10T14:00:00+03:00',
        perEmp: { 10: { seconds: 3600, entries: 1, status: 1, stage: 1, other: 0 }, 11: { seconds: 1800, entries: 1, status: 0, stage: 1, other: 0 } },
        events: [
          { at: '2026-12-10T10:15:00+03:00', emp: 10, kind: 'time', text: '', seconds: 3600 },
          { at: '2026-12-10T10:45:00+03:00', emp: 11, kind: 'time', text: '', seconds: 1800 },
        ],
      },
      {
        id: 2, title: 'Задача 2', status: 'Ждёт', groupId: null, group: null, url: '', local: false,
        seconds: 1800, lastAt: '2026-12-10T08:30:00+03:00',
        perEmp: { 10: { seconds: 1800, entries: 1, status: 0, stage: 1, other: 0 } },
        events: [
          { at: '2026-12-10T08:30:00+03:00', emp: 10, kind: 'time', text: '', seconds: 1800 },
        ],
      },
    ],
  };

  const sum = buildDashboardSummary(report, employees, departments);
  assert.equal(sum.totalSeconds, 7200);
  assert.equal(sum.totalEntries, 3);
  assert.equal(sum.loggedEmployees, 2);
  assert.equal(sum.notLoggedEmployees, 1);
  assert.deepEqual(sum.employeeRows.map((r) => r.employee.id), [10, 11, 12]);
  assert.equal(sum.employeeRows[2].logged, false);

  const buckets = buildHourlyBuckets(report);
  // Expanded down to 08:00 because of the 08:30 log
  assert.equal(buckets[0].hour, 8);
  assert.equal(buckets[0].totalSeconds, 1800);
  const h10 = buckets.find((b) => b.hour === 10)!;
  assert.equal(h10.totalSeconds, 5400);
  assert.equal(h10.byEmp.length, 2);
  assert.equal(h10.byEmp[0].empId, 10);
});

test('topKanbanEmployees sorts by kanban_views desc, caps at 10, and keeps activeId visible', () => {
  const list = Array.from({ length: 15 }, (_, i) =>
    emp(i + 1, `Сотрудник ${i + 1}`, { kanban_views: i < 5 ? (5 - i) * 3 : 0 }),
  );
  // Active is #15 (0 views) — must still appear in the 10 items
  const top = topKanbanEmployees(list, 15, 10);
  assert.equal(top.length, 10);
  assert.equal(top[0].id, 1);
  assert.equal(top[1].id, 2);
  assert.ok(top.some((e) => e.id === 15), 'active employee must be included in sidebar');
});

test('applyPendingPatches preserves in-flight optimistic stage moves over stale GET /tasks snapshots', () => {
  const fetched = [
    { id: 101, stage_id: 1, title: 'A' } as Task,
    { id: 102, stage_id: 1, title: 'B' } as Task,
  ];
  const pending = new Map([[101, { patch: { stage_id: 2 }, seq: 5 }]]);
  const merged = applyPendingPatches(fetched, pending);
  assert.equal(merged[0].stage_id, 2);
  assert.equal(merged[1].stage_id, 1);
});
