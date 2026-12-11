import { Router, type Request, type Response } from 'express';
import { q, getSettings, saveSettings, getGlobalSettings, saveGlobalSettings } from './db.ts';
import { call, callResult, BitrixError, PORTAL_URL } from './bitrix.ts';
import { runSync, refreshTask, forgetTask, publicSyncState, syncState, STATUS_NAMES } from './sync.ts';
import { runRulesFor } from './alerts.ts';
import { bus, emit } from './bus.ts';
import { absencesApi, absenceInfo, createDayoffGrant, dayoffStats } from './absences.ts';
import { notifyApi } from './notify.ts';
import { notesApi } from './notes.ts';
import { departmentsApi } from './departments.ts';
import { activityApi } from './activity.ts';
import { dashboardApi } from './dashboard.ts';
import { remindApi } from './reminders.ts';
import { absentDays, addWorkdays, nextWorkday, todayYmd, workdaysBetween } from './calendar.ts';
import {
  SCOPE_SQL, ScopeError, assertDepartmentGroup, assertEmployee, assertTaskAccess, inWorkSql, stageRoles, taskState, userDepartments,
} from './scope.ts';

export const api = Router();
api.use(absencesApi);
api.use(notifyApi);
api.use(notesApi);
api.use(departmentsApi);
api.use(activityApi);
api.use(dashboardApi);
api.use(remindApi);

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
const int = (v: unknown, name = 'id') => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Некорректный ${name}`);
  return n;
};
const uid = (req: Request) => (req as any).user.id as number;
const isAdmin = (req: Request) => (req as any).user.role === 'admin';

// ---------- Мета ----------
api.get('/meta', (req, res) => {
  const roles = stageRoles();
  res.json({
    portalUrl: PORTAL_URL,
    selfUserId: syncState.selfUserId,
    departments: userDepartments(uid(req)),
    allStages: q.all('SELECT * FROM stages ORDER BY entity_id, sort'),
    workStageIds: roles.workStageIds,
    pauseStageIds: roles.pauseStageIds,
    groupsWithWork: roles.groupsWithWork,
    workByGroup: roles.workByGroup,
    statusNames: STATUS_NAMES,
    sync: publicSyncState(),
  });
});

/** Тема оформления пользователя */
api.put('/me/theme', (req, res) => {
  const theme = ['auto', 'light', 'dark'].includes(req.body?.theme) ? req.body.theme : 'auto';
  q.run('UPDATE users SET theme = ? WHERE id = ?', theme, uid(req));
  res.json({ theme });
});

// ---------- Сотрудники ----------
const leadDepartmentsOf = (userId: number, empId: number) =>
  q.all<{ id: number; group_id: number; title: string; color: string }>(
    'SELECT id, group_id, title, color FROM departments WHERE user_id = ? AND lead_id = ? ORDER BY sort_order, id',
    userId, empId,
  );

function syncEmployeeLeads(userId: number, empId: number, rawIds: unknown[]) {
  const depIds = [...new Set(rawIds.map(Number))];
  for (const depId of depIds) {
    if (!Number.isInteger(depId) || depId <= 0) throw new HttpError(400, 'Некорректный ID отдела');
    if (!q.get('SELECT 1 FROM departments WHERE id = ? AND user_id = ?', depId, userId)) {
      throw new HttpError(400, 'Отдел не найден в вашем списке');
    }
  }
  if (depIds.length) {
    const ph = depIds.map(() => '?').join(',');
    q.run(`UPDATE departments SET lead_id = NULL WHERE user_id = ? AND lead_id = ? AND id NOT IN (${ph})`, userId, empId, ...depIds);
    q.run(`UPDATE departments SET lead_id = ? WHERE user_id = ? AND id IN (${ph})`, empId, userId, ...depIds);
  } else {
    q.run('UPDATE departments SET lead_id = NULL WHERE user_id = ? AND lead_id = ?', userId, empId);
  }
}

api.get('/employees', (req, res) => {
  const now = new Date().toISOString();
  const u = uid(req);
  res.json(
    q.all<any>(
      `SELECT e.*,
         (SELECT COUNT(*) FROM tasks t WHERE t.responsible_id = e.id AND t.status NOT IN (5,7)) AS open_count,
         (SELECT COUNT(*) FROM tasks t WHERE t.responsible_id = e.id AND t.status NOT IN (5,7) AND t.deadline IS NOT NULL AND t.deadline < ?) AS overdue_count,
         (SELECT COUNT(*) FROM tasks t WHERE t.responsible_id = e.id AND t.status NOT IN (5,7) AND ${inWorkSql()}) AS in_progress_count,
         (SELECT COUNT(*) FROM note_links l JOIN notes n ON n.id = l.note_id JOIN note_tabs nt ON nt.id = n.tab_id
            WHERE l.kind = 'employee' AND l.target_id = e.id AND nt.user_id = e.user_id) AS notes_count
       FROM employees e WHERE e.user_id = ? ORDER BY e.sort_order, e.name`,
      now, u,
    ).map((e) => ({ ...e, lead_departments: leadDepartmentsOf(u, e.id), dayoff: dayoffStats(u, e.id), ...absenceInfo(u, e.id) })),
  );
});

api.post('/employees', async (req, res) => {
  const b = req.body || {};
  const u = uid(req);
  const id = int(b.id, 'ID сотрудника');
  if (!String(b.name || '').trim()) throw new HttpError(400, 'Укажите ФИО');
  if (q.get('SELECT id FROM employees WHERE user_id = ? AND id = ?', u, id)) throw new HttpError(409, 'Сотрудник с таким ID уже добавлен');
  q.tx(() => {
    const last = q.get<{ m: number }>('SELECT COALESCE(MAX(sort_order), 0) AS m FROM employees WHERE user_id = ?', u)!.m;
    q.run('INSERT INTO employees(user_id, id, name, department, email, position, photo, is_buffer, sort_order, dayoff_granted) VALUES(?,?,?,?,?,?,?,?,?,?)',
      u, id, b.name.trim(), b.department, b.email, b.position, b.photo, !!b.is_buffer, last + 1, Number(b.dayoff_granted) || 0);
    if (Array.isArray(b.lead_department_ids)) syncEmployeeLeads(u, id, b.lead_department_ids);
  });
  const emp = q.get('SELECT * FROM employees WHERE user_id = ? AND id = ?', u, id);
  res.json({ ...emp, lead_departments: leadDepartmentsOf(u, id) });
  void runSync({ full: true }); // подтянуть задачи нового сотрудника
});

api.put('/employees/:id', (req, res) => {
  const id = int(req.params.id);
  const u = uid(req);
  assertEmployee(u, id);
  const b = req.body || {};
  if (!String(b.name || '').trim()) throw new HttpError(400, 'Укажите ФИО');
  q.tx(() => {
    q.run('UPDATE employees SET name=?, department=?, email=?, position=?, photo=COALESCE(?, photo), is_buffer=? WHERE user_id=? AND id=?',
      b.name.trim(), b.department, b.email, b.position, b.photo, !!b.is_buffer, u, id);
    if (Array.isArray(b.lead_department_ids)) syncEmployeeLeads(u, id, b.lead_department_ids);
  });
  const emp = q.get('SELECT * FROM employees WHERE user_id = ? AND id = ?', u, id);
  res.json({ ...emp, lead_departments: leadDepartmentsOf(u, id) });
});

/** Выдать/списать дни отгула (delta > 0 создаёт выдачу в журнале, delta < 0 корректирует начальный баланс) */
api.post('/employees/:id/dayoffs', (req, res) => {
  const id = int(req.params.id);
  const u = uid(req);
  assertEmployee(u, id);
  const raw = req.body?.delta;
  if (
    raw === null
    || raw === undefined
    || typeof raw === 'boolean'
    || typeof raw === 'object'
    || (typeof raw === 'string' && !raw.trim())
  ) {
    throw new HttpError(400, 'Укажите количество дней');
  }
  const delta = Number(raw);
  if (!Number.isFinite(delta) || delta === 0) throw new HttpError(400, 'Укажите количество дней');
  if (delta > 0) {
    const { stats } = createDayoffGrant(u, id, { days: delta });
    return res.json(stats);
  }
  q.run('UPDATE employees SET dayoff_granted = dayoff_granted + ? WHERE user_id = ? AND id = ?', delta, u, id);
  res.json(dayoffStats(u, id));
});

/** Учёт просмотров канбана конкретного сотрудника (для топ-10 в боковой панели) */
api.post('/employees/:id/kanban-view', (req, res) => {
  const id = int(req.params.id);
  const u = uid(req);
  assertEmployee(u, id);
  const now = new Date().toISOString();
  q.run('UPDATE employees SET kanban_views = COALESCE(kanban_views, 0) + 1, kanban_last_viewed_at = ? WHERE user_id = ? AND id = ?', now, u, id);
  const row = q.get<{ kanban_views: number; kanban_last_viewed_at: string }>('SELECT kanban_views, kanban_last_viewed_at FROM employees WHERE user_id = ? AND id = ?', u, id)!;
  res.json({ ok: true, ...row });
});

/** Порядок сотрудников на экране */
api.put('/employees-order', (req, res) => {
  const ids: number[] = (req.body?.ids || []).map(Number);
  q.tx(() => ids.forEach((id, i) => q.run('UPDATE employees SET sort_order = ? WHERE user_id = ? AND id = ?', i + 1, uid(req), id)));
  res.json({ ok: true });
});

api.delete('/employees/:id', (req, res) => {
  const id = int(req.params.id);
  const u = uid(req);
  q.tx(() => {
    q.run('UPDATE departments SET lead_id = NULL WHERE user_id = ? AND lead_id = ?', u, id);
    q.run('DELETE FROM dayoff_grants WHERE user_id = ? AND employee_id = ?', u, id);
    q.run('DELETE FROM employees WHERE user_id = ? AND id = ?', u, id);
    q.run('DELETE FROM queue WHERE user_id = ? AND employee_id = ?', u, id);
    q.run('DELETE FROM absence_shifts WHERE absence_id IN (SELECT id FROM absences WHERE user_id = ? AND employee_id = ?)', u, id);
    q.run('DELETE FROM absences WHERE user_id = ? AND employee_id = ?', u, id);
  });
  res.json({ ok: true });
});

/** Данные сотрудника из Б24. user.get требует скоуп user; без него — ФИО и должность из задач. */
api.get('/bitrix/user/:id', async (req, res) => {
  const id = int(req.params.id);
  try {
    const [u] = await callResult<any[]>('user.get', { ID: id });
    if (!u) throw new HttpError(404, 'Пользователь не найден в Битрикс24');
    let department: string | null = null;
    const depId = Array.isArray(u.UF_DEPARTMENT) ? u.UF_DEPARTMENT[0] : null;
    if (depId) {
      const deps = await callResult<any[]>('department.get', { ID: depId }).catch(() => []);
      department = deps[0]?.NAME ?? null;
    }
    res.json({
      id,
      name: [u.LAST_NAME, u.NAME, u.SECOND_NAME].filter(Boolean).join(' '),
      email: u.EMAIL || null,
      position: u.WORK_POSITION || null,
      department,
      photo: u.PERSONAL_PHOTO || null,
      source: 'user',
      missing: department ? [] : ['department'],
    });
  } catch (e) {
    if (!(e instanceof BitrixError) || e.code !== 'insufficient_scope') throw e;
    // Фолбэк: ищем любую задачу, где пользователь ответственный
    const r = await call<any>('tasks.task.list', { filter: { RESPONSIBLE_ID: id }, select: ['ID', 'RESPONSIBLE_ID'], start: -1 });
    const resp = r.result?.tasks?.[0]?.responsible;
    let name = resp?.name;
    const position = resp?.workPosition || null;
    const photo = resp?.icon ? PORTAL_URL + resp.icon : null;
    if (!name) {
      const r2 = await call<any>('tasks.task.list', { filter: { CREATED_BY: id }, select: ['ID', 'CREATED_BY'], start: -1 });
      name = r2.result?.tasks?.[0]?.creator?.name;
    }
    if (!name) throw new HttpError(404, 'Не удалось найти пользователя: у вебхука нет скоупа user, а задач с этим сотрудником нет');
    res.json({
      id, name, position, photo, email: null, department: null, source: 'tasks',
      missing: ['email', 'department'],
      hint: 'У вебхука нет скоупов user и department — почта и отдел недоступны. Добавьте скоупы в настройках вебхука.',
    });
  }
});

// ---------- Задачи ----------
/** Колонки задачи с учётом пользователя: его алерты, очередь, сотрудники, отметки оповещений, отдел */
const taskCols = () => `t.*,
  (SELECT COUNT(*) FROM alerts a WHERE a.task_id = t.id AND a.user_id = :u AND a.read_at IS NULL) AS unread_alerts,
  (SELECT position FROM queue qu WHERE qu.task_id = t.id AND qu.employee_id = t.responsible_id AND qu.user_id = :u) AS queue_pos,
  (SELECT 1 FROM employees e WHERE e.id = t.responsible_id AND e.user_id = :u) AS is_employee,
  (SELECT mode FROM task_notify n WHERE n.task_id = t.id AND n.user_id = :u) AS notify,
  (SELECT d.id FROM departments d WHERE d.group_id = t.group_id AND d.user_id = :u) AS department_id,
  (SELECT COUNT(*) FROM note_links l JOIN notes nn ON nn.id = l.note_id JOIN note_tabs nt ON nt.id = nn.tab_id
     WHERE l.kind = 'task' AND l.target_id = t.id AND nt.user_id = :u) AS notes_count,
  (SELECT COUNT(*) FROM task_reminders r WHERE r.task_id = t.id
     AND julianday(r.sent_at) > julianday(COALESCE(t.human_activity_date, t.activity_date))) AS remind_count,
  (SELECT mode FROM task_remind tr WHERE tr.task_id = t.id) AS remind_mode,
  (SELECT check_from FROM task_remind tr WHERE tr.task_id = t.id) AS check_from`;

/** Запрос задач пользователя: :u подставляется числом (ID берётся из сессии, не из запроса) */
function selectTasks(userId: number, where: string, ...params: unknown[]) {
  return q.all<any>(`SELECT ${taskCols().replaceAll(':u', String(userId))} FROM tasks t WHERE ${where}`, ...params).map(parseTask);
}

function parseTask(t: any) {
  if (!t) return t;
  return { ...t, depends_on: JSON.parse(t.depends_on || '[]'), tags: JSON.parse(t.tags || '[]'), is_employee: !!t.is_employee };
}

api.get('/tasks', (req, res) => {
  const u = uid(req);
  const s = getSettings(u);
  const doneSince = new Date(Date.now() - s.doneVisibleDays * 86400e3).toISOString();
  const scope = String(req.query.scope || 'all');
  const closedCond = `(t.status NOT IN (5,7) OR t.closed_date >= ?)`;
  let rows: any[];
  if (scope === 'employee') {
    const emp = int(req.query.employeeId, 'employeeId');
    assertEmployee(u, emp);
    rows = selectTasks(u, `t.responsible_id = ? AND ${closedCond}`, emp, doneSince);
  } else if (scope === 'department') {
    const g = int(req.query.groupId, 'groupId');
    assertDepartmentGroup(u, g);
    rows = selectTasks(u, `t.group_id = ? AND ${closedCond}`, g, doneSince);
  } else if (scope === 'departments') {
    rows = selectTasks(u, `t.group_id IN (SELECT group_id FROM departments WHERE user_id = ?) AND ${closedCond}`, u, doneSince);
  } else {
    rows = selectTasks(u, `${SCOPE_SQL()} AND ${closedCond}`, u, u, doneSince);
  }
  res.json(rows);
});

api.get('/tasks/:id', async (req, res) => {
  const id = int(req.params.id);
  const u = uid(req);
  assertTaskAccess(u, id);
  let live: any = null;
  try {
    live = (await callResult<any>('tasks.task.get', { taskId: id, select: ['ID', 'DESCRIPTION', 'TAGS', 'ACCOMPLICES', 'AUDITORS'] }))?.task;
    if (!live) {
      forgetTask(id);
      throw new HttpError(404, 'Задача удалена в Битрикс24');
    }
  } catch (e) {
    if (!(e instanceof BitrixError)) throw e;
  }
  const [task] = selectTasks(u, 't.id = ?', id);
  if (!task) throw new HttpError(404, 'Задача не найдена в локальной базе');
  const deps = q.all('SELECT id, title, status, start_date_plan, end_date_plan, deadline FROM tasks WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(task.depends_on));
  const successors = q.all("SELECT id, title, status FROM tasks WHERE EXISTS (SELECT 1 FROM json_each(tasks.depends_on) WHERE value = ?)", id);
  const alerts = q.all('SELECT * FROM alerts WHERE task_id = ? AND user_id = ? ORDER BY id DESC LIMIT 30', id, u);
  res.json({ ...task, description: live?.description ?? null, accomplicesData: live?.accomplicesData, auditorsData: live?.auditorsData, tags: live?.tags ?? task.tags, predecessors: deps, successors, alerts, url: taskUrl(task) });
});

const taskUrl = (t: any) => `${PORTAL_URL}/company/personal/user/${t.responsible_id || 0}/tasks/task/view/${t.id}/`;

async function done(req: Request, res: Response, id: number) {
  const u = uid(req);
  q.run('UPDATE alerts SET read_at = ? WHERE task_id = ? AND user_id = ? AND read_at IS NULL AND type IN (?, ?)', new Date().toISOString(), id, u, 'overdue', 'deadline_soon');
  const t = await refreshTask(id);
  if (!t) throw new HttpError(404, 'Задача удалена в Битрикс24');
  runRulesFor(u);
  res.json(selectTasks(u, 't.id = ?', id)[0]);
}

api.post('/tasks/:id/stage', async (req, res) => {
  const id = int(req.params.id);
  const u = uid(req);
  assertTaskAccess(u, id);
  const stageId = int(req.body?.stageId, 'stageId');
  const task = q.get<{ group_id: number }>('SELECT group_id FROM tasks WHERE id = ?', id);
  if (!q.get('SELECT 1 FROM stages WHERE id = ? AND entity_id = ?', stageId, task?.group_id ?? -1)) {
    throw new HttpError(400, 'Стадия не из канбана группы этой задачи');
  }
  await callResult('task.stages.movetask', { id, stageId });
  // Сразу фиксируем новую стадию локально (1 запрос в Б24 вместо 4), чтобы массовые переносы карточек не копились в очереди
  const now = new Date().toISOString();
  q.run('UPDATE tasks SET stage_id = ?, stage_since = ?, synced_at = ? WHERE id = ?', stageId, now, now, id);
  q.run('UPDATE alerts SET read_at = ? WHERE task_id = ? AND user_id = ? AND read_at IS NULL AND type IN (?, ?)', now, id, u, 'overdue', 'deadline_soon');
  runRulesFor(u);
  emit({ type: 'tasks', ids: [id] });
  res.json(selectTasks(u, 't.id = ?', id)[0]);
});

api.post('/tasks/:id/responsible', async (req, res) => {
  const id = int(req.params.id);
  const u = uid(req);
  assertTaskAccess(u, id);
  const responsibleId = int(req.body?.responsibleId, 'responsibleId');
  const current = q.get<{ responsible_id: number }>('SELECT responsible_id FROM tasks WHERE id = ?', id)?.responsible_id;
  if (responsibleId !== current) assertEmployee(u, responsibleId); // назначать можно только своих сотрудников
  await callResult('tasks.task.update', { taskId: id, fields: { RESPONSIBLE_ID: responsibleId } });
  const now = new Date().toISOString();
  const emp = q.get<{ name: string; photo: string | null }>('SELECT name, photo FROM employees WHERE user_id = ? AND id = ?', u, responsibleId);
  q.run(
    'UPDATE tasks SET responsible_id = ?, responsible_name = COALESCE(?, responsible_name), responsible_icon = COALESCE(?, responsible_icon), responsible_since = ?, synced_at = ? WHERE id = ?',
    responsibleId, emp?.name ?? null, emp?.photo ?? null, now, now, id,
  );
  q.run('UPDATE alerts SET read_at = ? WHERE task_id = ? AND user_id = ? AND read_at IS NULL AND type IN (?, ?)', now, id, u, 'overdue', 'deadline_soon');
  runRulesFor(u);
  emit({ type: 'tasks', ids: [id] });
  res.json(selectTasks(u, 't.id = ?', id)[0]);
});

const STATUS_ACTIONS: Record<string, string> = {
  start: 'tasks.task.start', pause: 'tasks.task.pause', defer: 'tasks.task.defer', complete: 'tasks.task.complete',
  renew: 'tasks.task.renew', approve: 'tasks.task.approve', disapprove: 'tasks.task.disapprove',
};
api.post('/tasks/:id/status', async (req, res) => {
  const id = int(req.params.id);
  assertTaskAccess(uid(req), id);
  const method = STATUS_ACTIONS[String(req.body?.action)];
  if (!method) throw new HttpError(400, 'Неизвестное действие');
  await callResult(method, { taskId: id });
  await done(req, res, id);
});

/** Дата из UI: 'YYYY-MM-DD' -> начало/конец рабочего дня по Москве; ISO пропускаем как есть; '' — очистить */
function toB24(v: unknown, kind: 'start' | 'end'): string | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === '') return '';
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T${kind === 'start' ? '09:00:00' : '18:00:00'}+03:00`;
  if (isNaN(Date.parse(s))) throw new HttpError(400, `Некорректная дата: ${s}`);
  return s;
}

api.patch('/tasks/:id/dates', async (req, res) => {
  const id = int(req.params.id);
  assertTaskAccess(uid(req), id);
  const b = req.body || {};
  const fields: Record<string, string> = {};
  const dl = toB24(b.deadline, 'end');
  const st = toB24(b.startDatePlan, 'start');
  const en = toB24(b.endDatePlan, 'end');
  if (dl !== undefined) fields.DEADLINE = dl;
  if (st !== undefined || en !== undefined) {
    // Б24 при обновлении одной плановой даты стирает вторую — всегда отправляем пару, недостающую берём из задачи
    let start = st, end = en;
    if (start === undefined || end === undefined) {
      const cur = (await callResult<any>('tasks.task.get', { taskId: id, select: ['ID', 'START_DATE_PLAN', 'END_DATE_PLAN'] })).task;
      start ??= cur?.startDatePlan || '';
      end ??= cur?.endDatePlan || '';
    }
    if (start && end && Date.parse(start) > Date.parse(end)) throw new HttpError(400, 'План: дата начала позже даты окончания');
    fields.START_DATE_PLAN = start!;
    fields.END_DATE_PLAN = end!;
  }
  if (!Object.keys(fields).length) throw new HttpError(400, 'Нет полей для обновления');
  await callResult('tasks.task.update', { taskId: id, fields });
  await done(req, res, id);
});

// ---------- Связи задач ----------
// Используем «Предыдущие задачи» Б24 (поле DEPENDS_ON): их видно в карточке задачи, они пишутся в историю
// и читаются через task.item.getdependson. Связи диаграммы Ганта Б24 (task.dependence.add) через REST
// прочитать нельзя — поэтому их не используем.

const readPredecessors = async (id: number) =>
  ((await callResult<string[]>('task.item.getdependson', { TASKID: id })) || []).map(Number);

const sameSet = (a: number[], b: number[]) => a.length === b.length && a.every((x) => b.includes(x));

/** Записать список предшественников и убедиться, что Б24 его сохранил */
async function writePredecessors(id: number, ids: number[]) {
  const value = ids.length ? ids : '';
  const attempts: [string, Record<string, unknown>][] = [
    ['tasks.task.update', { taskId: id, fields: { DEPENDS_ON: value } }],
    ['task.item.update', { TASKID: id, TASKDATA: { DEPENDS_ON: value } }], // старый метод — на случай, если новый поле проигнорирует
  ];
  for (const [method, params] of attempts) {
    await callResult(method, params);
    if (sameSet(await readPredecessors(id), ids)) return;
  }
  throw new HttpError(502, 'Битрикс24 не сохранил связь задач — проверьте права вебхука на задачу');
}

/** Не даём создать цикл: pred не должна (транзитивно) зависеть от id */
function createsCycle(id: number, pred: number) {
  const seen = new Set<number>();
  const stack = [pred];
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === id) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const row = q.get<{ depends_on: string }>('SELECT depends_on FROM tasks WHERE id = ?', cur);
    stack.push(...(JSON.parse(row?.depends_on || '[]') as number[]));
  }
  return false;
}

async function addPredecessor(id: number, pred: number) {
  if (pred === id) throw new HttpError(400, 'Задача не может зависеть от самой себя');
  if (createsCycle(id, pred)) throw new HttpError(400, `Получится цикл: #${pred} уже зависит от #${id}`);
  const cur = await readPredecessors(id);
  if (cur.includes(pred)) return;
  await writePredecessors(id, [...cur, pred]);
}

// Связь «окончание → начало»: задача id начинается после pred
api.post('/tasks/:id/deps', async (req, res) => {
  const id = int(req.params.id);
  const pred = int(req.body?.predecessorId, 'predecessorId');
  assertTaskAccess(uid(req), id);
  await addPredecessor(id, pred);
  await refreshTask(pred).catch(() => null);
  await done(req, res, id);
});

api.delete('/tasks/:id/deps/:pred', async (req, res) => {
  const id = int(req.params.id);
  const pred = int(req.params.pred, 'predecessorId');
  assertTaskAccess(uid(req), id);
  const cur = await readPredecessors(id);
  if (cur.includes(pred)) await writePredecessors(id, cur.filter((x) => x !== pred));
  await refreshTask(pred).catch(() => null);
  await done(req, res, id);
});

// ---------- Очереди ----------
/** Фильтр по проекту (группе Б24) из query: ?project=<group_id>, 0/none — без проекта. Пусто — все проекты. */
function projectParam(req: Request): number | undefined {
  const v = req.query.project;
  if (v === undefined || v === '') return undefined;
  if (v === '0' || v === 'none') return 0;
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, 'Некорректный ID проекта');
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Некорректный ID проекта');
  return n;
}

/** `groupId` — только задачи этого проекта (0 — «Без проекта»): очередь показывает «срез» по отделу */
function queueFor(userId: number, empId: number, groupId?: number) {
  const rows = groupId === 0
    ? selectTasks(userId, 't.responsible_id = ? AND t.status NOT IN (5,7) AND COALESCE(t.group_id, 0) = 0', empId)
    : groupId !== undefined && groupId > 0
      ? selectTasks(userId, 't.responsible_id = ? AND t.status NOT IN (5,7) AND t.group_id = ?', empId, groupId)
      : selectTasks(userId, 't.responsible_id = ? AND t.status NOT IN (5,7)', empId);
  // Сначала по позиции в очереди; новые задачи — в конец: в работе, затем по дедлайну, на паузе/отложенные — последними
  const roles = stageRoles();
  const rank = (t: any) => {
    const st = taskState(t, roles);
    return st.working ? 0 : st.paused ? 2 : 1;
  };
  return rows.sort((a, b) => {
    if (a.queue_pos != null && b.queue_pos != null) return a.queue_pos - b.queue_pos;
    if (a.queue_pos != null) return -1;
    if (b.queue_pos != null) return 1;
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return (a.deadline || '9999').localeCompare(b.deadline || '9999');
  });
}

api.get('/queues', (req, res) => {
  const u = uid(req);
  const groupId = projectParam(req);
  const emps = q.all<any>(
    `SELECT e.*,
       (SELECT COUNT(*) FROM tasks t WHERE t.responsible_id = e.id AND t.status NOT IN (5,7)) AS open_count
     FROM employees e WHERE e.user_id = ? ORDER BY e.sort_order, e.name`,
    u,
  );
  // Сотрудники остаются все: при фильтре по проекту видно, у кого в этом проекте пусто — туда и раздавать
  res.json(emps.map((e) => ({
    employee: { ...e, lead_departments: leadDepartmentsOf(u, e.id), ...absenceInfo(u, e.id) },
    tasks: queueFor(u, e.id, groupId),
  })));
});

/** Все проекты для селектора очередей: подключённые отделы + прочие группы Б24, встречающиеся в открытых задачах сотрудников */
api.get('/queues/projects', (req, res) => {
  const u = uid(req);
  const connected = q.all<{ group_id: number; title: string; color: string; open_count: number }>(
    `SELECT d.group_id, d.title, d.color,
       (SELECT COUNT(*) FROM tasks t
         WHERE t.group_id = d.group_id AND t.status NOT IN (5,7)
           AND t.responsible_id IN (SELECT id FROM employees WHERE user_id = ?)) AS open_count
     FROM departments d
     WHERE d.user_id = ?
     ORDER BY d.sort_order, d.id`,
    u, u,
  );
  const external = q.all<{ group_id: number; title: string; open_count: number }>(
    `SELECT t.group_id, COALESCE(NULLIF(MAX(t.group_name), ''), 'Проект #' || t.group_id) AS title, COUNT(*) AS open_count
     FROM tasks t
     WHERE t.responsible_id IN (SELECT id FROM employees WHERE user_id = ?)
       AND t.status NOT IN (5,7)
       AND COALESCE(t.group_id, 0) > 0
       AND t.group_id NOT IN (SELECT group_id FROM departments WHERE user_id = ?)
     GROUP BY t.group_id
     ORDER BY open_count DESC, title COLLATE NOCASE ASC`,
    u, u,
  );
  res.json([
    ...connected.map((d) => ({ ...d, connected: true })),
    ...external.map((g) => ({ ...g, color: null as string | null, connected: false })),
  ]);
});

api.put('/queues/:empId', (req, res) => {
  const empId = int(req.params.empId);
  const u = uid(req);
  assertEmployee(u, empId);
  const groupId = projectParam(req);
  const seen = new Set<number>();
  const ids: number[] = [];
  for (const raw of Array.isArray(req.body?.taskIds) ? req.body.taskIds : []) {
    const tid = Number(raw);
    if (!Number.isInteger(tid) || tid <= 0) throw new HttpError(400, 'Некорректный ID задачи');
    if (!seen.has(tid)) {
      seen.add(tid);
      ids.push(tid);
    }
  }
  q.tx(() => {
    let order: number[];
    if (groupId === undefined) {
      order = ids;
    } else {
      // При фильтре по проекту приходит только видимая часть очереди. Задачи других проектов
      // остаются на своих прежних местах, а новые для очереди задачи встают точно по своим
      // позициям из ids (перед ближайшим известным элементом или в конец).
      // Закрытые/переназначенные задачи исключаем, чтобы устаревшие строки не сбивали слоты.
      const current = q
        .all<{ task_id: number }>(
          `SELECT qu.task_id
           FROM queue qu
           JOIN tasks t ON t.id = qu.task_id
           WHERE qu.user_id = ? AND qu.employee_id = ? AND t.responsible_id = ? AND t.status NOT IN (5,7)
           ORDER BY qu.position`,
          u, empId, empId,
        )
        .map((r) => r.task_id);
      const inCurrent = new Set(current);
      const visibleSet = new Set(ids);
      const buckets: number[][] = [];
      let pending: number[] = [];
      for (const id of ids) {
        pending.push(id);
        if (inCurrent.has(id)) {
          buckets.push(pending);
          pending = [];
        }
      }
      if (buckets.length === 0) {
        order = [...current, ...ids];
      } else {
        order = [];
        let bi = 0;
        for (const id of current) {
          if (visibleSet.has(id)) order.push(...buckets[bi++]);
          else order.push(id);
        }
        order.push(...pending);
      }
    }
    q.run('DELETE FROM queue WHERE user_id = ? AND employee_id = ?', u, empId);
    order.forEach((tid, i) => q.run('INSERT INTO queue(user_id, employee_id, task_id, position) VALUES(?,?,?,?)', u, empId, tid, i));
  });
  res.json(queueFor(u, empId, groupId));
});

// --- Построение цепочки (Гант) по очереди: рабочие дни, без выходных и отсутствий сотрудника ---
api.post('/queues/:empId/plan', async (req, res) => {
  const empId = int(req.params.empId);
  const u = uid(req);
  assertEmployee(u, empId);
  const groupId = projectParam(req);
  const s = getSettings(u);
  const startStr = String(req.body?.startDate || todayYmd());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startStr)) throw new HttpError(400, 'Некорректная дата начала');
  const include: number[] | undefined = req.body?.taskIds?.map(Number);
  const roles = stageRoles();
  let tasks = queueFor(u, empId, groupId).filter((t) => t.status !== 6 && t.status !== 4 && !taskState(t, roles).paused);
  if (include) tasks = tasks.filter((t) => include.includes(t.id));

  const skip = absentDays(u, empId);
  let cursor = nextWorkday(startStr, skip);
  const plan = tasks.map((t) => {
    const dur = t.time_estimate > 0
      ? Math.ceil(t.time_estimate / 3600 / s.workdayHours)
      : t.start_date_plan && t.end_date_plan
        ? workdaysBetween(t.start_date_plan, t.end_date_plan)
        : s.defaultTaskDays;
    const start = cursor;
    const end = addWorkdays(start, Math.max(1, dur) - 1, skip);
    cursor = addWorkdays(end, 1, skip);
    const endIso = `${end}T18:00:00+03:00`;
    return {
      taskId: t.id, title: t.title, days: dur, start, end, deadline: t.deadline,
      conflict: !!t.deadline && new Date(endIso) > new Date(t.deadline),
    };
  });

  if (!req.body?.apply) return res.json({ plan });

  const errors: string[] = [];
  for (const p of plan) {
    try {
      await callResult('tasks.task.update', { taskId: p.taskId, fields: { START_DATE_PLAN: `${p.start}T09:00:00+03:00`, END_DATE_PLAN: `${p.end}T18:00:00+03:00` } });
    } catch (e: any) {
      errors.push(`#${p.taskId}: ${e.message}`);
    }
  }
  if (req.body?.link) {
    for (let i = 1; i < plan.length; i++) {
      try {
        await addPredecessor(plan[i].taskId, plan[i - 1].taskId);
      } catch (e: any) {
        errors.push(`Связь #${plan[i - 1].taskId}→#${plan[i].taskId}: ${e.message}`);
      }
    }
  }
  for (const p of plan) await refreshTask(p.taskId).catch(() => null);
  runRulesFor(u);
  res.json({ plan, errors, applied: true });
});

// ---------- Алерты ----------
api.get('/alerts', (req, res) => {
  const u = uid(req);
  const where: string[] = ['a.user_id = ?'];
  const params: unknown[] = [u, u];
  if (req.query.unread === '1') where.push('a.read_at IS NULL');
  if (req.query.type) {
    const types = String(req.query.type).split(',');
    where.push(`a.type IN (${types.map(() => '?').join(',')})`);
    params.push(...types);
  }
  if (req.query.employeeId) { where.push('a.employee_id = ?'); params.push(Number(req.query.employeeId)); }
  if (req.query.taskId) { where.push('a.task_id = ?'); params.push(Number(req.query.taskId)); }
  const limit = Math.min(Number(req.query.limit) || 200, 1000);
  res.json(q.all(
    `SELECT a.*, t.title AS task_title, t.responsible_name, t.status AS task_status, e.name AS employee_name
     FROM alerts a LEFT JOIN tasks t ON t.id = a.task_id LEFT JOIN employees e ON e.id = a.employee_id AND e.user_id = ?
     WHERE ${where.join(' AND ')} ORDER BY a.id DESC LIMIT ${limit}`,
    ...params,
  ));
});

api.get('/alerts/count', (req, res) => {
  const u = uid(req);
  res.json({
    unread: q.get<{ n: number }>('SELECT COUNT(*) AS n FROM alerts WHERE user_id = ? AND read_at IS NULL', u)!.n,
    byType: q.all('SELECT type, COUNT(*) AS n FROM alerts WHERE user_id = ? AND read_at IS NULL GROUP BY type', u),
  });
});

api.post('/alerts/read', (req, res) => {
  const now = new Date().toISOString();
  const u = uid(req);
  const ids: number[] | undefined = req.body?.ids;
  if (ids?.length) q.run(`UPDATE alerts SET read_at = ? WHERE user_id = ? AND id IN (${ids.map(() => '?').join(',')})`, now, u, ...ids.map(Number));
  else if (req.body?.taskId) q.run('UPDATE alerts SET read_at = ? WHERE user_id = ? AND task_id = ? AND read_at IS NULL', now, u, Number(req.body.taskId));
  else if (req.body?.all) q.run('UPDATE alerts SET read_at = ? WHERE user_id = ? AND read_at IS NULL', now, u);
  res.json({ ok: true });
});

// ---------- Настройки и синхронизация ----------
api.get('/settings', (req, res) => res.json({ ...getSettings(uid(req)), ...getGlobalSettings(), canEditGlobal: isAdmin(req) }));
api.put('/settings', (req, res) => {
  const mine = saveSettings(uid(req), req.body || {});
  const global = isAdmin(req) ? saveGlobalSettings(req.body || {}) : getGlobalSettings();
  runRulesFor(uid(req));
  res.json({ ...mine, ...global, canEditGlobal: isAdmin(req) });
});
api.post('/sync', async (req, res) => {
  await runSync({ full: !!req.body?.full });
  res.json(publicSyncState());
});

// ---------- SSE ----------
api.get('/events', (req: Request, res: Response) => {
  const u = uid(req);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(': ok\n\n');
  const onEvent = (e: any) => {
    if (e?.type === 'alert' && e.alert?.user_id !== u) return; // чужие алерты не отправляем
    if (e?.type === 'dashboard' && e.userId !== u) return;
    res.write(`data: ${JSON.stringify(e)}\n\n`);
  };
  bus.on('event', onEvent);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ping);
    bus.off('event', onEvent);
  });
});

export { HttpError, ScopeError };
