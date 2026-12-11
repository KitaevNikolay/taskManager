import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import writeExcelFile from 'write-excel-file/node';
import { readSheet } from 'read-excel-file/node';
import { detect, readTable, toRows, type Cell } from '../client/src/absenceImport.ts';
import type { Employee } from '../client/src/api.ts';
import { daysInYear, vacationCompleteness } from '../client/src/pages/absenceSummary.ts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b24-taskmgr-t5-'));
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

test('daysInYear clamps cross-year absences to exact calendar days per year', () => {
  const cross = { date_from: '2026-12-28', date_to: '2027-01-08' };
  assert.equal(daysInYear(cross, 2026), 4);
  assert.equal(daysInYear(cross, 2027), 8);
  assert.equal(daysInYear(cross, 2028), 0);

  const single = { date_from: '2027-07-01', date_to: '2027-07-14' };
  assert.equal(daysInYear(single, 2027), 14);
  assert.equal(daysInYear(single, 2026), 0);

  const multi = { date_from: '2026-12-31', date_to: '2028-01-02' };
  assert.equal(daysInYear(multi, 2026), 1);
  assert.equal(daysInYear(multi, 2027), 365);
  assert.equal(daysInYear(multi, 2028), 2);
});

test('vacationCompleteness includes buffer employees and marks sick/dayoff-only employees as missing', () => {
  const employees = [
    { id: 1, is_buffer: 0 },
    { id: 2, is_buffer: 0 },
    { id: 3, is_buffer: 0 },
    { id: 4, is_buffer: 1 },
  ];
  const absences = [
    // Employee 1: cross-year vacation (8 days in 2027) + summer vacation (14 days in 2027)
    { employee_id: 1, type: 'vacation' as const, date_from: '2026-12-28', date_to: '2027-01-08' },
    { employee_id: 1, type: 'vacation' as const, date_from: '2027-07-01', date_to: '2027-07-14' },
    // Employee 2: only sick and dayoff in 2027, plus a 2026-only vacation
    { employee_id: 2, type: 'vacation' as const, date_from: '2026-08-01', date_to: '2026-08-14' },
    { employee_id: 2, type: 'sick' as const, date_from: '2027-03-03', date_to: '2027-03-05' },
    { employee_id: 2, type: 'dayoff' as const, date_from: '2027-05-12', date_to: '2027-05-12' },
    // Employee 3: no absences at all
    // Employee 4 (buffer): real person — included in vacation completeness
    { employee_id: 4, type: 'vacation' as const, date_from: '2027-09-01', date_to: '2027-09-10' },
  ];

  const c2027 = vacationCompleteness(employees, absences, 2027);
  assert.equal(c2027.year, 2027);
  assert.equal(c2027.totalEligible, 4);
  assert.equal(c2027.filledCount, 2);
  assert.deepEqual(c2027.missingIds, [2, 3]);
  assert.equal(c2027.totalVacationDays, 32);

  assert.deepEqual(c2027.byEmployee[1], {
    vacationDays: 22,
    vacationPeriods: 2,
    sickDays: 0,
    dayoffDays: 0,
    hasVacation: true,
  });
  assert.deepEqual(c2027.byEmployee[2], {
    vacationDays: 0,
    vacationPeriods: 0,
    sickDays: 3,
    dayoffDays: 1,
    hasVacation: false,
  });
  assert.deepEqual(c2027.byEmployee[3], {
    vacationDays: 0,
    vacationPeriods: 0,
    sickDays: 0,
    dayoffDays: 0,
    hasVacation: false,
  });
  assert.equal(c2027.byEmployee[4].vacationDays, 10);
  assert.equal(c2027.byEmployee[4].hasVacation, true);

  const cEmpty = vacationCompleteness([], [], 2027);
  assert.deepEqual(cEmpty, {
    year: 2027,
    totalEligible: 0,
    filledCount: 0,
    missingIds: [],
    totalVacationDays: 0,
    byEmployee: {},
  });
});

test('CSV and XLSX parsing detects 2027 dates and calculates date_to from days', async () => {
  const employees: Employee[] = [
    {
      id: 101,
      name: 'Иванов Иван Иванович',
      department: 'Разработка',
      email: null,
      position: null,
      photo: null,
      sort_order: 1,
      is_buffer: 0,
      dayoff_granted: 0,
    },
    {
      id: 102,
      name: 'Петрова Анна Сергеевна',
      department: 'QA',
      email: null,
      position: null,
      photo: null,
      sort_order: 2,
      is_buffer: 0,
      dayoff_granted: 0,
    },
  ];

  const csv = [
    '\uFEFFСотрудник;ID в Битрикс24;Тип;Начало;Дней;Окончание;Комментарий',
    'Иванов Иван;101;Отпуск;01.07.2027;14;;Летний отпуск 2027',
    'Петрова А.С.;;Больничный;03.03.2027;3;;ОРВИ',
  ].join('\r\n');
  const csvFile = new File([csv], 'vacations-2027.csv', { type: 'text/csv' });
  const csvTable = await readTable(csvFile);
  const csvDetected = detect(csvTable);
  const csvRows = toRows(csvTable, csvDetected.headerIdx, csvDetected.mapping, employees);

  assert.equal(csvRows.length, 2);
  assert.equal(csvRows[0].error, null);
  assert.equal(csvRows[0].employee_id, 101);
  assert.equal(csvRows[0].type, 'vacation');
  assert.equal(csvRows[0].date_from, '2027-07-01');
  assert.equal(csvRows[0].date_to, '2027-07-14');
  assert.equal(csvRows[0].comment, 'Летний отпуск 2027');

  assert.equal(csvRows[1].error, null);
  assert.equal(csvRows[1].employee_id, 102);
  assert.equal(csvRows[1].type, 'sick');
  assert.equal(csvRows[1].date_from, '2027-03-03');
  assert.equal(csvRows[1].date_to, '2027-03-05');

  const xlsxPath = path.join(tmpDir, 'plan-2027.xlsx');
  await writeExcelFile([
    [
      { value: 'Сотрудник', fontWeight: 'bold' as const },
      { value: 'ID в Битрикс24', fontWeight: 'bold' as const },
      { value: 'Тип', fontWeight: 'bold' as const },
      { value: 'Начало', fontWeight: 'bold' as const },
      { value: 'Дней', fontWeight: 'bold' as const },
      { value: 'Комментарий', fontWeight: 'bold' as const },
    ],
    [
      { value: 'Иванов Иван Иванович' },
      { value: 101, type: Number },
      { value: 'Отпуск' },
      { value: '01.07.2027' },
      { value: 14, type: Number },
      { value: 'XLSX 2027 string' },
    ],
    [
      { value: 'Петрова Анна Сергеевна' },
      { value: 102, type: Number },
      { value: 'Отпуск' },
      { value: new Date(Date.UTC(2027, 7, 2)), type: Date, format: 'dd.mm.yyyy' },
      { value: 7, type: Number },
      { value: 'XLSX 2027 Date' },
    ],
  ]).toFile(xlsxPath);
  const xlsxTable = (await readSheet(xlsxPath)) as Cell[][];
  const xlsxDetected = detect(xlsxTable);
  const xlsxRows = toRows(xlsxTable, xlsxDetected.headerIdx, xlsxDetected.mapping, employees);

  assert.equal(xlsxRows.length, 2);
  assert.equal(xlsxRows[0].error, null);
  assert.equal(xlsxRows[0].employee_id, 101);
  assert.equal(xlsxRows[0].type, 'vacation');
  assert.equal(xlsxRows[0].date_from, '2027-07-01');
  assert.equal(xlsxRows[0].date_to, '2027-07-14');
  assert.equal(xlsxRows[0].comment, 'XLSX 2027 string');

  assert.equal(xlsxRows[1].error, null);
  assert.equal(xlsxRows[1].employee_id, 102);
  assert.equal(xlsxRows[1].type, 'vacation');
  assert.equal(xlsxRows[1].date_from, '2027-08-02');
  assert.equal(xlsxRows[1].date_to, '2027-08-08');
  assert.equal(xlsxRows[1].comment, 'XLSX 2027 Date');
});

test('end-to-end 2027 absences creation, XLSX/CSV import, duplicate skip, year query, and completeness', async () => {
  const { q } = dbMod;
  q.run('INSERT INTO employees(user_id, id, name, sort_order, is_buffer) VALUES(1, 701, ?, 1, 0)', 'Сотрудник Первый');
  q.run('INSERT INTO employees(user_id, id, name, sort_order, is_buffer) VALUES(1, 702, ?, 2, 0)', 'Сотрудник Второй');
  q.run('INSERT INTO employees(user_id, id, name, sort_order, is_buffer) VALUES(1, 703, ?, 3, 1)', 'Буферная Очередь');
  q.run('INSERT INTO employees(user_id, id, name, sort_order, is_buffer) VALUES(2, 704, ?, 1, 0)', 'Чужой Сотрудник');

  // 1. Cross-year vacation via POST /absences
  const createdCross = await apiReq('POST', '/absences', {
    employee_id: 701,
    type: 'vacation',
    date_from: '2026-12-28',
    date_to: '2027-01-08',
    comment: 'Новогодний переход',
  });
  assert.equal(createdCross.status, 200);
  assert.equal(createdCross.data.days, 12);

  // 2. Dry run import for 2027 rows
  const importRows = [
    { employee_id: 702, type: 'vacation', date_from: '2027-07-01', date_to: '2027-07-14', comment: 'Отпуск 2027' },
    { employee_id: 701, type: 'sick', date_from: '2027-03-03', date_to: '2027-03-05', comment: 'Больничный 2027' },
  ];
  const dry = await apiReq('POST', '/absences/import', { dryRun: true, conflict: 'skip', rows: importRows });
  assert.equal(dry.status, 200);
  assert.equal(dry.data.created, 0);
  assert.deepEqual(
    dry.data.results.map((r: any) => r.status),
    ['ok', 'ok'],
  );

  // 3. Real import for 2027 rows
  const imp = await apiReq('POST', '/absences/import', { dryRun: false, conflict: 'skip', rows: importRows });
  assert.equal(imp.status, 200);
  assert.equal(imp.data.created, 2);
  assert.deepEqual(
    imp.data.results.map((r: any) => r.status),
    ['ok', 'ok'],
  );

  // 4. Query all overlapping 2027 absences
  const list2027 = await apiReq<any[]>('GET', '/absences?from=2027-01-01&to=2027-12-31');
  assert.equal(list2027.status, 200);
  assert.equal(list2027.data.length, 3);
  assert.deepEqual(
    list2027.data.map((a) => `${a.employee_id}:${a.type}:${a.date_from}..${a.date_to}`),
    [
      '701:vacation:2026-12-28..2027-01-08',
      '701:sick:2027-03-03..2027-03-05',
      '702:vacation:2027-07-01..2027-07-14',
    ],
  );

  // 5. Compute completeness on server rows (buffer employee 703 is included and currently missing vacation)
  const emps = await apiReq<Employee[]>('GET', '/employees');
  assert.equal(emps.status, 200);
  const compBeforeDup = vacationCompleteness(emps.data, list2027.data, 2027);
  assert.equal(compBeforeDup.totalEligible, 3);
  assert.equal(compBeforeDup.filledCount, 2);
  assert.deepEqual(compBeforeDup.missingIds, [703]);
  assert.equal(compBeforeDup.totalVacationDays, 8 + 14);
  assert.equal(compBeforeDup.byEmployee[701].sickDays, 3);

  // 6. Repeat identical import -> duplicate, created: 0, totals unchanged
  const dup = await apiReq('POST', '/absences/import', { dryRun: false, conflict: 'skip', rows: importRows });
  assert.equal(dup.status, 200);
  assert.equal(dup.data.created, 0);
  assert.deepEqual(
    dup.data.results.map((r: any) => r.status),
    ['duplicate', 'duplicate'],
  );

  const listAfterDup = await apiReq<any[]>('GET', '/absences?from=2027-01-01&to=2027-12-31');
  assert.equal(listAfterDup.data.length, 3);
  const compAfterDup = vacationCompleteness(emps.data, listAfterDup.data, 2027);
  assert.equal(compAfterDup.totalVacationDays, compBeforeDup.totalVacationDays);

  // 7. Tenant isolation: user B sees 0 absences and cannot create on user A's employee
  const userBList = await apiReq<any[]>('GET', '/absences?from=2027-01-01&to=2027-12-31', undefined, 2);
  assert.equal(userBList.status, 200);
  assert.equal(userBList.data.length, 0);

  const crossTenantCreate = await apiReq('POST', '/absences', {
    employee_id: 701,
    type: 'vacation',
    date_from: '2027-08-01',
    date_to: '2027-08-10',
  }, 2);
  assert.equal(crossTenantCreate.status, 400);
});
