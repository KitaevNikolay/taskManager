import test from 'node:test';
import assert from 'node:assert/strict';
import type { ActTask, ActivityReport, Department } from '../client/src/api.ts';
import {
  employeeColor,
  filterTasksByProject,
  groupActivityByProject,
  projectKeyOf,
  projectReportView,
  resolveTaskProject,
} from '../client/src/pages/activityProjects.ts';

function makeDept(overrides: Partial<Department> & { id: number; group_id: number; title: string }): Department {
  return {
    color: '#2f6fed',
    sort_order: 1,
    lead_id: null,
    lead_name: null,
    ...overrides,
  };
}

function makeActTask(overrides: Partial<ActTask> & { id: number }): ActTask {
  return {
    title: `Задача #${overrides.id}`,
    status: 'В работе',
    groupId: null,
    group: null,
    url: `https://bitrix.test/task/${overrides.id}`,
    local: true,
    seconds: 0,
    lastAt: '2026-12-01T10:00:00+03:00',
    perEmp: {},
    events: [],
    ...overrides,
  };
}

test('projectKeyOf and resolveTaskProject resolve department, external group, name-only, and Без проекта', () => {
  const departments: Department[] = [
    makeDept({ id: 1, group_id: 10, title: 'Маркетинг', color: '#2f6fed', lead_id: 1, lead_name: 'Иванов И.' }),
  ];

  assert.equal(projectKeyOf({ groupId: 10, group: 'Другое имя' }), 'g:10');
  assert.equal(projectKeyOf({ groupId: 0, group: 'Внешняя' }), 'name:Внешняя');
  assert.equal(projectKeyOf({ groupId: null, group: '  ' }), 'none');
  assert.equal(projectKeyOf({ groupId: null, group: null }), 'none');

  assert.deepEqual(resolveTaskProject({ groupId: 10, group: 'Старое имя в Б24' }, departments), {
    key: 'g:10',
    groupId: 10,
    title: 'Маркетинг',
    color: '#2f6fed',
    leadId: 1,
    leadName: 'Иванов И.',
  });

  assert.deepEqual(resolveTaskProject({ groupId: 99, group: 'Внешняя группа' }, departments), {
    key: 'g:99',
    groupId: 99,
    title: 'Внешняя группа',
    color: null,
    leadId: null,
    leadName: null,
  });

  assert.deepEqual(resolveTaskProject({ groupId: 88, group: null }, departments), {
    key: 'g:88',
    groupId: 88,
    title: 'Группа #88',
    color: null,
    leadId: null,
    leadName: null,
  });

  assert.deepEqual(resolveTaskProject({ groupId: null, group: null }, departments), {
    key: 'none',
    groupId: null,
    title: 'Без проекта',
    color: null,
    leadId: null,
    leadName: null,
  });
});

test('groupActivityByProject rolls up multi-employee task without double-counting and preserves lead metadata', () => {
  const departments: Department[] = [
    makeDept({ id: 1, group_id: 10, title: 'Маркетинг', color: '#2f6fed', lead_id: 1, lead_name: 'Иванов И.' }),
  ];

  const tasks: ActTask[] = [
    makeActTask({
      id: 101,
      groupId: 10,
      group: 'Маркетинг Б24',
      seconds: 10800,
      perEmp: {
        1: { seconds: 3600, entries: 1, status: 1, stage: 0, other: 0 },
        2: { seconds: 7200, entries: 2, status: 0, stage: 1, other: 2 },
      },
      events: [
        { at: '2026-12-01T10:00:00+03:00', emp: 1, kind: 'time', seconds: 3600, text: 'Анализ' },
        { at: '2026-12-01T11:00:00+03:00', emp: 1, kind: 'status', text: 'Статус: Ждёт → В работе' },
        { at: '2026-12-01T12:00:00+03:00', emp: 2, kind: 'time', seconds: 4000, text: 'Дизайн 1' },
        { at: '2026-12-01T14:00:00+03:00', emp: 2, kind: 'time', seconds: 3200, text: 'Дизайн 2' },
        { at: '2026-12-01T15:00:00+03:00', emp: 2, kind: 'stage', text: 'Стадия: А → Б' },
        { at: '2026-12-01T16:00:00+03:00', emp: 2, kind: 'new', text: 'Создал(а) задачу' },
        { at: '2026-12-01T17:00:00+03:00', emp: 2, kind: 'other', text: 'Изменено описание' },
      ],
    }),
  ];

  const groups = groupActivityByProject(tasks, departments);
  assert.equal(groups.length, 1);

  const g = groups[0];
  assert.equal(g.key, 'g:10');
  assert.equal(g.groupId, 10);
  assert.equal(g.title, 'Маркетинг');
  assert.equal(g.color, '#2f6fed');
  assert.equal(g.leadId, 1);
  assert.equal(g.leadName, 'Иванов И.');
  assert.equal(g.tasks.length, 1);
  assert.equal(g.seconds, 10800);
  assert.equal(g.entries, 3);
  assert.equal(g.status, 1);
  assert.equal(g.stage, 1);
  assert.equal(g.other, 2);
  assert.equal(Object.keys(g.perEmp).length, 2);
  assert.deepEqual(g.perEmp[1], { seconds: 3600, entries: 1, status: 1, stage: 0, other: 0 });
  assert.deepEqual(g.perEmp[2], { seconds: 7200, entries: 2, status: 0, stage: 1, other: 2 });
});

test('groupActivityByProject sorts named projects by seconds DESC, tasks DESC, title ASC, keeps Без проекта last, and sums equal total', () => {
  const departments: Department[] = [
    makeDept({ id: 1, group_id: 10, title: 'Бета', color: '#2f6fed', lead_id: 1, lead_name: 'Иванов И.' }),
    makeDept({ id: 2, group_id: 20, title: 'Альфа', color: '#2e9d4f', lead_id: null, lead_name: null }),
  ];

  const tasks: ActTask[] = [
    // Без проекта has the most seconds (18000), must still sort LAST
    makeActTask({
      id: 1,
      groupId: null,
      group: null,
      seconds: 18000,
      perEmp: { 1: { seconds: 18000, entries: 1, status: 0, stage: 0, other: 0 } },
    }),
    // External group 99: 3600s, 1 task
    makeActTask({
      id: 2,
      groupId: 99,
      group: 'Внешняя группа',
      seconds: 3600,
      perEmp: { 2: { seconds: 3600, entries: 1, status: 0, stage: 0, other: 0 } },
    }),
    // Department 10 ('Бета'): 3600s, 2 tasks -> beats external 99 by tasks.length DESC
    makeActTask({
      id: 3,
      groupId: 10,
      group: 'Бета',
      seconds: 3600,
      perEmp: { 1: { seconds: 3600, entries: 1, status: 0, stage: 0, other: 0 } },
    }),
    makeActTask({
      id: 4,
      groupId: 10,
      group: 'Бета',
      seconds: 0,
      perEmp: { 2: { seconds: 0, entries: 0, status: 1, stage: 0, other: 0 } },
    }),
    // Department 20 ('Альфа'): 3600s, 2 tasks -> ties on seconds and tasks.length with 'Бета', beats by title ASC
    makeActTask({
      id: 5,
      groupId: 20,
      group: 'Альфа',
      seconds: 1800,
      perEmp: { 1: { seconds: 1800, entries: 1, status: 0, stage: 0, other: 0 } },
    }),
    makeActTask({
      id: 6,
      groupId: 20,
      group: 'Альфа',
      seconds: 1800,
      perEmp: { 2: { seconds: 1800, entries: 1, status: 0, stage: 0, other: 0 } },
    }),
    // Highest named project: external 77 with 7200s (first task lacks name, second has name)
    makeActTask({
      id: 7,
      groupId: 77,
      group: null,
      seconds: 3600,
      perEmp: { 1: { seconds: 3600, entries: 1, status: 0, stage: 0, other: 0 } },
    }),
    makeActTask({
      id: 8,
      groupId: 77,
      group: 'Гамма',
      seconds: 3600,
      perEmp: { 1: { seconds: 3600, entries: 1, status: 0, stage: 0, other: 0 } },
    }),
  ];

  const groups = groupActivityByProject(tasks, departments);
  assert.deepEqual(
    groups.map((g) => ({ key: g.key, title: g.title, seconds: g.seconds, tasks: g.tasks.length })),
    [
      { key: 'g:77', title: 'Гамма', seconds: 7200, tasks: 2 },
      { key: 'g:20', title: 'Альфа', seconds: 3600, tasks: 2 },
      { key: 'g:10', title: 'Бета', seconds: 3600, tasks: 2 },
      { key: 'g:99', title: 'Внешняя группа', seconds: 3600, tasks: 1 },
      { key: 'none', title: 'Без проекта', seconds: 18000, tasks: 1 },
    ],
  );

  const ext = groups.find((g) => g.key === 'g:99')!;
  assert.equal(ext.leadId, null);
  assert.equal(ext.leadName, null);
  assert.equal(ext.color, null);

  const groupSum = groups.reduce((s, g) => s + g.seconds, 0);
  const inputSum = tasks.reduce((s, t) => s + t.seconds, 0);
  assert.equal(groupSum, inputSum);
  assert.equal(groupSum, 36000);
});

test('filterTasksByProject and projectReportView filter tasks and recompute totals and Moscow daily buckets', () => {
  const task10a = makeActTask({
    id: 1,
    groupId: 10,
    group: 'Маркетинг',
    seconds: 5400,
    perEmp: {
      1: { seconds: 3600, entries: 1, status: 1, stage: 0, other: 0 },
      2: { seconds: 1800, entries: 1, status: 0, stage: 1, other: 1 },
    },
    events: [
      // 2026-12-01T22:30:00Z = 2026-12-02 01:30 Europe/Moscow!
      { at: '2026-12-01T22:30:00Z', emp: 1, kind: 'time', seconds: 3600, text: 'Ночная работа' },
      { at: '2026-12-02T09:00:00+03:00', emp: 1, kind: 'status', text: 'Статус: Новая → В работе' },
      { at: '2026-12-02T12:00:00+03:00', emp: 2, kind: 'time', seconds: 1800, text: 'Правки' },
      { at: '2026-12-02T13:00:00+03:00', emp: 2, kind: 'stage', text: 'Стадия: План → Работа' },
      { at: '2026-12-02T14:00:00+03:00', emp: 2, kind: 'new', text: 'Создал(а) задачу' },
    ],
  });

  const task10b = makeActTask({
    id: 2,
    groupId: 10,
    group: 'Маркетинг',
    seconds: 1800,
    perEmp: {
      1: { seconds: 1800, entries: 1, status: 0, stage: 0, other: 1 },
    },
    events: [
      { at: '2026-12-01T14:00:00+03:00', emp: 1, kind: 'time', seconds: 1800, text: 'Созвон' },
      { at: '2026-12-01T15:00:00+03:00', emp: 1, kind: 'other', text: 'Изменено описание' },
    ],
  });

  const taskNone = makeActTask({
    id: 3,
    groupId: null,
    group: null,
    seconds: 7200,
    perEmp: {
      3: { seconds: 7200, entries: 1, status: 0, stage: 0, other: 0 },
    },
    events: [
      { at: '2026-12-01T10:00:00+03:00', emp: 3, kind: 'time', seconds: 7200, text: 'Внутреннее' },
    ],
  });

  const report: ActivityReport = {
    from: '2026-12-01',
    to: '2026-12-02',
    generatedAt: '2026-12-02T15:00:00Z',
    employees: [1, 2, 3],
    days: ['2026-12-01', '2026-12-02'],
    daily: {
      1: { '2026-12-01': 1800, '2026-12-02': 3600 },
      2: { '2026-12-02': 1800 },
      3: { '2026-12-01': 7200 },
    },
    totals: {
      1: { seconds: 5400, entries: 2, status: 1, stage: 0, other: 1, tasks: 2 },
      2: { seconds: 1800, entries: 1, status: 0, stage: 1, other: 1, tasks: 1 },
      3: { seconds: 7200, entries: 1, status: 0, stage: 0, other: 0, tasks: 1 },
    },
    tasks: [taskNone, task10a, task10b],
  };

  assert.equal(filterTasksByProject(report.tasks, 'all').length, 3);
  assert.deepEqual(filterTasksByProject(report.tasks, 'g:10').map((t) => t.id), [1, 2]);
  assert.deepEqual(filterTasksByProject(report.tasks, 'none').map((t) => t.id), [3]);

  assert.equal(projectReportView(report, 'all'), report);

  const view10 = projectReportView(report, 'g:10');
  assert.deepEqual(view10.tasks.map((t) => t.id), [1, 2]);
  assert.deepEqual(view10.totals, {
    1: { seconds: 5400, entries: 2, status: 1, stage: 0, other: 1, tasks: 2 },
    2: { seconds: 1800, entries: 1, status: 0, stage: 1, other: 1, tasks: 1 },
    3: { seconds: 0, entries: 0, status: 0, stage: 0, other: 0, tasks: 0 },
  });
  assert.deepEqual(view10.daily, {
    1: { '2026-12-01': 1800, '2026-12-02': 3600 },
    2: { '2026-12-02': 1800 },
  });

  const viewNone = projectReportView(report, 'none');
  assert.deepEqual(viewNone.tasks.map((t) => t.id), [3]);
  assert.deepEqual(viewNone.totals[3], { seconds: 7200, entries: 1, status: 0, stage: 0, other: 0, tasks: 1 });
  assert.deepEqual(viewNone.totals[1], { seconds: 0, entries: 0, status: 0, stage: 0, other: 0, tasks: 0 });
  assert.deepEqual(viewNone.daily, { 3: { '2026-12-01': 7200 } });
});

test('employeeColor returns unique distinct colors for 32+ employees without falling back to grey', () => {
  const colors = Array.from({ length: 32 }, (_, i) => employeeColor(i));
  assert.equal(new Set(colors).size, 32);
  for (const c of colors) {
    assert.ok(!c.includes('s-other'), `unexpected grey fallback: ${c}`);
    assert.match(c, /^(#[0-9a-f]{6}|hsl\(\d+,\s*\d+%,\s*\d+%\))$/i);
  }
});

test('filterTasksByProject and projectReportView support array of multiple project keys', () => {
  const t1 = makeActTask({
    id: 1,
    groupId: 10,
    group: 'Маркетинг',
    seconds: 3600,
    perEmp: { 1: { seconds: 3600, entries: 1, status: 0, stage: 0, other: 0 } },
    events: [{ at: '2026-12-02T10:00:00+03:00', emp: 1, kind: 'time', seconds: 3600, text: '' }],
  });
  const t2 = makeActTask({
    id: 2,
    groupId: 20,
    group: 'Дизайн',
    seconds: 1800,
    perEmp: { 2: { seconds: 1800, entries: 1, status: 0, stage: 0, other: 0 } },
    events: [{ at: '2026-12-02T11:00:00+03:00', emp: 2, kind: 'time', seconds: 1800, text: '' }],
  });
  const t3 = makeActTask({
    id: 3,
    groupId: null,
    group: null,
    seconds: 900,
    perEmp: { 1: { seconds: 900, entries: 1, status: 0, stage: 0, other: 0 } },
    events: [{ at: '2026-12-02T12:00:00+03:00', emp: 1, kind: 'time', seconds: 900, text: '' }],
  });
  const report: ActivityReport = {
    from: '2026-12-01',
    to: '2026-12-03',
    generatedAt: '2026-12-03T12:00:00Z',
    employees: [1, 2],
    days: ['2026-12-01', '2026-12-02', '2026-12-03'],
    daily: { 1: { '2026-12-02': 4500 }, 2: { '2026-12-02': 1800 } },
    totals: {
      1: { seconds: 4500, entries: 2, status: 0, stage: 0, other: 0, tasks: 2 },
      2: { seconds: 1800, entries: 1, status: 0, stage: 0, other: 0, tasks: 1 },
    },
    tasks: [t1, t2, t3],
  };

  assert.equal(projectReportView(report, []), report);
  const multi = projectReportView(report, ['g:10', 'none']);
  assert.deepEqual(multi.tasks.map((t) => t.id), [1, 3]);
  assert.equal(multi.totals[1].seconds, 4500);
  assert.equal(multi.totals[2].seconds, 0);
});
