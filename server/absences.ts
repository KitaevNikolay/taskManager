import { Router } from 'express';
import { q } from './db.ts';
import { callResult } from './bitrix.ts';
import { refreshTask } from './sync.ts';
import { runRulesFor } from './alerts.ts';
import { emit } from './bus.ts';
import { ScopeError } from './scope.ts';
import {
  ABSENCE_NAMES, absencesOf, absentDays, addDays, daysIn, isYmd, mskIso, mskParts, nextWorkday, todayYmd, type Absence,
} from './calendar.ts';

export const absencesApi = Router();

class BadRequest extends ScopeError {
  constructor(message: string) {
    super(400, message);
  }
}

const TYPES = Object.keys(ABSENCE_NAMES);
const uid = (req: any) => req.user.id as number;

export interface DayoffStats {
  granted: number;
  used: number;
  left: number;
  to_work: number;
  open_grants: number;
  legacy_granted: number;
}

export interface DayoffWorkoff {
  id: number;
  grant_id: number;
  days: number;
  worked_on: string;
  comment: string | null;
  created_at: string;
}

export interface DayoffGrant {
  id: number;
  employee_id: number;
  days: number;
  granted_on: string;
  comment: string | null;
  created_at: string;
  worked: number;
  remaining: number;
  status: 'open' | 'closed';
  workoffs: DayoffWorkoff[];
}

interface GrantRow {
  id: number;
  user_id: number;
  employee_id: number;
  days: number;
  granted_on: string;
  comment: string | null;
  client_op_id: string | null;
  created_at: string;
}

interface WorkoffRow {
  id: number;
  user_id: number;
  grant_id: number;
  days: number;
  worked_on: string;
  comment: string | null;
  client_op_id: string | null;
  created_at: string;
}

export const roundHalf = (n: number) => Math.round(n * 2) / 2 || 0;

export function parseHalfDays(raw: unknown): number {
  if (
    raw === null
    || raw === undefined
    || typeof raw === 'boolean'
    || typeof raw === 'object'
    || (typeof raw === 'string' && !raw.trim())
  ) {
    throw new BadRequest('Укажите количество дней (шаг 0.5)');
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 365 || Math.abs(n * 2 - Math.round(n * 2)) >= 1e-9) {
    throw new BadRequest('Количество дней должно быть от 0.5 до 365 с шагом 0.5');
  }
  return roundHalf(n);
}

const normalizeOpId = (raw: unknown): string | null =>
  typeof raw === 'string' ? raw.trim().slice(0, 128) || null : null;

const cleanComment = (raw: unknown): string | null => String(raw || '').trim().slice(0, 500) || null;

function parseId(raw: unknown, label = 'записи'): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new BadRequest(`Некорректный ID ${label}`);
  return n;
}

/** Отгулы: выдано / использовано (календарные дни отгулов, границы включены) / доступно / к отработке */
export function dayoffStats(userId: number, empId: number): DayoffStats {
  const legacy_granted = q.get<{ g: number }>('SELECT dayoff_granted AS g FROM employees WHERE user_id = ? AND id = ?', userId, empId)?.g ?? 0;
  const grantRows = q.all<{ days: number; worked: number }>(
    `SELECT g.days, COALESCE(SUM(w.days), 0) AS worked
     FROM dayoff_grants g
     LEFT JOIN dayoff_workoffs w ON w.grant_id = g.id AND w.user_id = g.user_id
     WHERE g.user_id = ? AND g.employee_id = ?
     GROUP BY g.id`,
    userId,
    empId,
  );
  let journalGranted = 0;
  let to_work = 0;
  let open_grants = 0;
  for (const g of grantRows) {
    journalGranted += g.days;
    const remaining = roundHalf(Math.max(0, g.days - roundHalf(g.worked)));
    to_work = roundHalf(to_work + remaining);
    if (remaining > 0) open_grants++;
  }
  const granted = roundHalf(legacy_granted + journalGranted);
  const used = q
    .all<Absence>("SELECT * FROM absences WHERE user_id = ? AND employee_id = ? AND type = 'dayoff'", userId, empId)
    .reduce((n, a) => n + daysIn(a.date_from, a.date_to).length, 0);
  return {
    granted,
    used,
    left: roundHalf(granted - used),
    to_work,
    open_grants,
    legacy_granted,
  };
}

const toWorkoff = (w: WorkoffRow): DayoffWorkoff => ({
  id: w.id,
  grant_id: w.grant_id,
  days: w.days,
  worked_on: w.worked_on,
  comment: w.comment,
  created_at: w.created_at,
});

function buildGrant(g: GrantRow, workoffs: DayoffWorkoff[]): DayoffGrant {
  const worked = roundHalf(workoffs.reduce((sum, w) => sum + w.days, 0));
  const remaining = roundHalf(Math.max(0, g.days - worked));
  return {
    id: g.id,
    employee_id: g.employee_id,
    days: g.days,
    granted_on: g.granted_on,
    comment: g.comment,
    created_at: g.created_at,
    worked,
    remaining,
    status: remaining === 0 ? 'closed' : 'open',
    workoffs,
  };
}

function hydrateGrant(userId: number, grantRow: GrantRow): DayoffGrant {
  const workoffs = q
    .all<WorkoffRow>(
      'SELECT * FROM dayoff_workoffs WHERE user_id = ? AND grant_id = ? ORDER BY worked_on ASC, id ASC',
      userId,
      grantRow.id,
    )
    .map(toWorkoff);
  return buildGrant(grantRow, workoffs);
}

function hydrateGrants(userId: number, grantRows: GrantRow[]): DayoffGrant[] {
  if (!grantRows.length) return [];
  const ids = grantRows.map((g) => g.id);
  const ph = ids.map(() => '?').join(',');
  const workoffs = q.all<WorkoffRow>(
    `SELECT * FROM dayoff_workoffs WHERE user_id = ? AND grant_id IN (${ph}) ORDER BY worked_on ASC, id ASC`,
    userId,
    ...ids,
  );
  const byGrant = new Map<number, DayoffWorkoff[]>();
  for (const w of workoffs) {
    const list = byGrant.get(w.grant_id) ?? [];
    list.push(toWorkoff(w));
    byGrant.set(w.grant_id, list);
  }
  return grantRows.map((g) => buildGrant(g, byGrant.get(g.id) ?? []));
}

/** Выдать отгул сотруднику и вернуть созданную (или идемпотентную) запись + обновлённую статистику */
export function createDayoffGrant(
  userId: number,
  empId: number,
  input: { days?: unknown; granted_on?: unknown; comment?: unknown; client_op_id?: unknown } = {},
): { grant: DayoffGrant; stats: DayoffStats } {
  const res = q.tx(() => {
    if (!q.get('SELECT id FROM employees WHERE user_id = ? AND id = ?', userId, empId)) {
      throw new BadRequest('Сотрудник не найден');
    }
    const days = parseHalfDays(input.days);
    const rawDate = input.granted_on;
    const grantedOn = rawDate === undefined || rawDate === null || rawDate === '' ? todayYmd() : rawDate;
    if (!isYmd(grantedOn)) throw new BadRequest('Укажите корректную дату выдачи');
    const comment = cleanComment(input.comment);
    const opId = normalizeOpId(input.client_op_id);

    if (opId) {
      const existing = q.get<GrantRow>(
        'SELECT * FROM dayoff_grants WHERE user_id = ? AND client_op_id = ?',
        userId,
        opId,
      );
      if (existing) {
        if (existing.employee_id !== empId) {
          throw new BadRequest('Операция с таким ключом уже выполнена для другого сотрудника');
        }
        return {
          created: false,
          grant: hydrateGrant(userId, existing),
          stats: dayoffStats(userId, empId),
        };
      }
    }

    const r = q.run(
      'INSERT INTO dayoff_grants(user_id, employee_id, days, granted_on, comment, client_op_id) VALUES(?,?,?,?,?,?)',
      userId,
      empId,
      days,
      grantedOn,
      comment,
      opId,
    );
    const row = q.get<GrantRow>('SELECT * FROM dayoff_grants WHERE id = ?', Number(r.lastInsertRowid))!;
    return {
      created: true,
      grant: hydrateGrant(userId, row),
      stats: dayoffStats(userId, empId),
    };
  });
  if (res.created) emit({ type: 'tasks', ids: [] });
  return { grant: res.grant, stats: res.stats };
}

/** Текущее и ближайшее (в пределах 30 дней) отсутствие сотрудника */
export function absenceInfo(userId: number, empId: number) {
  const today = todayYmd();
  const now = q.get<Absence>('SELECT * FROM absences WHERE user_id = ? AND employee_id = ? AND date_from <= ? AND date_to >= ? ORDER BY date_from LIMIT 1', userId, empId, today, today) || null;
  const horizon = new Date(Date.now() + 30 * 86400e3).toISOString().slice(0, 10);
  const next = now ? null : q.get<Absence>('SELECT * FROM absences WHERE user_id = ? AND employee_id = ? AND date_from > ? AND date_from <= ? ORDER BY date_from LIMIT 1', userId, empId, today, horizon) || null;
  return { absence_now: now, absence_next: next };
}

function validateBasic(userId: number, b: any): Omit<Absence, 'id'> {
  const employee_id = Number(b.employee_id);
  if (!q.get('SELECT id FROM employees WHERE user_id = ? AND id = ?', userId, employee_id)) throw new BadRequest('Сотрудник не найден');
  if (!TYPES.includes(b.type)) throw new BadRequest('Неизвестный тип отсутствия');
  if (!isYmd(b.date_from) || !isYmd(b.date_to)) throw new BadRequest('Укажите даты начала и окончания');
  if (b.date_to < b.date_from) throw new BadRequest('Дата окончания раньше даты начала');
  return { user_id: userId, employee_id, type: b.type, date_from: b.date_from, date_to: b.date_to, comment: String(b.comment || '').trim().slice(0, 500) || null };
}

function validate(userId: number, b: any, id?: number): Omit<Absence, 'id'> {
  const base = validateBasic(userId, b);
  const employee_id = base.employee_id;
  const clash = q.get<Absence>(
    'SELECT * FROM absences WHERE user_id = ? AND employee_id = ? AND id != ? AND date_from <= ? AND date_to >= ?',
    userId, employee_id, id ?? 0, b.date_to, b.date_from,
  );
  if (clash) {
    throw new BadRequest(`Пересекается с другим отсутствием: ${ABSENCE_NAMES[clash.type]} ${clash.date_from} — ${clash.date_to}`);
  }
  return base;
}

/** Удалить отсутствие вместе со следами (сдвиги сроков в Б24 при этом не откатываются) */
function removeAbsence(userId: number, id: number) {
  q.run('DELETE FROM absences WHERE id = ? AND user_id = ?', id, userId);
  q.run('DELETE FROM absence_shifts WHERE absence_id = ?', id);
  q.run("DELETE FROM alerts WHERE user_id = ? AND type = 'absence' AND dedupe_key LIKE ?", userId, `%:${id}`);
}

const withMeta = (a: Absence) => ({
  ...a,
  days: daysIn(a.date_from, a.date_to).length,
  shifted: q.get<{ n: number }>('SELECT COUNT(*) AS n FROM absence_shifts WHERE absence_id = ?', a.id)!.n,
});

function ownAbsence(userId: number, id: number) {
  const a = q.get<Absence>('SELECT * FROM absences WHERE id = ? AND user_id = ?', id, userId);
  if (!a) throw new BadRequest('Отсутствие не найдено');
  return a;
}

absencesApi.get('/absences', (req, res) => {
  const from = isYmd(req.query.from) ? req.query.from : '0000-01-01';
  const to = isYmd(req.query.to) ? req.query.to : '9999-12-31';
  const rows = q.all<Absence>(
    `SELECT a.* FROM absences a JOIN employees e ON e.id = a.employee_id AND e.user_id = a.user_id
     WHERE a.user_id = ? AND a.date_to >= ? AND a.date_from <= ? ORDER BY a.date_from`, uid(req), from, to,
  );
  res.json(rows.map(withMeta));
});

absencesApi.post('/absences', (req, res) => {
  const a = validate(uid(req), req.body || {});
  const r = q.run('INSERT INTO absences(user_id, employee_id, type, date_from, date_to, comment) VALUES(?,?,?,?,?,?)', a.user_id, a.employee_id, a.type, a.date_from, a.date_to, a.comment);
  runRulesFor(uid(req));
  emit({ type: 'tasks', ids: [] });
  res.json(withMeta(q.get<Absence>('SELECT * FROM absences WHERE id = ?', Number(r.lastInsertRowid))!));
});

absencesApi.put('/absences/:id', (req, res) => {
  const id = ownAbsence(uid(req), Number(req.params.id)).id;
  const a = validate(uid(req), req.body || {}, id);
  q.run('UPDATE absences SET employee_id=?, type=?, date_from=?, date_to=?, comment=? WHERE id=?', a.employee_id, a.type, a.date_from, a.date_to, a.comment, id);
  runRulesFor(uid(req));
  emit({ type: 'tasks', ids: [] });
  res.json(withMeta(q.get<Absence>('SELECT * FROM absences WHERE id = ?', id)!));
});

absencesApi.delete('/absences/:id', (req, res) => {
  const id = ownAbsence(uid(req), Number(req.params.id)).id;
  removeAbsence(uid(req), id);
  emit({ type: 'tasks', ids: [] });
  res.json({ ok: true });
});

const FIELDS = [
  { key: 'deadline', b24: 'DEADLINE', label: 'Крайний срок' },
  { key: 'start_date_plan', b24: 'START_DATE_PLAN', label: 'План. начало' },
  { key: 'end_date_plan', b24: 'END_DATE_PLAN', label: 'План. окончание' },
] as const;

/**
 * Влияние отсутствия на сроки. Для каждой даты задачи: k = календарные дни отсутствия от сегодня (или начала отсутствия)
 * до этой даты включительно; новая дата = дата + k дней, а если она выпала на выходной или другое отсутствие —
 * ближайший следующий рабочий день.
 * Просроченные даты и даты до начала отсутствия не трогаем.
 */
function impact(abs: Absence) {
  const today = todayYmd();
  const days = daysIn(abs.date_from > today ? abs.date_from : today, abs.date_to);
  const skip = absentDays(abs.user_id, abs.employee_id, absencesOf(abs.user_id, abs.employee_id));
  const tasks = q.all<any>(
    `SELECT * FROM tasks WHERE responsible_id = ? AND status NOT IN (5,7)
       AND (deadline IS NOT NULL OR end_date_plan IS NOT NULL OR start_date_plan IS NOT NULL) ORDER BY deadline`,
    abs.employee_id,
  );
  const applied = new Map(q.all<{ task_id: number; changes: string; applied_at: string }>('SELECT * FROM absence_shifts WHERE absence_id = ?', abs.id).map((r) => [r.task_id, r]));

  const out = [];
  for (const t of tasks) {
    const changes: Record<string, { label: string; from: string; to: string }> = {};
    for (const f of FIELDS) {
      const v = t[f.key] as string | null;
      if (!v) continue;
      const { ymd, time } = mskParts(v);
      if (ymd < today) continue;
      const k = days.filter((d) => d <= ymd).length;
      if (!k) continue;
      changes[f.key] = { label: f.label, from: v, to: mskIso(nextWorkday(addDays(ymd, k), skip), time) };
    }
    const done = applied.get(t.id);
    if (!Object.keys(changes).length && !done) continue;
    out.push({
      taskId: t.id, title: t.title, stage_id: t.stage_id, status: t.status,
      changes: done ? JSON.parse(done.changes) : changes, applied: !!done, appliedAt: done?.applied_at ?? null,
    });
  }
  return out;
}

absencesApi.get('/absences/:id/impact', (req, res) => {
  const abs = ownAbsence(uid(req), Number(req.params.id));
  res.json({ absence: withMeta(abs), tasks: impact(abs) });
});

/** Записать сдвинутые сроки в Б24 для выбранных задач */
absencesApi.post('/absences/:id/apply', async (req, res) => {
  const abs = ownAbsence(uid(req), Number(req.params.id));
  const ids = new Set<number>((req.body?.taskIds || []).map(Number));
  const errors: string[] = [];
  let ok = 0;
  for (const item of impact(abs)) {
    if (!ids.has(item.taskId) || item.applied) continue;
    const fields: Record<string, string> = {};
    for (const f of FIELDS) if (item.changes[f.key]) fields[f.b24] = item.changes[f.key].to;
    // Б24 стирает вторую плановую дату, если прислать одну — дополняем пару текущим значением
    const t = q.get<any>('SELECT start_date_plan, end_date_plan FROM tasks WHERE id = ?', item.taskId);
    if (fields.START_DATE_PLAN && !fields.END_DATE_PLAN && t?.end_date_plan) fields.END_DATE_PLAN = t.end_date_plan;
    if (fields.END_DATE_PLAN && !fields.START_DATE_PLAN && t?.start_date_plan) fields.START_DATE_PLAN = t.start_date_plan;
    try {
      await callResult('tasks.task.update', { taskId: item.taskId, fields });
      q.run('INSERT OR REPLACE INTO absence_shifts(absence_id, task_id, changes, applied_at) VALUES(?,?,?,?)', abs.id, item.taskId, JSON.stringify(item.changes), new Date().toISOString());
      await refreshTask(item.taskId).catch(() => null);
      ok++;
    } catch (e: any) {
      errors.push(`#${item.taskId}: ${e.message}`);
    }
  }
  runRulesFor(uid(req));
  res.json({ ok, errors });
});

// ---------- Импорт из файла ----------
// Файл разбирается в браузере; сюда приходят строки с уже найденным сотрудником.
// dryRun — только проверка (для предпросмотра). conflict: skip — пересекающиеся строки пропускаются,
// replace — пересекающиеся отсутствия сотрудника удаляются и заменяются строкой из файла.
type ImportStatus = 'ok' | 'replace' | 'duplicate' | 'conflict' | 'error';

absencesApi.post('/absences/import', (req, res) => {
  const u = uid(req);
  const rows: any[] = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 2000) : [];
  const mode = req.body?.conflict === 'replace' ? 'replace' : 'skip';
  const dry = !!req.body?.dryRun;
  const fmt = (a: { type: string; date_from: string; date_to: string }) => `${ABSENCE_NAMES[a.type]} ${a.date_from.split('-').reverse().join('.')}–${a.date_to.split('-').reverse().join('.')}`;

  const results: { index: number; status: ImportStatus; reason?: string; replaces?: number[]; absence_id?: number; impact?: number }[] = [];
  const accepted: (Omit<Absence, 'id'> & { index: number; replaces: number[] })[] = [];

  rows.forEach((r, index) => {
    let a: Omit<Absence, 'id'>;
    try {
      a = validateBasic(u, r);
    } catch (e: any) {
      return results.push({ index, status: 'error', reason: e.message });
    }
    const inFile = accepted.find((x) => x.employee_id === a.employee_id && x.date_from <= a.date_to && x.date_to >= a.date_from);
    if (inFile) return results.push({ index, status: 'error', reason: `Пересекается со строкой ${inFile.index + 1} файла` });
    const existing = q.all<Absence>(
      'SELECT * FROM absences WHERE user_id = ? AND employee_id = ? AND date_from <= ? AND date_to >= ?',
      u, a.employee_id, a.date_to, a.date_from,
    );
    if (existing.some((x) => x.type === a.type && x.date_from === a.date_from && x.date_to === a.date_to)) {
      return results.push({ index, status: 'duplicate' });
    }
    if (existing.length && mode === 'skip') {
      return results.push({ index, status: 'conflict', reason: `Пересекается: ${existing.map(fmt).join(', ')}` });
    }
    const replaces = existing.map((x) => x.id);
    accepted.push({ ...a, index, replaces });
    results.push({ index, status: replaces.length ? 'replace' : 'ok', reason: replaces.length ? `Заменит: ${existing.map(fmt).join(', ')}` : undefined, replaces });
  });

  if (!dry && accepted.length) {
    q.tx(() => {
      for (const a of accepted) {
        for (const id of a.replaces) removeAbsence(u, id);
        const r = q.run('INSERT INTO absences(user_id, employee_id, type, date_from, date_to, comment) VALUES(?,?,?,?,?,?)', u, a.employee_id, a.type, a.date_from, a.date_to, a.comment);
        const res = results.find((x) => x.index === a.index)!;
        res.absence_id = Number(r.lastInsertRowid);
      }
    });
    // Сколько задач со сроками затрагивает каждое новое отсутствие — чтобы предложить сдвинуть
    for (const res of results) {
      if (!res.absence_id) continue;
      const abs = q.get<Absence>('SELECT * FROM absences WHERE id = ?', res.absence_id)!;
      res.impact = impact(abs).filter((t) => !t.applied).length;
    }
    runRulesFor(u);
    emit({ type: 'tasks', ids: [] });
  }
  res.json({ results, created: dry ? 0 : accepted.length });
});

absencesApi.get('/dayoff-grants', (req, res) => {
  const u = uid(req);
  const rawEmp = req.query.employee_id;
  const empId = rawEmp !== undefined && rawEmp !== '' ? parseId(rawEmp, 'сотрудника') : null;
  const rawStatus = typeof req.query.status === 'string' && req.query.status ? req.query.status : 'all';
  if (!['open', 'closed', 'all'].includes(rawStatus)) {
    throw new BadRequest('Некорректный статус фильтра');
  }
  const rows = empId
    ? q.all<GrantRow>(
        'SELECT * FROM dayoff_grants WHERE user_id = ? AND employee_id = ? ORDER BY granted_on DESC, id DESC',
        u,
        empId,
      )
    : q.all<GrantRow>('SELECT * FROM dayoff_grants WHERE user_id = ? ORDER BY granted_on DESC, id DESC', u);
  const hydrated = hydrateGrants(u, rows);
  res.json(rawStatus === 'all' ? hydrated : hydrated.filter((g) => g.status === rawStatus));
});

absencesApi.post('/employees/:id/dayoff-grants', (req, res) => {
  const empId = parseId(req.params.id, 'сотрудника');
  res.json(createDayoffGrant(uid(req), empId, req.body || {}));
});

absencesApi.delete('/dayoff-grants/:id', (req, res) => {
  const u = uid(req);
  const grantId = parseId(req.params.id, 'выдачи');
  const stats = q.tx(() => {
    const grant = q.get<GrantRow>('SELECT * FROM dayoff_grants WHERE id = ? AND user_id = ?', grantId, u);
    if (!grant) throw new BadRequest('Выдача отгула не найдена');
    q.run('DELETE FROM dayoff_grants WHERE id = ? AND user_id = ?', grantId, u);
    return dayoffStats(u, grant.employee_id);
  });
  emit({ type: 'tasks', ids: [] });
  res.json({ ok: true, stats });
});

absencesApi.post('/dayoff-grants/:id/workoffs', (req, res) => {
  const u = uid(req);
  const grantId = parseId(req.params.id, 'выдачи');
  const body = req.body || {};
  const resTx = q.tx(() => {
    const grantRow = q.get<GrantRow>('SELECT * FROM dayoff_grants WHERE id = ? AND user_id = ?', grantId, u);
    if (!grantRow) throw new BadRequest('Выдача отгула не найдена');

    const days = parseHalfDays(body.days);
    if (!isYmd(body.worked_on)) throw new BadRequest('Укажите дату отработки');
    const comment = cleanComment(body.comment);
    const opId = normalizeOpId(body.client_op_id);

    if (opId) {
      const existing = q.get<WorkoffRow>(
        'SELECT * FROM dayoff_workoffs WHERE user_id = ? AND client_op_id = ?',
        u,
        opId,
      );
      if (existing) {
        if (existing.grant_id !== grantId) {
          throw new BadRequest('Операция с таким ключом уже привязана к другой выдаче');
        }
        return {
          created: false,
          workoff: toWorkoff(existing),
          grant: hydrateGrant(u, grantRow),
          stats: dayoffStats(u, grantRow.employee_id),
        };
      }
    }

    const workedSum = q.get<{ s: number }>(
      'SELECT COALESCE(SUM(days), 0) AS s FROM dayoff_workoffs WHERE user_id = ? AND grant_id = ?',
      u,
      grantId,
    )!.s;
    const remaining = roundHalf(Math.max(0, grantRow.days - roundHalf(workedSum)));
    if (days > remaining + 1e-9) {
      throw new BadRequest(`Нельзя отметить больше остатка к отработке: ${remaining}`);
    }

    const r = q.run(
      'INSERT INTO dayoff_workoffs(user_id, grant_id, days, worked_on, comment, client_op_id) VALUES(?,?,?,?,?,?)',
      u,
      grantId,
      days,
      body.worked_on,
      comment,
      opId,
    );
    const row = q.get<WorkoffRow>('SELECT * FROM dayoff_workoffs WHERE id = ?', Number(r.lastInsertRowid))!;
    return {
      created: true,
      workoff: toWorkoff(row),
      grant: hydrateGrant(u, grantRow),
      stats: dayoffStats(u, grantRow.employee_id),
    };
  });
  if (resTx.created) emit({ type: 'tasks', ids: [] });
  res.json({ workoff: resTx.workoff, grant: resTx.grant, stats: resTx.stats });
});

absencesApi.delete('/dayoff-workoffs/:id', (req, res) => {
  const u = uid(req);
  const workoffId = parseId(req.params.id, 'отработки');
  const resTx = q.tx(() => {
    const workoff = q.get<WorkoffRow>('SELECT * FROM dayoff_workoffs WHERE id = ? AND user_id = ?', workoffId, u);
    if (!workoff) throw new BadRequest('Отработка не найдена');
    const grantRow = q.get<GrantRow>('SELECT * FROM dayoff_grants WHERE id = ? AND user_id = ?', workoff.grant_id, u);
    if (!grantRow) throw new BadRequest('Выдача отгула не найдена');
    q.run('DELETE FROM dayoff_workoffs WHERE id = ? AND user_id = ?', workoffId, u);
    return {
      grant: hydrateGrant(u, grantRow),
      stats: dayoffStats(u, grantRow.employee_id),
    };
  });
  emit({ type: 'tasks', ids: [] });
  res.json({ ok: true, grant: resTx.grant, stats: resTx.stats });
});

absencesApi.use((err: any, _req: any, res: any, next: any) => (err instanceof BadRequest ? res.status(400).json({ error: err.message }) : next(err)));
