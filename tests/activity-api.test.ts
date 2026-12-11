import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b24-taskmgr-act-'));
const dbPath = path.join(tmpDir, 'test.db');
process.env.DB_PATH = dbPath;
process.env.BITRIX_TASK_WEBHOOK = 'https://bitrix.test/rest/1/test';

const b24Calls: { method: string; body: any }[] = [];
const origFetch = globalThis.fetch;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith('https://bitrix.test/rest/1/test/')) {
    const method = url.slice('https://bitrix.test/rest/1/test/'.length).replace(/\.json$/, '');
    const params = new URLSearchParams(String(init?.body || ''));
    const body: Record<string, string> = {};
    for (const [k, v] of params.entries()) body[k] = v;
    b24Calls.push({ method, body });

    if (method === 'task.elapseditem.getlist') {
      return new Response(JSON.stringify({
        result: [
          { ID: '1', TASK_ID: '101', USER_ID: '10', SECONDS: '3600', COMMENT_TEXT: 'Маркетинг работа', CREATED_DATE: '2026-12-02T10:00:00+03:00' },
          { ID: '2', TASK_ID: '102', USER_ID: '11', SECONDS: '1800', COMMENT_TEXT: 'ЭПД работа', CREATED_DATE: '2026-12-02T11:00:00+03:00' },
          { ID: '3', TASK_ID: '103', USER_ID: '10', SECONDS: '900', COMMENT_TEXT: 'Без группы', CREATED_DATE: '2026-12-02T12:00:00+03:00' },
        ],
        total: 3,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (method === 'tasks.task.list') {
      const allTasks = [
        { id: '101', title: 'Задача Маркетинг', status: '3', groupId: '7', group: { id: '7', name: 'Маркетинг' }, responsibleId: '10' },
        { id: '102', title: 'Задача ЭПД', status: '2', groupId: '9', group: { id: '9', name: 'РММ ЭПД' }, responsibleId: '11' },
        { id: '103', title: 'Задача без группы', status: '2', groupId: '0', group: [], responsibleId: '10' },
      ];
      let tasks = allTasks;
      const gFilter = params.get('filter[GROUP_ID]');
      if (gFilter !== null) tasks = tasks.filter((t) => Number(t.groupId) === Number(gFilter));
      const mFilter = params.get('filter[MEMBER]');
      if (mFilter !== null) tasks = tasks.filter((t) => Number(t.responsibleId) === Number(mFilter));
      const idValues: number[] = [];
      for (const [k, v] of params.entries()) {
        if (k.startsWith('filter[ID][')) idValues.push(Number(v));
      }
      if (idValues.length) tasks = tasks.filter((t) => idValues.includes(Number(t.id)));
      return new Response(JSON.stringify({ result: { tasks } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (method === 'batch') {
      const out: Record<string, any> = {};
      for (const k of params.keys()) {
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
let server: http.Server;
let baseUrl = '';

async function apiReq<T = any>(method: string, urlPath: string, userId = 1): Promise<{ status: number; data: T }> {
  const res = await origFetch(`${baseUrl}/api${urlPath}`, {
    method,
    headers: { 'x-test-user-id': String(userId) },
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  return { status: res.status, data };
}

before(async () => {
  dbMod = await import('../server/db.ts');
  routesMod = await import('../server/routes.ts');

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
  q.run('INSERT INTO employees(user_id, id, name, sort_order) VALUES(1, 12, ?, 3)', 'Сидоров Олег');
  q.run('INSERT INTO employees(user_id, id, name, sort_order) VALUES(2, 20, ?, 1)', 'Чужой Сотрудник');

  q.run('INSERT INTO departments(user_id, group_id, title, color, sort_order, lead_id) VALUES(1, 7, ?, ?, 1, 12)', 'Маркетинг', '#2f6fed');

  const now = new Date().toISOString();
  q.run('INSERT INTO tasks(id, title, status, group_id, group_name, responsible_id, synced_at) VALUES(101, ?, 3, 7, ?, 10, ?)', 'Задача Маркетинг', 'Маркетинг', now);
  q.run('INSERT INTO tasks(id, title, status, group_id, group_name, responsible_id, synced_at) VALUES(102, ?, 2, 9, ?, 11, ?)', 'Задача ЭПД', 'РММ ЭПД', now);
  q.run('INSERT INTO tasks(id, title, status, group_id, group_name, responsible_id, synced_at) VALUES(103, ?, 2, 0, NULL, 10, ?)', 'Без группы', now);
  q.run('INSERT INTO tasks(id, title, status, group_id, group_name, responsible_id, synced_at) VALUES(201, ?, 2, 99, ?, 20, ?)', 'Чужая задача', 'Чужой проект', now);
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  globalThis.fetch = origFetch;
  if (dbMod?.db) dbMod.db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('GET /activity/projects returns connected departments, external groups, no-project and employee_ids scoped to user', async () => {
  const res = await apiReq<any[]>('GET', '/activity/projects', 1);
  assert.equal(res.status, 200);
  const byKey = new Map(res.data.map((p) => [p.key, p]));

  // Connected department includes task responsible (10) AND its project lead (12)
  assert.equal(byKey.get('g:7')?.connected, true);
  assert.equal(byKey.get('g:7')?.title, 'Маркетинг');
  assert.equal(byKey.get('g:7')?.lead_id, 12);
  assert.deepEqual(byKey.get('g:7')?.employee_ids.sort((a: number, b: number) => a - b), [10, 12]);

  // External group 9 includes employee 11
  assert.equal(byKey.get('g:9')?.connected, false);
  assert.equal(byKey.get('g:9')?.title, 'РММ ЭПД');
  assert.deepEqual(byKey.get('g:9')?.employee_ids, [11]);

  // No-project bucket includes employee 10
  assert.equal(byKey.get('none')?.group_id, 0);
  assert.deepEqual(byKey.get('none')?.employee_ids, [10]);

  // Tenant 2 project must not leak
  assert.equal(byKey.has('g:99'), false);
});

test('GET /activity?project=<groupId> filters tasks and avoids per-employee full scan in B24', async () => {
  b24Calls.length = 0;
  const res = await apiReq<any>('GET', '/activity?from=2026-12-01&to=2026-12-06&project=7', 1);
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.tasks.map((t: any) => t.id), [101]);
  assert.equal(res.data.totals[10].seconds, 3600);
  assert.equal(res.data.totals[11].seconds, 0);

  // Verify single GROUP_ID query was used instead of 3 separate MEMBER queries
  const memberListCalls = b24Calls.filter((c) => c.method === 'tasks.task.list' && c.body['filter[MEMBER]'] !== undefined);
  const groupListCalls = b24Calls.filter((c) => c.method === 'tasks.task.list' && Number(c.body['filter[GROUP_ID]']) === 7);
  assert.equal(memberListCalls.length, 0);
  assert.equal(groupListCalls.length, 1);
});

test('GET /activity?project=0 returns only tasks without a Bitrix24 group', async () => {
  const res = await apiReq<any>('GET', '/activity?from=2026-12-01&to=2026-12-06&project=0', 1);
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.tasks.map((t: any) => t.id), [103]);
  assert.equal(res.data.totals[10].seconds, 900);
});

test('GET /activity supports multi-select ?projects=7,9 and ?employees=10,11', async () => {
  b24Calls.length = 0;
  const res = await apiReq<any>('GET', '/activity?from=2026-12-01&to=2026-12-06&projects=7,9&employees=10,11', 1);
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.employees.sort((a: number, b: number) => a - b), [10, 11]);
  assert.deepEqual(res.data.tasks.map((t: any) => t.id).sort((a: number, b: number) => a - b), [101, 102]);
  assert.equal(res.data.totals[10].seconds, 3600);
  assert.equal(res.data.totals[11].seconds, 1800);
  // Tenant isolation on multi-employee param: employee 20 belongs to user 2 -> 404
  const bad = await apiReq<any>('GET', '/activity?from=2026-12-01&to=2026-12-06&employees=10,20', 1);
  assert.equal(bad.status, 404);
});
