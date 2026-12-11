import test from 'node:test';
import assert from 'node:assert/strict';
import type { Employee, Meta, Task } from '../client/src/api.ts';
import { computeQueueStats, groupQueuesByProject } from '../client/src/pages/queuesProjects.ts';

function makeEmployee(overrides: Partial<Employee> & { id: number; name: string }): Employee {
  return {
    department: null,
    email: null,
    position: null,
    photo: null,
    sort_order: 1,
    is_buffer: 0,
    dayoff_granted: 0,
    absence_now: null,
    absence_next: null,
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> & { id: number }): Task {
  return {
    title: `Задача #${overrides.id}`,
    status: 2,
    stage_id: null,
    group_id: null,
    group_name: null,
    responsible_id: null,
    responsible_name: null,
    responsible_icon: null,
    creator_name: null,
    priority: null,
    parent_id: null,
    created_date: null,
    changed_date: null,
    activity_date: null,
    closed_date: null,
    deadline: null,
    start_date_plan: null,
    end_date_plan: null,
    time_estimate: null,
    depends_on: [],
    tags: [],
    responsible_since: null,
    stage_since: null,
    unread_alerts: 0,
    queue_pos: null,
    is_employee: true,
    notify: null,
    department_id: null,
    ...overrides,
  };
}

function makeMeta(overrides: Partial<Meta> = {}): Meta {
  return {
    portalUrl: 'https://bitrix.test',
    selfUserId: 1,
    departments: [],
    allStages: [],
    workStageIds: [],
    pauseStageIds: [],
    groupsWithWork: [],
    workByGroup: {},
    statusNames: {},
    sync: { running: false, lastSyncAt: null, lastError: null },
    ...overrides,
  };
}

test('computeQueueStats computes open, working (stage vs status), next, overdue, estHours, idle, overloaded, load', () => {
  const emp = makeEmployee({ id: 10, name: 'Иван' });
  const meta = makeMeta({
    groupsWithWork: [100],
    workStageIds: [1001],
    pauseStageIds: [1002],
  });
  const past = new Date(Date.now() - 3600_000).toISOString();
  const future = new Date(Date.now() + 72 * 3600_000).toISOString();

  const tasks: Task[] = [
    // Paused in stage-based group 100
    makeTask({ id: 1, group_id: 100, stage_id: 1002, status: 3, time_estimate: 3600 }),
    // Supposedly control (status 4) in non-stage group
    makeTask({ id: 2, group_id: 200, status: 4, deadline: past, time_estimate: 1800 }),
    // Next candidate (queued, non-working, non-paused, status 2)
    makeTask({ id: 3, group_id: 200, status: 2, deadline: future, time_estimate: 5400 }),
    // Working by stage in group 100
    makeTask({ id: 4, group_id: 100, stage_id: 1001, status: 2, deadline: past }),
  ];

  const stats = computeQueueStats(meta, emp, tasks, 3);
  assert.equal(stats.open, 4);
  assert.deepEqual(stats.working.map((t) => t.id), [4]);
  assert.equal(stats.next?.id, 3);
  assert.equal(stats.overdue, 2);
  assert.equal(stats.estHours, 3); // (3600 + 1800 + 5400) / 3600 = 3
  assert.equal(stats.absent, false);
  assert.equal(stats.idle, false);
  assert.equal(stats.overloaded, true);
  assert.equal(stats.load, 4 / 3);

  const absentEmp = makeEmployee({
    id: 11,
    name: 'Пётр',
    absence_now: { id: 1, employee_id: 11, type: 'vacation', date_from: '2026-12-01', date_to: '2026-12-20', comment: null },
  });
  const absentStats = computeQueueStats(meta, absentEmp, [makeTask({ id: 5, status: 2 })], 0);
  assert.equal(absentStats.absent, true);
  assert.equal(absentStats.idle, false);
  assert.equal(absentStats.load, 0);
});

test('groupQueuesByProject orders connected departments by sort_order, then unknown groups by title, then Без проекта last', () => {
  const emp1 = makeEmployee({ id: 1, name: 'Анна' });
  const emp2 = makeEmployee({ id: 2, name: 'Борис' });

  const meta = makeMeta({
    departments: [
      { id: 1, group_id: 20, title: 'Второй отдел', color: '#2e9d4f', sort_order: 2, lead_id: 2, lead_name: 'Борис' },
      { id: 2, group_id: 10, title: 'Первый отдел', color: '#2f6fed', sort_order: 1, lead_id: 1, lead_name: 'Анна' },
      { id: 3, group_id: 30, title: 'Пустой отдел', color: '#d9822b', sort_order: 3, lead_id: null, lead_name: null },
    ],
  });

  const queues = [
    {
      employee: emp1,
      tasks: [
        makeTask({ id: 101, group_id: 0, group_name: null, status: 2 }),
        makeTask({ id: 102, group_id: 99, group_name: 'Янтарь', status: 2 }),
        makeTask({ id: 103, group_id: 20, group_name: 'Второй отдел', status: 3 }),
      ],
    },
    {
      employee: emp2,
      tasks: [
        makeTask({ id: 201, group_id: null, group_name: null, status: 3 }),
        makeTask({ id: 202, group_id: 88, group_name: 'Альфа', status: 2 }),
        makeTask({ id: 203, group_id: 10, group_name: 'Первый отдел', status: 2 }),
      ],
    },
  ];

  const groups = groupQueuesByProject(meta, queues, 8);
  assert.deepEqual(
    groups.map((g) => ({ groupId: g.groupId, title: g.title, color: g.color, leadId: g.leadId, leadName: g.leadName })),
    [
      { groupId: 10, title: 'Первый отдел', color: '#2f6fed', leadId: 1, leadName: 'Анна' },
      { groupId: 20, title: 'Второй отдел', color: '#2e9d4f', leadId: 2, leadName: 'Борис' },
      { groupId: 88, title: 'Альфа', color: null, leadId: null, leadName: null },
      { groupId: 99, title: 'Янтарь', color: null, leadId: null, leadName: null },
      { groupId: 0, title: 'Без проекта', color: null, leadId: null, leadName: null },
    ],
  );

  // null and 0 group_ids merge into a single «Без проекта» group
  const noProject = groups.find((g) => g.groupId === 0)!;
  assert.equal(noProject.rows.length, 2);
  assert.equal(noProject.open, 2);
});

test('groupQueuesByProject computes project-scoped stats, idleEmployees, overdue, and totalOpen across all projects', () => {
  const emp1 = makeEmployee({ id: 1, name: 'Анна' }); // working in proj 10, NOT working in proj 20
  const emp2 = makeEmployee({ id: 2, name: 'Борис' }); // not working in proj 10
  const emp3 = makeEmployee({
    id: 3,
    name: 'Вера',
    absence_now: { id: 9, employee_id: 3, type: 'sick', date_from: '2026-12-01', date_to: '2026-12-15', comment: null },
  }); // absent in proj 10 -> not idle

  const past = new Date(Date.now() - 86400_000).toISOString();
  const meta = makeMeta({
    departments: [
      { id: 1, group_id: 10, title: 'Маркетинг', color: '#2f6fed', sort_order: 1, lead_id: 1, lead_name: 'Анна' },
      { id: 2, group_id: 20, title: 'Разработка', color: '#2e9d4f', sort_order: 2, lead_id: null, lead_name: null },
    ],
    groupsWithWork: [10],
    workStageIds: [501],
    pauseStageIds: [502],
  });

  const queues = [
    {
      employee: emp1,
      tasks: [
        makeTask({ id: 1, group_id: 10, stage_id: 501, status: 2 }), // working in 10
        makeTask({ id: 2, group_id: 10, stage_id: 501, status: 2, deadline: past }), // 2nd working + overdue in 10
        makeTask({ id: 3, group_id: 20, status: 2, deadline: past }), // queued in 20 -> idle in 20!
      ],
    },
    {
      employee: emp2,
      tasks: [
        makeTask({ id: 4, group_id: 10, stage_id: 500, status: 3, deadline: past }), // stage 500 != 501 in groupsWithWork[10], so NOT working -> idle in 10
      ],
    },
    {
      employee: emp3,
      tasks: [
        makeTask({ id: 5, group_id: 10, stage_id: 500, status: 2 }), // absent -> NOT idle
      ],
    },
  ];

  const groups = groupQueuesByProject(meta, queues, 8);
  assert.equal(groups.length, 2);

  const mkt = groups[0];
  assert.equal(mkt.groupId, 10);
  assert.equal(mkt.open, 4);
  assert.equal(mkt.working, 2);
  assert.equal(mkt.overdue, 2);
  assert.equal(mkt.idleEmployees, 1); // only Борис; Анна works, Вера is absent
  assert.deepEqual(
    mkt.rows.map((r) => ({ id: r.queue.employee.id, projOpen: r.stats.open, totalOpen: r.totalOpen })),
    [
      { id: 1, projOpen: 2, totalOpen: 3 },
      { id: 2, projOpen: 1, totalOpen: 1 },
      { id: 3, projOpen: 1, totalOpen: 1 },
    ],
  );

  const dev = groups[1];
  assert.equal(dev.groupId, 20);
  assert.equal(dev.open, 1);
  assert.equal(dev.working, 0);
  assert.equal(dev.overdue, 1);
  assert.equal(dev.idleEmployees, 1); // Анна has 0 working tasks in proj 20 (even though she works in proj 10)
  assert.equal(dev.rows[0].totalOpen, 3);
  assert.equal(dev.rows[0].stats.open, 1);
});

test('groupQueuesByProject handles null meta and empty queues deterministically', () => {
  assert.deepEqual(groupQueuesByProject(null, [], 8), []);

  const emp = makeEmployee({ id: 1, name: 'Анна' });
  const groups = groupQueuesByProject(
    null,
    [
      {
        employee: emp,
        tasks: [
          makeTask({ id: 1, group_id: 42, group_name: null, status: 2 }),
          makeTask({ id: 2, group_id: 0, group_name: null, status: 2 }),
        ],
      },
    ],
    8,
  );
  assert.equal(groups.length, 2);
  assert.equal(groups[0].groupId, 42);
  assert.equal(groups[0].title, 'Группа #42');
  assert.equal(groups[1].groupId, 0);
  assert.equal(groups[1].title, 'Без проекта');
});
