import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b24-taskmgr-t1-'));
const dbPath = path.join(tmpDir, 'test.db');
process.env.DB_PATH = dbPath;
process.env.BITRIX_TASK_WEBHOOK = 'https://bitrix.test/rest/1/test';

const origFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith('https://bitrix.test/')) {
    const method = url.split('/').pop()?.replace(/\.json$/, '') || '';
    let result: unknown = {};
    if (method === 'profile') result = { ID: '1' };
    else if (method === 'tasks.task.list') result = { tasks: [] };
    else if (method === 'sonet_group.get') result = [{ ID: '999', NAME: 'Группа Б24' }];
    else if (method === 'task.stages.get') result = {};
    else if (method === 'batch') result = { result: {}, result_error: {} };
    return new Response(JSON.stringify({ result }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return origFetch(input, init);
}) as typeof fetch;

let dbMod: typeof import('../server/db.ts');
let routesMod: typeof import('../server/routes.ts');
let syncMod: typeof import('../server/sync.ts');
let server: http.Server;
let baseUrl = '';

async function apiReq<T = any>(
  method: string,
  urlPath: string,
  body?: unknown,
  userId = 1,
): Promise<{ status: number; data: T }> {
  const res = await origFetch(`${baseUrl}/api${urlPath}`, {
    method,
    headers: {
      'x-test-user-id': String(userId),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  return { status: res.status, data };
}

before(async () => {
  dbMod = await import('../server/db.ts');
  routesMod = await import('../server/routes.ts');
  syncMod = await import('../server/sync.ts');

  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const uid = Number(req.headers['x-test-user-id'] || 1);
    (req as any).user = { id: uid, role: 'user' };
    next();
  });
  app.use('/api', routesMod.api);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof routesMod.HttpError || err instanceof routesMod.ScopeError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: err?.message || 'Internal error' });
  });

  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;

  // Seed two tenant users for isolation tests
  const { q } = dbMod;
  q.run("INSERT INTO users(id, login, password_hash, role) VALUES(1, 'user1', 'h1', 'admin')");
  q.run("INSERT INTO users(id, login, password_hash, role) VALUES(2, 'user2', 'h2', 'user')");
});

after(async () => {
  if (syncMod?.syncState.running) await syncMod.runSync();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  globalThis.fetch = origFetch;
  if (dbMod?.db) dbMod.db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('schema migration creates departments.lead_id, dayoff_grants, dayoff_workoffs', () => {
  const { db } = dbMod;
  const deptCols = (db.prepare('PRAGMA table_info(departments)').all() as { name: string }[]).map((c) => c.name);
  assert.ok(deptCols.includes('lead_id'), 'departments.lead_id column should exist');

  const tables = (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
  ).map((t) => t.name);
  assert.ok(tables.includes('dayoff_grants'), 'dayoff_grants table should exist');
  assert.ok(tables.includes('dayoff_workoffs'), 'dayoff_workoffs table should exist');

  const grantCols = (db.prepare('PRAGMA table_info(dayoff_grants)').all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(
    ['id', 'user_id', 'employee_id', 'days', 'granted_on', 'comment', 'client_op_id', 'created_at'].every((c) =>
      grantCols.includes(c),
    ),
    true,
    'dayoff_grants should have all expected columns',
  );

  const workoffCols = (db.prepare('PRAGMA table_info(dayoff_workoffs)').all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(
    ['id', 'user_id', 'grant_id', 'days', 'worked_on', 'comment', 'client_op_id', 'created_at'].every((c) =>
      workoffCols.includes(c),
    ),
    true,
    'dayoff_workoffs should have all expected columns',
  );
});

test('assigning department lead enforces 1 lead per project and tenant isolation', async () => {
  const { q } = dbMod;

  // Create employees for user 1 and user 2 via API (tests POST /employees + lead_department_ids later)
  const p1 = await apiReq('POST', '/employees', { id: 101, name: 'Иван Петров', position: 'Разработчик' }, 1);
  assert.equal(p1.status, 200);
  const p2 = await apiReq('POST', '/employees', { id: 102, name: 'Мария Сидорова', position: 'Лид' }, 1);
  assert.equal(p2.status, 200);
  const other = await apiReq('POST', '/employees', { id: 201, name: 'Чужой Сотрудник' }, 2);
  assert.equal(other.status, 200);
  if (syncMod.syncState.running) await syncMod.runSync();

  // Seed departments for user 1 and user 2
  const d1Id = Number(
    q.run('INSERT INTO departments(user_id, group_id, title, color, sort_order) VALUES(1, 501, ?, ?, 1)', 'Проект А', '#2f6fed')
      .lastInsertRowid,
  );
  const d2Id = Number(
    q.run('INSERT INTO departments(user_id, group_id, title, color, sort_order) VALUES(1, 502, ?, ?, 2)', 'Проект Б', '#2e9d4f')
      .lastInsertRowid,
  );
  const dOtherId = Number(
    q.run('INSERT INTO departments(user_id, group_id, title, color, sort_order) VALUES(2, 601, ?, ?, 1)', 'Чужой проект', '#8a5cd6')
      .lastInsertRowid,
  );

  // PUT /departments/:id with valid employee sets lead_id and returns lead_name
  const putValid = await apiReq('PUT', `/departments/${d1Id}`, { title: 'Проект А', lead_id: 101 }, 1);
  assert.equal(putValid.status, 200);
  assert.equal(putValid.data.lead_id, 101);
  assert.equal(putValid.data.lead_name, 'Иван Петров');

  // PUT /departments/:id without lead_id preserves existing lead_id
  const putPreserve = await apiReq('PUT', `/departments/${d1Id}`, { title: 'Проект А переименован' }, 1);
  assert.equal(putPreserve.status, 200);
  assert.equal(putPreserve.data.lead_id, 101);
  assert.equal(putPreserve.data.lead_name, 'Иван Петров');

  // PUT /departments/:id with another user's employee returns 400
  const putCrossTenant = await apiReq('PUT', `/departments/${d1Id}`, { title: 'Проект А', lead_id: 201 }, 1);
  assert.equal(putCrossTenant.status, 400);

  // GET /departments returns lead_id and lead_name
  const depts = await apiReq<any[]>('GET', '/departments', undefined, 1);
  assert.equal(depts.status, 200);
  assert.equal(depts.data.find((d) => d.id === d1Id)?.lead_id, 101);
  assert.equal(depts.data.find((d) => d.id === d1Id)?.lead_name, 'Иван Петров');

  // POST /departments with valid lead_id
  const postDept = await apiReq('POST', '/departments', { group_id: 999, title: 'Новый проект', lead_id: 102 }, 1);
  assert.equal(postDept.status, 200);
  assert.equal(postDept.data.lead_id, 102);
  assert.equal(postDept.data.lead_name, 'Мария Сидорова');
  if (syncMod.syncState.running) await syncMod.runSync();
  const d3Id = postDept.data.id as number;

  // PUT /employees/:id with lead_department_ids rejects foreign department with 400
  const empForeignDept = await apiReq(
    'PUT',
    '/employees/102',
    { name: 'Мария Сидорова', lead_department_ids: [dOtherId] },
    1,
  );
  assert.equal(empForeignDept.status, 400);

  // PUT /employees/102 with lead_department_ids: [d1Id, d2Id] transfers d1 from 101 to 102, assigns d2 to 102, and clears unchecked d3
  const empAssign = await apiReq(
    'PUT',
    '/employees/102',
    { name: 'Мария Сидорова', lead_department_ids: [d1Id, d2Id] },
    1,
  );
  assert.equal(empAssign.status, 200);

  const d1Row = q.get<{ lead_id: number | null }>('SELECT lead_id FROM departments WHERE id = ?', d1Id);
  const d2Row = q.get<{ lead_id: number | null }>('SELECT lead_id FROM departments WHERE id = ?', d2Id);
  const d3Row = q.get<{ lead_id: number | null }>('SELECT lead_id FROM departments WHERE id = ?', d3Id);
  assert.equal(d1Row?.lead_id, 102, 'd1 lead should transfer from 101 to 102');
  assert.equal(d2Row?.lead_id, 102, 'd2 lead should be set to 102');
  assert.equal(d3Row?.lead_id, null, 'unchecked d3 lead should be cleared to NULL');

  // GET /employees attaches lead_departments on each employee
  const empsRes = await apiReq<any[]>('GET', '/employees', undefined, 1);
  assert.equal(empsRes.status, 200);
  const emp101 = empsRes.data.find((e) => e.id === 101);
  const emp102 = empsRes.data.find((e) => e.id === 102);
  assert.deepEqual(emp101.lead_departments, []);
  assert.deepEqual(
    emp102.lead_departments.map((d: any) => d.id),
    [d1Id, d2Id],
  );

  // POST /employees with foreign lead_department_ids returns 400 and rolls back employee creation
  const pFail = await apiReq(
    'POST',
    '/employees',
    { id: 199, name: 'Недолжен Создаться', lead_department_ids: [dOtherId] },
    1,
  );
  assert.equal(pFail.status, 400);
  assert.equal(q.get('SELECT 1 FROM employees WHERE user_id = 1 AND id = 199'), undefined);

  // POST /employees with lead_department_ids assigns lead in transaction
  const p3 = await apiReq(
    'POST',
    '/employees',
    { id: 103, name: 'Алексей Смирнов', lead_department_ids: [d3Id] },
    1,
  );
  assert.equal(p3.status, 200);
  if (syncMod.syncState.running) await syncMod.runSync();
  assert.equal(q.get<{ lead_id: number | null }>('SELECT lead_id FROM departments WHERE id = ?', d3Id)?.lead_id, 103);

  // GET /meta returns userDepartments with lead_id and lead_name
  const metaRes = await apiReq<any>('GET', '/meta', undefined, 1);
  assert.equal(metaRes.status, 200);
  assert.equal(metaRes.data.departments.find((d: any) => d.id === d3Id)?.lead_id, 103);
  assert.equal(metaRes.data.departments.find((d: any) => d.id === d3Id)?.lead_name, 'Алексей Смирнов');

  // PUT /departments/:id with lead_id: null clears lead_id
  const putClear = await apiReq('PUT', `/departments/${d3Id}`, { title: 'Новый проект', lead_id: null }, 1);
  assert.equal(putClear.status, 200);
  assert.equal(putClear.data.lead_id, null);
  assert.equal(putClear.data.lead_name, null);

  // DELETE /employees/:id sets departments.lead_id = NULL, cleans dayoff_grants (and cascades dayoff_workoffs), and is tenant-isolated
  const grantRes = q.run(
    'INSERT INTO dayoff_grants(user_id, employee_id, days, granted_on, comment) VALUES(1, 102, 1.5, ?, ?)',
    '2026-12-10',
    'переработка',
  );
  q.run(
    'INSERT INTO dayoff_workoffs(user_id, grant_id, days, worked_on, comment) VALUES(1, ?, 0.5, ?, ?)',
    Number(grantRes.lastInsertRowid),
    '2026-12-11',
    'отработка',
  );
  const crossDel = await apiReq('DELETE', '/employees/102', undefined, 2);
  assert.equal(crossDel.status, 200);
  assert.ok(q.get('SELECT 1 FROM employees WHERE user_id = 1 AND id = 102'), 'other user cannot delete user 1 employee');
  assert.equal(q.get<{ lead_id: number | null }>('SELECT lead_id FROM departments WHERE id = ?', d1Id)?.lead_id, 102);

  const delRes = await apiReq('DELETE', '/employees/102', undefined, 1);
  assert.equal(delRes.status, 200);
  assert.equal(q.get<{ lead_id: number | null }>('SELECT lead_id FROM departments WHERE id = ?', d1Id)?.lead_id, null);
  assert.equal(q.get<{ lead_id: number | null }>('SELECT lead_id FROM departments WHERE id = ?', d2Id)?.lead_id, null);
  assert.equal(q.get<{ n: number }>('SELECT COUNT(*) AS n FROM dayoff_grants WHERE user_id = 1 AND employee_id = 102')?.n, 0);
  assert.equal(q.get<{ n: number }>('SELECT COUNT(*) AS n FROM dayoff_workoffs WHERE user_id = 1')?.n, 0);
});

test('PUT /employees/:id does not overwrite dayoff_granted', async () => {
  const { q } = dbMod;
  q.run(
    'INSERT INTO employees(user_id, id, name, position, is_buffer, sort_order, dayoff_granted) VALUES(1, 110, ?, ?, 0, 10, 3)',
    'Елена Соколова',
    'Аналитик',
  );

  // Update without dayoff_granted
  const res1 = await apiReq(
    'PUT',
    '/employees/110',
    { name: 'Елена Соколова-Иванова', position: 'Ведущий аналитик', is_buffer: true },
    1,
  );
  assert.equal(res1.status, 200);
  assert.equal(
    q.get<{ dayoff_granted: number }>('SELECT dayoff_granted FROM employees WHERE user_id = 1 AND id = 110')?.dayoff_granted,
    3,
  );

  // Update WITH dayoff_granted: 0 (as legacy form might send) -> must still stay 3
  const res2 = await apiReq(
    'PUT',
    '/employees/110',
    { name: 'Елена Соколова', position: 'Тимлид', is_buffer: false, dayoff_granted: 0 },
    1,
  );
  assert.equal(res2.status, 200);
  assert.equal(res2.data.dayoff_granted, 3);
  assert.equal(
    q.get<{ dayoff_granted: number }>('SELECT dayoff_granted FROM employees WHERE user_id = 1 AND id = 110')?.dayoff_granted,
    3,
  );
});

test('GET /queues supports ?project=<groupId> and ?project=0 (no project)', async () => {
  const { q } = dbMod;
  q.run(
    'INSERT OR IGNORE INTO employees(user_id, id, name, sort_order) VALUES(1, 120, ?, 20)',
    'Очередник',
  );
  q.run('INSERT OR IGNORE INTO departments(user_id, group_id, title, color, sort_order) VALUES(1, 701, ?, ?, 10)', 'Проект 701', '#2f6fed');
  q.run('INSERT OR IGNORE INTO departments(user_id, group_id, title, color, sort_order) VALUES(1, 702, ?, ?, 11)', 'Проект 702', '#2e9d4f');
  q.run('UPDATE departments SET lead_id = 120 WHERE user_id = 1 AND group_id = 701');

  const now = new Date().toISOString();
  const insertTask = (id: number, title: string, groupId: number | null, status = 2) =>
    q.run(
      'INSERT INTO tasks(id, title, status, group_id, responsible_id, synced_at) VALUES(?,?,?,?,?,?)',
      id,
      title,
      status,
      groupId,
      120,
      now,
    );

  insertTask(1001, 'Задача проекта 701', 701, 2);
  insertTask(1002, 'Задача проекта 702', 702, 2);
  insertTask(1003, 'Задача без проекта (0)', 0, 2);
  insertTask(1004, 'Задача без проекта (NULL)', null, 2);
  insertTask(1005, 'Закрытая без проекта', 0, 5);

  // All projects
  const qAll = await apiReq<any[]>('GET', '/queues', undefined, 1);
  assert.equal(qAll.status, 200);
  const entryAll = qAll.data.find((x) => x.employee.id === 120);
  assert.ok(entryAll);
  assert.deepEqual(
    entryAll.employee.lead_departments.map((d: any) => d.group_id),
    [701],
    'GET /queues should attach lead_departments on employee',
  );
  assert.deepEqual(
    entryAll.tasks.map((t: any) => t.id).sort((a: number, b: number) => a - b),
    [1001, 1002, 1003, 1004],
  );

  // Specific project
  const q701 = await apiReq<any[]>('GET', '/queues?project=701', undefined, 1);
  assert.equal(q701.status, 200);
  const entry701 = q701.data.find((x) => x.employee.id === 120);
  assert.ok(entry701);
  assert.deepEqual(
    entry701.tasks.map((t: any) => t.id),
    [1001],
  );
  assert.equal(entry701.employee.open_count, 4, 'GET /queues?project=<groupId> returns total open_count across all projects');

  // No project: ?project=0
  const qZero = await apiReq<any[]>('GET', '/queues?project=0', undefined, 1);
  assert.equal(qZero.status, 200);
  assert.deepEqual(
    qZero.data
      .find((x) => x.employee.id === 120)
      ?.tasks.map((t: any) => t.id)
      .sort((a: number, b: number) => a - b),
    [1003, 1004],
  );

  // No project alias: ?project=none
  const qNone = await apiReq<any[]>('GET', '/queues?project=none', undefined, 1);
  assert.equal(qNone.status, 200);
  assert.deepEqual(
    qNone.data
      .find((x) => x.employee.id === 120)
      ?.tasks.map((t: any) => t.id)
      .sort((a: number, b: number) => a - b),
    [1003, 1004],
  );

  // Invalid ?project returns 400
  const qNeg = await apiReq('GET', '/queues?project=-1', undefined, 1);
  assert.equal(qNeg.status, 400);
  const qBad = await apiReq('GET', '/queues?project=abc', undefined, 1);
  assert.equal(qBad.status, 400);
});

test('PUT /queues/:empId preserves hidden tasks order when reordering filtered project or project=0', async () => {
  const { q } = dbMod;
  q.run('INSERT OR IGNORE INTO employees(user_id, id, name, sort_order) VALUES(1, 130, ?, 30)', 'Тестер Очереди');

  const now = new Date().toISOString();
  const addTask = (id: number, groupId: number | null) =>
    q.run('INSERT INTO tasks(id, title, status, group_id, responsible_id, synced_at) VALUES(?,?,?,?,?,?)', id, `T${id}`, 2, groupId, 130, now);

  addTask(2001, 801);
  addTask(2002, 0);
  addTask(2003, 801);
  addTask(2004, null);
  addTask(2005, 802);
  addTask(2006, 801); // not in queue initially
  addTask(2007, 0);   // not in queue initially

  // Initial queue order: 2001(801), 2002(0), 2003(801), 2004(null), 2005(802)
  [2001, 2002, 2003, 2004, 2005].forEach((tid, pos) => {
    q.run('INSERT INTO queue(user_id, employee_id, task_id, position) VALUES(1, 130, ?, ?)', tid, pos);
  });

  // Reorder project=801: swap 2003 before 2001, append new 2006 (even with duplicate 2006)
  const put801 = await apiReq<any[]>('PUT', '/queues/130?project=801', { taskIds: [2003, 2001, 2006, 2006] }, 1);
  assert.equal(put801.status, 200);
  assert.deepEqual(
    put801.data.map((t) => t.id),
    [2003, 2001, 2006],
  );

  // Full queue should preserve hidden tasks (2002, 2004, 2005) at their original slots
  const fullAfter801 = q
    .all<{ task_id: number }>('SELECT task_id FROM queue WHERE user_id = 1 AND employee_id = 130 ORDER BY position')
    .map((r) => r.task_id);
  assert.deepEqual(fullAfter801, [2003, 2002, 2001, 2004, 2005, 2006]);

  // Reorder project=0: swap 2004 before 2002, append new 2007 (with duplicate 2004)
  const putZero = await apiReq<any[]>('PUT', '/queues/130?project=0', { taskIds: [2004, 2002, 2007, 2004] }, 1);
  assert.equal(putZero.status, 200);
  assert.deepEqual(
    putZero.data.map((t) => t.id),
    [2004, 2002, 2007],
  );

  const fullAfterZero = q
    .all<{ task_id: number }>('SELECT task_id FROM queue WHERE user_id = 1 AND employee_id = 130 ORDER BY position')
    .map((r) => r.task_id);
  assert.deepEqual(fullAfterZero, [2003, 2004, 2001, 2002, 2005, 2006, 2007]);

  // POST /queues/:empId/plan respects ?project=0
  const planZero = await apiReq('POST', '/queues/130/plan?project=0', { startDate: '2026-12-14' }, 1);
  assert.equal(planZero.status, 200);
  assert.deepEqual(
    planZero.data.plan.map((p: any) => p.taskId),
    [2004, 2002, 2007],
  );
});

test('PUT /queues/:empId unfiltered replaces stale rows and places new task at chosen index', async () => {
  const { q } = dbMod;
  q.run('INSERT OR IGNORE INTO employees(user_id, id, name, sort_order) VALUES(1, 131, ?, 31)', 'Тестер Без Фильтра');

  const now = new Date().toISOString();
  const addTask = (id: number, status = 2, responsibleId = 131, groupId: number | null = 810) =>
    q.run('INSERT INTO tasks(id, title, status, group_id, responsible_id, synced_at) VALUES(?,?,?,?,?,?)', id, `U${id}`, status, groupId, responsibleId, now);

  addTask(3001, 5, 131); // stale closed
  addTask(3002, 2, 130); // stale reassigned to another employee
  addTask(3003, 2, 131); // open task A
  addTask(3004, 2, 131); // open task B
  addTask(3005, 2, 131); // brand-new open task C (not in queue yet)

  [3001, 3003, 3002, 3004].forEach((tid, pos) => {
    q.run('INSERT INTO queue(user_id, employee_id, task_id, position) VALUES(1, 131, ?, ?)', tid, pos);
  });

  // Drag brand-new task 3005 to index 0 ahead of [3003, 3004]
  const res = await apiReq<any[]>('PUT', '/queues/131', { taskIds: [3005, 3003, 3004] }, 1);
  assert.equal(res.status, 200);
  assert.deepEqual(
    res.data.map((t) => t.id),
    [3005, 3003, 3004],
  );

  // Stale closed/reassigned rows must be cleaned from queue, and 3005 stays at position 0
  const saved = q
    .all<{ task_id: number }>('SELECT task_id FROM queue WHERE user_id = 1 AND employee_id = 131 ORDER BY position')
    .map((r) => r.task_id);
  assert.deepEqual(saved, [3005, 3003, 3004]);
});

test('PUT /queues/:empId?project=<groupId> places new task at index 0 while preserving hidden tasks', async () => {
  const { q } = dbMod;
  q.run('INSERT OR IGNORE INTO employees(user_id, id, name, sort_order) VALUES(1, 132, ?, 32)', 'Тестер С Фильтром');

  const now = new Date().toISOString();
  const addTask = (id: number, groupId: number | null, status = 2, responsibleId = 132) =>
    q.run('INSERT INTO tasks(id, title, status, group_id, responsible_id, synced_at) VALUES(?,?,?,?,?,?)', id, `F${id}`, status, groupId, responsibleId, now);

  addTask(4001, 820, 2, 132); // hidden project H1
  addTask(4002, 821, 2, 132); // visible project A
  addTask(4003, 820, 2, 132); // hidden project H2
  addTask(4004, 821, 2, 132); // visible project B
  addTask(4005, 821, 5, 132); // stale closed in visible project
  addTask(4006, 821, 2, 130); // stale reassigned
  addTask(4007, 821, 2, 132); // brand-new open task C (not in queue yet)

  [4005, 4001, 4002, 4006, 4003, 4004].forEach((tid, pos) => {
    q.run('INSERT INTO queue(user_id, employee_id, task_id, position) VALUES(1, 132, ?, ?)', tid, pos);
  });

  // Drag brand-new task 4007 to index 0 of project 821
  const res = await apiReq<any[]>('PUT', '/queues/132?project=821', { taskIds: [4007, 4002, 4004] }, 1);
  assert.equal(res.status, 200);
  assert.deepEqual(
    res.data.map((t) => t.id),
    [4007, 4002, 4004],
  );

  // Hidden tasks [4001, 4003] keep their exact order, 4007 stays ahead of [4002, 4004], and stale rows are cleaned
  const saved = q
    .all<{ task_id: number }>('SELECT task_id FROM queue WHERE user_id = 1 AND employee_id = 132 ORDER BY position')
    .map((r) => r.task_id);
  assert.deepEqual(saved, [4001, 4007, 4002, 4003, 4004]);
});

test('GET /queues/projects returns connected departments plus non-connected B24 groups from open tasks scoped to user', async () => {
  const { q } = dbMod;
  // User 2 gets an employee and an external B24 group task that must not leak to User 1
  q.run('INSERT OR IGNORE INTO employees(user_id, id, name, sort_order) VALUES(2, 230, ?, 1)', 'Чужой Сотрудник');
  q.run('INSERT OR IGNORE INTO employees(user_id, id, name, sort_order) VALUES(1, 133, ?, 33)', 'Свой Сотрудник');
  q.run('INSERT OR IGNORE INTO departments(user_id, group_id, title, color, sort_order) VALUES(1, 910, ?, ?, 1)', 'Подключённый Отдел', '#2f6fed');

  const now = new Date().toISOString();
  q.run('INSERT INTO tasks(id, title, status, group_id, group_name, responsible_id, synced_at) VALUES(?,?,?,?,?,?,?)', 5001, 'Dept task', 2, 910, 'Подключённый Отдел', 133, now);
  q.run('INSERT INTO tasks(id, title, status, group_id, group_name, responsible_id, synced_at) VALUES(?,?,?,?,?,?,?)', 5002, 'Ext task 1', 2, 911, 'РММ Отчетность', 133, now);
  q.run('INSERT INTO tasks(id, title, status, group_id, group_name, responsible_id, synced_at) VALUES(?,?,?,?,?,?,?)', 5003, 'Ext task 2', 2, 911, 'РММ Отчетность', 133, now);
  q.run('INSERT INTO tasks(id, title, status, group_id, group_name, responsible_id, synced_at) VALUES(?,?,?,?,?,?,?)', 5004, 'Ext closed', 5, 912, 'Закрытая Группа', 133, now);
  q.run('INSERT INTO tasks(id, title, status, group_id, group_name, responsible_id, synced_at) VALUES(?,?,?,?,?,?,?)', 5005, 'Tenant2 task', 2, 913, 'Чужая Группа', 230, now);

  const res = await apiReq<any[]>('GET', '/queues/projects', undefined, 1);
  assert.equal(res.status, 200);
  const byGroup = new Map(res.data.map((p) => [p.group_id, p]));
  assert.equal(byGroup.get(910)?.connected, true);
  assert.equal(byGroup.get(910)?.title, 'Подключённый Отдел');
  assert.equal(byGroup.get(910)?.open_count, 1);
  assert.equal(byGroup.get(911)?.connected, false);
  assert.equal(byGroup.get(911)?.title, 'РММ Отчетность');
  assert.equal(byGroup.get(911)?.open_count, 2);
  // Closed-only group and other tenant's group must not appear
  assert.equal(byGroup.has(912), false);
  assert.equal(byGroup.has(913), false);
  // Connected departments come before non-connected task groups
  const idxConnected = res.data.findIndex((p) => p.group_id === 910);
  const idxExternal = res.data.findIndex((p) => p.group_id === 911);
  assert.ok(idxConnected >= 0 && idxExternal > idxConnected);
});
