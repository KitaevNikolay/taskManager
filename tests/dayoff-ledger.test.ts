import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b24-taskmgr-t2-'));
const dbPath = path.join(tmpDir, 'test.db');
process.env.DB_PATH = dbPath;
process.env.BITRIX_TASK_WEBHOOK = 'https://bitrix.test/rest/1/test';

const origFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith('https://bitrix.test/')) {
    return new Response(JSON.stringify({ result: {} }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return origFetch(input, init);
}) as typeof fetch;

let dbMod: typeof import('../server/db.ts');
let routesMod: typeof import('../server/routes.ts');
let absencesMod: typeof import('../server/absences.ts');
let calendarMod: typeof import('../server/calendar.ts');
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
  absencesMod = await import('../server/absences.ts');
  calendarMod = await import('../server/calendar.ts');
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

  const { q } = dbMod;
  q.run("INSERT INTO users(id, login, password_hash, role) VALUES(1, 'userA', 'h1', 'admin')");
  q.run("INSERT INTO users(id, login, password_hash, role) VALUES(2, 'userB', 'h2', 'user')");
});

after(async () => {
  if (syncMod?.syncState.running) await syncMod.runSync();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  globalThis.fetch = origFetch;
  if (dbMod?.db) dbMod.db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('preserves legacy employees.dayoff_granted in granted/left without creating synthetic debt', async () => {
  const { q } = dbMod;
  q.run(
    'INSERT INTO employees(user_id, id, name, sort_order, dayoff_granted) VALUES(1, 501, ?, 1, 2)',
    'Легаси Сотрудник',
  );

  const stats = absencesMod.dayoffStats(1, 501);
  assert.deepEqual(stats, {
    granted: 2,
    used: 0,
    left: 2,
    to_work: 0,
    open_grants: 0,
    legacy_granted: 2,
  });

  const emps = await apiReq<any[]>('GET', '/employees', undefined, 1);
  assert.equal(emps.status, 200);
  const emp = emps.data.find((e) => e.id === 501);
  assert.deepEqual(emp.dayoff, stats);

  const grants = await apiReq<any[]>('GET', '/dayoff-grants?employee_id=501', undefined, 1);
  assert.equal(grants.status, 200);
  assert.deepEqual(grants.data, []);
});

test('full lifecycle: grant 1 day, take calendar dayoff, work off 0.5 + 0.5, verify metrics and history', async () => {
  const { q } = dbMod;
  q.run(
    'INSERT INTO employees(user_id, id, name, sort_order, dayoff_granted) VALUES(1, 502, ?, 2, 0)',
    'Жизненный Цикл',
  );

  // Grant 1 day
  const gRes = await apiReq<any>(
    'POST',
    '/employees/502/dayoff-grants',
    { days: 1, granted_on: '2027-02-01', comment: 'Переработка в выходной' },
    1,
  );
  assert.equal(gRes.status, 200);
  assert.deepEqual(gRes.data.stats, {
    granted: 1,
    used: 0,
    left: 1,
    to_work: 1,
    open_grants: 1,
    legacy_granted: 0,
  });
  assert.equal(gRes.data.grant.employee_id, 502);
  assert.equal(gRes.data.grant.days, 1);
  assert.equal(gRes.data.grant.granted_on, '2027-02-01');
  assert.equal(gRes.data.grant.comment, 'Переработка в выходной');
  assert.equal(gRes.data.grant.worked, 0);
  assert.equal(gRes.data.grant.remaining, 1);
  assert.equal(gRes.data.grant.status, 'open');
  assert.deepEqual(gRes.data.grant.workoffs, []);

  const grantId = gRes.data.grant.id;

  // Take calendar dayoff on 2027-02-10
  const absRes = await apiReq<any>(
    'POST',
    '/absences',
    { employee_id: 502, type: 'dayoff', date_from: '2027-02-10', date_to: '2027-02-10', comment: 'Отгул' },
    1,
  );
  assert.equal(absRes.status, 200);
  assert.deepEqual(absencesMod.dayoffStats(1, 502), {
    granted: 1,
    used: 1,
    left: 0,
    to_work: 1,
    open_grants: 1,
    legacy_granted: 0,
  });

  // Work off 0.5 on 2027-02-15
  const w1Res = await apiReq<any>(
    'POST',
    `/dayoff-grants/${grantId}/workoffs`,
    { days: 0.5, worked_on: '2027-02-15', comment: 'Первые 4 часа' },
    1,
  );
  assert.equal(w1Res.status, 200);
  assert.equal(w1Res.data.workoff.grant_id, grantId);
  assert.equal(w1Res.data.workoff.days, 0.5);
  assert.equal(w1Res.data.workoff.worked_on, '2027-02-15');
  assert.equal(w1Res.data.workoff.comment, 'Первые 4 часа');
  assert.equal(w1Res.data.grant.worked, 0.5);
  assert.equal(w1Res.data.grant.remaining, 0.5);
  assert.equal(w1Res.data.grant.status, 'open');
  assert.deepEqual(w1Res.data.stats, {
    granted: 1,
    used: 1,
    left: 0,
    to_work: 0.5,
    open_grants: 1,
    legacy_granted: 0,
  });

  // Work off remaining 0.5 on 2027-02-16
  const w2Res = await apiReq<any>(
    'POST',
    `/dayoff-grants/${grantId}/workoffs`,
    { days: 0.5, worked_on: '2027-02-16', comment: 'Вторые 4 часа' },
    1,
  );
  assert.equal(w2Res.status, 200);
  assert.equal(w2Res.data.grant.worked, 1);
  assert.equal(w2Res.data.grant.remaining, 0);
  assert.equal(w2Res.data.grant.status, 'closed');
  assert.deepEqual(
    w2Res.data.grant.workoffs.map((w: any) => w.worked_on),
    ['2027-02-15', '2027-02-16'],
  );
  assert.deepEqual(w2Res.data.stats, {
    granted: 1,
    used: 1,
    left: 0,
    to_work: 0,
    open_grants: 0,
    legacy_granted: 0,
  });

  // Verify status filtering on GET /dayoff-grants
  const openList = await apiReq<any[]>('GET', '/dayoff-grants?employee_id=502&status=open', undefined, 1);
  assert.equal(openList.status, 200);
  assert.equal(openList.data.length, 0);

  const closedList = await apiReq<any[]>('GET', '/dayoff-grants?employee_id=502&status=closed', undefined, 1);
  assert.equal(closedList.status, 200);
  assert.equal(closedList.data.length, 1);
  assert.deepEqual(
    closedList.data[0].workoffs.map((w: any) => w.worked_on),
    ['2027-02-15', '2027-02-16'],
  );
});

test('rejects invalid step (e.g. 0.3, 0, -1, NaN) and over-workoff exceeding remaining balance', async () => {
  const { q } = dbMod;
  q.run(
    'INSERT INTO employees(user_id, id, name, sort_order, dayoff_granted) VALUES(1, 503, ?, 3, 0)',
    'Валидация Шага',
  );

  for (const badDays of [0.3, 0, -1, Number.NaN, 'abc', true, false, null, 366]) {
    const r = await apiReq('POST', '/employees/503/dayoff-grants', { days: badDays, granted_on: '2027-02-01' }, 1);
    assert.equal(r.status, 400, `grant days=${String(badDays)} should return 400`);
  }
  const badDateGrant = await apiReq(
    'POST',
    '/employees/503/dayoff-grants',
    { days: 1, granted_on: 'not-a-date' },
    1,
  );
  assert.equal(badDateGrant.status, 400);
  assert.equal(q.get<{ n: number }>('SELECT COUNT(*) AS n FROM dayoff_grants WHERE user_id = 1 AND employee_id = 503')?.n, 0);

  // Create valid 1-day grant, work off 0.5
  const validGrant = await apiReq<any>(
    'POST',
    '/employees/503/dayoff-grants',
    { days: 1, granted_on: '2027-02-01' },
    1,
  );
  assert.equal(validGrant.status, 200);
  const grantId = validGrant.data.grant.id;

  const okWorkoff = await apiReq(
    'POST',
    `/dayoff-grants/${grantId}/workoffs`,
    { days: 0.5, worked_on: '2027-02-05' },
    1,
  );
  assert.equal(okWorkoff.status, 200);

  // Invalid steps & missing/bad date on workoffs
  for (const badDays of [0.3, 0, -0.5, Number.NaN, true, null]) {
    const r = await apiReq(
      'POST',
      `/dayoff-grants/${grantId}/workoffs`,
      { days: badDays, worked_on: '2027-02-06' },
      1,
    );
    assert.equal(r.status, 400, `workoff days=${String(badDays)} should return 400`);
  }
  const badWorkDate = await apiReq(
    'POST',
    `/dayoff-grants/${grantId}/workoffs`,
    { days: 0.5, worked_on: '2027-99' },
    1,
  );
  assert.equal(badWorkDate.status, 400);
  const missingWorkDate = await apiReq('POST', `/dayoff-grants/${grantId}/workoffs`, { days: 0.5 }, 1);
  assert.equal(missingWorkDate.status, 400);

  // Over-workoff exceeding remaining 0.5
  const over = await apiReq(
    'POST',
    `/dayoff-grants/${grantId}/workoffs`,
    { days: 1, worked_on: '2027-02-06' },
    1,
  );
  assert.equal(over.status, 400);

  assert.equal(q.get<{ n: number }>('SELECT COUNT(*) AS n FROM dayoff_workoffs WHERE grant_id = ?', grantId)?.n, 1);
  assert.equal(absencesMod.dayoffStats(1, 503).to_work, 0.5);
});

test('idempotent grant and workoff via client_op_id', async () => {
  const { q } = dbMod;
  q.run(
    'INSERT INTO employees(user_id, id, name, sort_order, dayoff_granted) VALUES(1, 504, ?, 4, 0)',
    'Идемпотентность',
  );

  const gBody = { days: 1, granted_on: '2027-03-01', comment: 'Разовая выдача', client_op_id: 'op-grant-504' };
  const g1 = await apiReq<any>('POST', '/employees/504/dayoff-grants', gBody, 1);
  const g2 = await apiReq<any>('POST', '/employees/504/dayoff-grants', gBody, 1);
  assert.equal(g1.status, 200);
  assert.equal(g2.status, 200);
  assert.equal(g2.data.grant.id, g1.data.grant.id);
  assert.equal(q.get<{ n: number }>('SELECT COUNT(*) AS n FROM dayoff_grants WHERE user_id = 1 AND employee_id = 504')?.n, 1);
  assert.equal(g2.data.stats.granted, 1);

  const grantId = g1.data.grant.id;
  const wBody = { days: 1, worked_on: '2027-03-04', comment: 'Отработал полностью', client_op_id: 'op-work-504' };
  const w1 = await apiReq<any>('POST', `/dayoff-grants/${grantId}/workoffs`, wBody, 1);
  assert.equal(w1.status, 200);
  assert.equal(w1.data.grant.status, 'closed');
  assert.equal(w1.data.grant.remaining, 0);

  // Repeat identical workoff AFTER grant is already closed -> must still return 200 with existing record
  const w2 = await apiReq<any>('POST', `/dayoff-grants/${grantId}/workoffs`, wBody, 1);
  assert.equal(w2.status, 200);
  assert.equal(w2.data.workoff.id, w1.data.workoff.id);
  assert.equal(w2.data.grant.status, 'closed');
  assert.equal(w2.data.grant.worked, 1);
  assert.equal(w2.data.stats.to_work, 0);
  assert.equal(q.get<{ n: number }>('SELECT COUNT(*) AS n FROM dayoff_workoffs WHERE grant_id = ?', grantId)?.n, 1);
});

test('deleting a workoff reopens closed grant and restores remaining; deleting grant cascades workoffs and updates stats', async () => {
  const { q } = dbMod;
  q.run(
    'INSERT INTO employees(user_id, id, name, sort_order, dayoff_granted) VALUES(1, 505, ?, 5, 0)',
    'Удаление и Откат',
  );

  const g = await apiReq<any>('POST', '/employees/505/dayoff-grants', { days: 1.5, granted_on: '2027-04-01' }, 1);
  assert.equal(g.status, 200);
  const grantId = g.data.grant.id;

  const w1 = await apiReq<any>('POST', `/dayoff-grants/${grantId}/workoffs`, { days: 0.5, worked_on: '2027-04-02' }, 1);
  const w2 = await apiReq<any>('POST', `/dayoff-grants/${grantId}/workoffs`, { days: 1, worked_on: '2027-04-03' }, 1);
  assert.equal(w1.status, 200);
  assert.equal(w2.status, 200);
  assert.equal(w2.data.grant.status, 'closed');
  assert.equal(w2.data.stats.to_work, 0);
  assert.equal(w2.data.stats.open_grants, 0);

  // Delete second workoff -> reopens grant with remaining = 1
  const delW = await apiReq<any>('DELETE', `/dayoff-workoffs/${w2.data.workoff.id}`, undefined, 1);
  assert.equal(delW.status, 200);
  assert.equal(delW.data.ok, true);
  assert.equal(delW.data.grant.status, 'open');
  assert.equal(delW.data.grant.worked, 0.5);
  assert.equal(delW.data.grant.remaining, 1);
  assert.equal(delW.data.grant.workoffs.length, 1);
  assert.equal(delW.data.stats.to_work, 1);
  assert.equal(delW.data.stats.open_grants, 1);

  // Delete grant -> cascades remaining workoff and updates stats
  const delG = await apiReq<any>('DELETE', `/dayoff-grants/${grantId}`, undefined, 1);
  assert.equal(delG.status, 200);
  assert.equal(delG.data.ok, true);
  assert.deepEqual(delG.data.stats, {
    granted: 0,
    used: 0,
    left: 0,
    to_work: 0,
    open_grants: 0,
    legacy_granted: 0,
  });
  assert.equal(q.get<{ n: number }>('SELECT COUNT(*) AS n FROM dayoff_grants WHERE id = ?', grantId)?.n, 0);
  assert.equal(q.get<{ n: number }>('SELECT COUNT(*) AS n FROM dayoff_workoffs WHERE grant_id = ?', grantId)?.n, 0);
});

test("tenant isolation: user B cannot read, grant, workoff, or delete user A's grants or workoffs", async () => {
  const { q } = dbMod;
  q.run('INSERT INTO employees(user_id, id, name, sort_order, dayoff_granted) VALUES(1, 506, ?, 6, 0)', 'Сотрудник А');
  q.run('INSERT INTO employees(user_id, id, name, sort_order, dayoff_granted) VALUES(2, 507, ?, 1, 0)', 'Сотрудник Б');

  const gA = await apiReq<any>(
    'POST',
    '/employees/506/dayoff-grants',
    { days: 2, granted_on: '2027-05-01', client_op_id: 'shared-op-name' },
    1,
  );
  assert.equal(gA.status, 200);
  const grantAId = gA.data.grant.id;

  const wA = await apiReq<any>(
    'POST',
    `/dayoff-grants/${grantAId}/workoffs`,
    { days: 0.5, worked_on: '2027-05-02' },
    1,
  );
  assert.equal(wA.status, 200);
  const workoffAId = wA.data.workoff.id;

  // User B cannot see user A's grants
  const bReadAll = await apiReq<any[]>('GET', '/dayoff-grants', undefined, 2);
  assert.equal(bReadAll.status, 200);
  assert.equal(bReadAll.data.some((g) => g.id === grantAId), false);
  const bReadEmpA = await apiReq<any[]>('GET', '/dayoff-grants?employee_id=506', undefined, 2);
  assert.equal(bReadEmpA.status, 200);
  assert.deepEqual(bReadEmpA.data, []);

  // User B cannot grant on user A's employee
  const bGrant = await apiReq('POST', '/employees/506/dayoff-grants', { days: 1, granted_on: '2027-05-03' }, 2);
  assert.ok([400, 404].includes(bGrant.status));

  // User B cannot workoff on user A's grant
  const bWorkoff = await apiReq('POST', `/dayoff-grants/${grantAId}/workoffs`, { days: 0.5, worked_on: '2027-05-03' }, 2);
  assert.ok([400, 404].includes(bWorkoff.status));

  // User B cannot delete user A's workoff or grant
  const bDelW = await apiReq('DELETE', `/dayoff-workoffs/${workoffAId}`, undefined, 2);
  assert.ok([400, 404].includes(bDelW.status));
  const bDelG = await apiReq('DELETE', `/dayoff-grants/${grantAId}`, undefined, 2);
  assert.ok([400, 404].includes(bDelG.status));

  // User B can use same client_op_id on their own employee without collision
  const gB = await apiReq<any>(
    'POST',
    '/employees/507/dayoff-grants',
    { days: 1, granted_on: '2027-05-01', client_op_id: 'shared-op-name' },
    2,
  );
  assert.equal(gB.status, 200);
  assert.notEqual(gB.data.grant.id, grantAId);

  // User A's rows remain unchanged
  assert.deepEqual(absencesMod.dayoffStats(1, 506), {
    granted: 2,
    used: 0,
    left: 2,
    to_work: 1.5,
    open_grants: 1,
    legacy_granted: 0,
  });
});

test('POST /employees/:id/dayoffs with positive delta creates a grant; negative delta adjusts legacy_granted', async () => {
  const { q } = dbMod;
  q.run(
    'INSERT INTO employees(user_id, id, name, sort_order, dayoff_granted) VALUES(1, 508, ?, 7, 2)',
    'Совместимость Delta',
  );

  const pos1 = await apiReq<any>('POST', '/employees/508/dayoffs', { delta: 1 }, 1);
  assert.equal(pos1.status, 200);
  assert.deepEqual(pos1.data, {
    granted: 3,
    used: 0,
    left: 3,
    to_work: 1,
    open_grants: 1,
    legacy_granted: 2,
  });

  const grants = q.all<any>('SELECT * FROM dayoff_grants WHERE user_id = 1 AND employee_id = 508');
  assert.equal(grants.length, 1);
  assert.equal(grants[0].days, 1);
  assert.equal(grants[0].granted_on, calendarMod.todayYmd());

  const posHalf = await apiReq<any>('POST', '/employees/508/dayoffs', { delta: 0.5 }, 1);
  assert.equal(posHalf.status, 200);
  assert.deepEqual(posHalf.data, {
    granted: 3.5,
    used: 0,
    left: 3.5,
    to_work: 1.5,
    open_grants: 2,
    legacy_granted: 2,
  });

  const badPos = await apiReq('POST', '/employees/508/dayoffs', { delta: 0.3 }, 1);
  assert.equal(badPos.status, 400);

  const negHalf = await apiReq<any>('POST', '/employees/508/dayoffs', { delta: -0.5 }, 1);
  assert.equal(negHalf.status, 200);
  assert.deepEqual(negHalf.data, {
    granted: 3,
    used: 0,
    left: 3,
    to_work: 1.5,
    open_grants: 2,
    legacy_granted: 1.5,
  });
});

test('GET /dayoff-grants orders newest first, defaults granted_on to today, and calendar import does not create grants or workoffs', async () => {
  const { q } = dbMod;
  q.run(
    'INSERT INTO employees(user_id, id, name, sort_order, dayoff_granted) VALUES(1, 509, ?, 8, 1)',
    'Сортировка и Импорт',
  );

  const gOld = await apiReq<any>('POST', '/employees/509/dayoff-grants', { days: 0.5, granted_on: '2027-01-10' }, 1);
  const gSame1 = await apiReq<any>('POST', '/employees/509/dayoff-grants', { days: 1, granted_on: '2027-06-01' }, 1);
  const gSame2 = await apiReq<any>('POST', '/employees/509/dayoff-grants', { days: 1.5, granted_on: '2027-06-01' }, 1);
  const gDefault = await apiReq<any>('POST', '/employees/509/dayoff-grants', { days: 0.5 }, 1);
  assert.equal(gOld.status, 200);
  assert.equal(gSame1.status, 200);
  assert.equal(gSame2.status, 200);
  assert.equal(gDefault.status, 200);
  assert.equal(gDefault.data.grant.granted_on, calendarMod.todayYmd());

  const list = await apiReq<any[]>('GET', '/dayoff-grants?employee_id=509', undefined, 1);
  assert.equal(list.status, 200);
  assert.equal(list.data.length, 4);
  const idx = (id: number) => list.data.findIndex((g) => g.id === id);
  assert.ok(idx(gSame2.data.grant.id) < idx(gSame1.data.grant.id), 'same granted_on orders higher id first');
  assert.ok(idx(gSame1.data.grant.id) < idx(gOld.data.grant.id), 'newer granted_on orders before older');

  const badStatus = await apiReq('GET', '/dayoff-grants?status=bogus', undefined, 1);
  assert.equal(badStatus.status, 400);

  // Import calendar dayoff absence -> increases used, reduces left, creates 0 grants/workoffs
  const beforeGrants = q.get<{ n: number }>('SELECT COUNT(*) AS n FROM dayoff_grants WHERE user_id = 1 AND employee_id = 509')!.n;
  const beforeWorkoffs = q.get<{ n: number }>('SELECT COUNT(*) AS n FROM dayoff_workoffs WHERE user_id = 1')!.n;
  const imp = await apiReq<any>(
    'POST',
    '/absences/import',
    {
      rows: [{ employee_id: 509, type: 'dayoff', date_from: '2027-07-01', date_to: '2027-07-02', comment: 'импорт' }],
    },
    1,
  );
  assert.equal(imp.status, 200);
  assert.equal(imp.data.created, 1);
  assert.equal(q.get<{ n: number }>('SELECT COUNT(*) AS n FROM dayoff_grants WHERE user_id = 1 AND employee_id = 509')!.n, beforeGrants);
  assert.equal(q.get<{ n: number }>('SELECT COUNT(*) AS n FROM dayoff_workoffs WHERE user_id = 1')!.n, beforeWorkoffs);
  assert.deepEqual(absencesMod.dayoffStats(1, 509), {
    granted: 4.5,
    used: 2,
    left: 2.5,
    to_work: 3.5,
    open_grants: 4,
    legacy_granted: 1,
  });
});
