import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b24-taskmgr-dash-'));
const dbPath = path.join(tmpDir, 'test.db');
process.env.DB_PATH = dbPath;
process.env.BITRIX_TASK_WEBHOOK = 'https://bitrix.test/rest/1/test';

const b24Calls: { method: string; params: Record<string, string> }[] = [];
const mockElapsed: any[] = [
  { ID: '1', TASK_ID: '501', USER_ID: '10', SECONDS: '3600', COMMENT_TEXT: 'Сегодня', CREATED_DATE: '2026-12-10T11:30:00+03:00' },
  { ID: '2', TASK_ID: '501', USER_ID: '11', SECONDS: '1800', COMMENT_TEXT: 'Вчера', CREATED_DATE: '2026-12-09T15:00:00+03:00' },
  { ID: '3', TASK_ID: '502', USER_ID: '10', SECONDS: '900', COMMENT_TEXT: 'Понедельник', CREATED_DATE: '2026-12-07T10:00:00+03:00' },
];
const origFetch = globalThis.fetch;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith('https://bitrix.test/rest/1/test/')) {
    const method = url.slice('https://bitrix.test/rest/1/test/'.length).replace(/\.json$/, '');
    const sp = new URLSearchParams(String(init?.body || ''));
    const params: Record<string, string> = {};
    for (const [k, v] of sp.entries()) params[k] = v;
    b24Calls.push({ method, params });

    if (method === 'task.stages.movetask' || method === 'tasks.task.update') {
      return new Response(JSON.stringify({ result: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (method === 'task.elapseditem.getlist') {
      return new Response(JSON.stringify({
        result: mockElapsed,
        total: mockElapsed.length,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (method === 'tasks.task.list') {
      return new Response(JSON.stringify({
        result: {
          tasks: [
            { id: '501', title: 'Задача А', status: '3', groupId: '7', group: { id: '7', name: 'Маркетинг' }, responsibleId: '10' },
            { id: '502', title: 'Задача Б', status: '2', groupId: '9', group: { id: '9', name: 'РММ ЭПД' }, responsibleId: '10' },
          ],
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (method === 'batch') {
      const out: Record<string, any> = {};
      for (const k of sp.keys()) {
        const m = /^cmd\[([^\]]+)\]$/.exec(k);
        if (m) out[m[1]] = { list: [] };
      }
      return new Response(JSON.stringify({ result: { result: out } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ result: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return origFetch(input, init);
}) as typeof fetch;

let dbMod: typeof import('../server/db.ts');
let routesMod: typeof import('../server/routes.ts');
let dashMod: typeof import('../server/dashboard.ts');
let server: http.Server;
let baseUrl = '';

async function apiReq<T = any>(method: string, urlPath: string, body?: unknown, userId = 1): Promise<{ status: number; data: T }> {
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
  dashMod = await import('../server/dashboard.ts');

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
  q.run("INSERT INTO users(id, login, password_hash, role) VALUES(1, 'u1', 'h', 'admin')");
  q.run("INSERT INTO users(id, login, password_hash, role) VALUES(2, 'u2', 'h', 'user')");
  q.run('INSERT INTO employees(user_id, id, name, sort_order) VALUES(1, 10, ?, 1)', 'Иванов Иван');
  q.run('INSERT INTO employees(user_id, id, name, sort_order) VALUES(1, 11, ?, 2)', 'Петрова Анна');
  q.run('INSERT INTO employees(user_id, id, name, sort_order) VALUES(2, 20, ?, 1)', 'Чужой Сотрудник');
  q.run('INSERT INTO departments(user_id, group_id, title, color, sort_order) VALUES(1, 7, ?, ?, 1)', 'Маркетинг', '#2f6fed');
  q.run('INSERT INTO stages(id, entity_id, title, sort, color) VALUES(71, 7, ?, 100, ?)', 'Бэклог', '999999');
  q.run('INSERT INTO stages(id, entity_id, title, sort, color) VALUES(72, 7, ?, 200, ?)', 'В работе', '2f6fed');

  const now = new Date().toISOString();
  q.run('INSERT INTO tasks(id, title, status, stage_id, group_id, group_name, responsible_id, responsible_name, synced_at) VALUES(501, ?, 2, 71, 7, ?, 10, ?, ?)', 'Задача А', 'Маркетинг', 'Иванов Иван', now);
});

after(async () => {
  dashMod?.stopDashboardLoop();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  globalThis.fetch = origFetch;
  if (dbMod?.db) dbMod.db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('POST /employees/:id/kanban-view increments view counter and enforces tenant isolation', async () => {
  const r1 = await apiReq('POST', '/employees/10/kanban-view', {}, 1);
  assert.equal(r1.status, 200);
  assert.equal(r1.data.kanban_views, 1);

  const r2 = await apiReq('POST', '/employees/10/kanban-view', {}, 1);
  assert.equal(r2.status, 200);
  assert.equal(r2.data.kanban_views, 2);

  const emps = await apiReq<any[]>('GET', '/employees', undefined, 1);
  const e10 = emps.data.find((e) => e.id === 10);
  assert.equal(e10.kanban_views, 2);
  assert.ok(e10.kanban_last_viewed_at);

  const cross = await apiReq('POST', '/employees/20/kanban-view', {}, 1);
  assert.equal(cross.status, 404);
});

test('POST /tasks/:id/stage and /responsible update SQLite directly with 1 B24 call (no blocking refreshTask)', async () => {
  b24Calls.length = 0;
  const res = await apiReq('POST', '/tasks/501/stage', { stageId: 72 }, 1);
  assert.equal(res.status, 200);
  assert.equal(res.data.stage_id, 72);

  const row = dbMod.q.get<{ stage_id: number }>('SELECT stage_id FROM tasks WHERE id = 501');
  assert.equal(row?.stage_id, 72);
  assert.deepEqual(b24Calls.map((c) => c.method), ['task.stages.movetask']);

  b24Calls.length = 0;
  const r2 = await apiReq('POST', '/tasks/501/responsible', { responsibleId: 11 }, 1);
  assert.equal(r2.status, 200);
  assert.equal(r2.data.responsible_id, 11);
  assert.equal(r2.data.responsible_name, 'Петрова Анна');
  assert.deepEqual(b24Calls.map((c) => c.method), ['tasks.task.update']);
});

test('dashboardPeriodRange computes today, yesterday, and Monday-start week cleanly', () => {
  // 2026-12-10 is Thursday
  assert.deepEqual(dashMod.dashboardPeriodRange('today', '2026-12-10'), ['2026-12-10', '2026-12-10']);
  assert.deepEqual(dashMod.dashboardPeriodRange('yesterday', '2026-12-10'), ['2026-12-09', '2026-12-09']);
  assert.deepEqual(dashMod.dashboardPeriodRange('week', '2026-12-10'), ['2026-12-07', '2026-12-10']);
  // 2026-12-07 is Monday -> yesterday is Sunday 2026-12-06 (outside current week)
  assert.deepEqual(dashMod.dashboardPeriodRange('week', '2026-12-07'), ['2026-12-07', '2026-12-07']);
  assert.deepEqual(dashMod.dashboardPeriodRange('yesterday', '2026-12-07'), ['2026-12-06', '2026-12-06']);
});

test('refreshDashboardForUser persists today/yesterday/week snapshots and GET /dashboard serves cached snapshots with 0 B24 calls', async () => {
  await dashMod.refreshDashboardForUser(1, '2026-12-10');

  b24Calls.length = 0;
  const todayRes = await apiReq('GET', '/dashboard?period=today&noWarm=1', undefined, 1);
  assert.equal(todayRes.status, 200);
  assert.ok(todayRes.data.report);
  assert.equal(todayRes.data.report.totals[10].seconds, 3600);
  assert.equal(todayRes.data.report.totals[11].seconds, 0);

  const yestRes = await apiReq('GET', '/dashboard?period=yesterday&noWarm=1', undefined, 1);
  assert.equal(yestRes.status, 200);
  assert.equal(yestRes.data.report.totals[11].seconds, 1800);
  assert.equal(yestRes.data.report.totals[10].seconds, 0);

  const weekRes = await apiReq('GET', '/dashboard?period=week&noWarm=1', undefined, 1);
  assert.equal(weekRes.status, 200);
  assert.equal(weekRes.data.report.totals[10].seconds, 4500);
  assert.equal(weekRes.data.report.totals[11].seconds, 1800);

  // Fresh snapshot for current day never triggers background B24 warm either
  await dashMod.refreshDashboardForUser(1);
  b24Calls.length = 0;
  const freshRes = await apiReq('GET', '/dashboard?period=today', undefined, 1);
  assert.equal(freshRes.status, 200);
  assert.equal(freshRes.data.stale, false);
  assert.equal(freshRes.data.refreshing, false);
  assert.equal(b24Calls.length, 0);

  // User 2 does not see User 1's snapshots
  const user2Res = await apiReq('GET', '/dashboard?period=today&noWarm=1', undefined, 2);
  assert.equal(user2Res.status, 200);
  assert.equal(user2Res.data.report, null);
});

test('refreshDueDashboards refreshes yesterday/today/week when yesterday is stale and captures backdated time entries', async () => {
  await dashMod.refreshDashboardForUser(1, '2026-12-10');
  assert.equal(dashMod.areAllPeriodsFresh(1, '2026-12-10'), true);

  // Employee logs backdated time today for yesterday (2026-12-09)
  mockElapsed.push({
    ID: '4',
    TASK_ID: '502',
    USER_ID: '10',
    SECONDS: '2700',
    COMMENT_TEXT: 'Доотметил за вчера',
    CREATED_DATE: '2026-12-09T18:30:00+03:00',
  });

  // Simulate only yesterday snapshot being stale (> 1h old) while today is still fresh
  const twoHoursAgo = new Date(Date.now() - 2 * 3600e3).toISOString();
  dbMod.q.run("UPDATE dashboard_snapshots SET updated_at = ? WHERE user_id = 1 AND period = 'yesterday'", twoHoursAgo);
  assert.equal(dashMod.areAllPeriodsFresh(1, '2026-12-10'), false);

  await dashMod.refreshDueDashboards('2026-12-10');
  assert.equal(dashMod.areAllPeriodsFresh(1, '2026-12-10'), true);

  const yestRes = await apiReq('GET', '/dashboard?period=yesterday&noWarm=1', undefined, 1);
  assert.equal(yestRes.status, 200);
  assert.equal(yestRes.data.report.totals[10].seconds, 2700);
  assert.equal(yestRes.data.report.totals[11].seconds, 1800);

  const weekRes = await apiReq('GET', '/dashboard?period=week&noWarm=1', undefined, 1);
  assert.equal(weekRes.status, 200);
  assert.equal(weekRes.data.report.totals[10].seconds, 4500 + 2700);
});

test('POST /dashboard/refresh enforces cooldown when fresh and starts refresh when stale', async () => {
  await dashMod.refreshDashboardForUser(1);
  const cool = await apiReq('POST', '/dashboard/refresh', {}, 1);
  assert.equal(cool.status, 200);
  assert.equal(cool.data.started, false);
  assert.ok(cool.data.cooldownSec > 0);

  // Mark yesterday stale -> manual refresh starts immediately
  const twoHoursAgo = new Date(Date.now() - 2 * 3600e3).toISOString();
  dbMod.q.run("UPDATE dashboard_snapshots SET updated_at = ? WHERE user_id = 1 AND period = 'yesterday'", twoHoursAgo);
  const started = await apiReq('POST', '/dashboard/refresh', {}, 1);
  assert.equal(started.status, 200);
  assert.equal(started.data.started, true);
  assert.equal(started.data.refreshing, true);
  // Wait for in-flight job to complete before after() closes DB
  await dashMod.refreshDashboardForUser(1);
});
