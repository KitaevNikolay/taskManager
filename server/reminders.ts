// Напоминания в задачах: комментарий в чате задачи Б24 с упоминанием ответственного, если по задаче нет движения.
// Лестница: первое напоминание → повтор → алерт-эскалация руководителю. Любая живая активность начинает отсчёт заново.
import { Router } from 'express';
import { q } from './db.ts';
import { callResult } from './bitrix.ts';
import { addAlert } from './alerts.ts';
import { emit } from './bus.ts';
import { absentDays, absenceOn, addWorkdays, isWeekend, isYmd, mskIso, mskParts, todayYmd, workdaysIn } from './calendar.ts';
import { allUserIds, assertTaskAccess, stageRoles, taskState } from './scope.ts';

export interface RemindSettings {
  /** Отправлять напоминания в Б24 (выключено — только расчёт на странице «Без движения») */
  enabled: boolean;
  /** Рабочих дней без движения до первого напоминания */
  firstDays: number;
  /** Рабочих дней между напоминаниями и до эскалации после последнего */
  repeatDays: number;
  /** Сколько напоминаний отправить, прежде чем поднять вопрос руководителю */
  maxReminders: number;
  /** С какого часа (МСК) отправлять */
  sendHour: number;
  firstText: string;
  repeatText: string;
}

const DEFAULTS: RemindSettings = {
  enabled: false,
  firstDays: 2,
  repeatDays: 2,
  maxReminders: 2,
  sendHour: 10,
  firstText: 'по задаче нет движения {days} раб. дн. Напишите, пожалуйста, текущий статус или когда планируете взяться.',
  repeatText: 'напоминаю: по задаче всё ещё нет движения ({days} раб. дн.). Какой статус? Если задача неактуальна или нужен другой срок — напишите.',
};
const SEND_UNTIL_HOUR = 19;
/** Не больше стольких комментариев за один цикл синхронизации — чтобы не упереться в лимиты Б24 */
const PER_RUN = 20;

export function getRemindSettings(userId: number): RemindSettings {
  const raw = q.get<{ remind: string | null }>('SELECT remind FROM users WHERE id = ?', userId)?.remind;
  return { ...DEFAULTS, ...(raw ? JSON.parse(raw) : {}) };
}

function saveRemindSettings(userId: number, b: Record<string, unknown>) {
  const cur = getRemindSettings(userId);
  const n = (v: unknown, min: number, max: number, def: number) => {
    const x = Math.round(Number(v));
    return v === undefined || !Number.isFinite(x) ? def : Math.min(max, Math.max(min, x));
  };
  const text = (v: unknown, def: string) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 1000) : def);
  const next: RemindSettings = {
    enabled: typeof b.enabled === 'boolean' ? b.enabled : cur.enabled,
    firstDays: n(b.firstDays, 1, 30, cur.firstDays),
    repeatDays: n(b.repeatDays, 1, 30, cur.repeatDays),
    maxReminders: n(b.maxReminders, 1, 5, cur.maxReminders),
    sendHour: n(b.sendHour, 7, SEND_UNTIL_HOUR - 1, cur.sendHour),
    firstText: text(b.firstText, cur.firstText),
    repeatText: text(b.repeatText, cur.repeatText),
  };
  q.run('UPDATE users SET remind = ? WHERE id = ?', JSON.stringify(next), userId);
  return next;
}

// ---------- Состояние задачи ----------
interface Row {
  id: number; title: string; status: number; stage_id: number | null; group_id: number | null;
  responsible_id: number | null; responsible_name: string | null; deadline: string | null; start_date_plan: string | null;
  created_date: string | null; activity_date: string | null; human_activity_date: string | null; responsible_since: string | null;
  mode: string | null; check_from: string | null; is_employee: number;
}
interface Reminder { id: number; task_id: number; user_id: number; kind: string; text: string; message_id: number | null; sent_at: string }

export type RemindStatus =
  | 'off' | 'closed' | 'review' | 'paused' | 'later' | 'waiting' | 'absent' | 'due' | 'escalate' | 'escalated';

export interface RemindState {
  status: RemindStatus;
  /** С какого момента считается простой: последняя живая активность, смена ответственного, план. начало или «проверять с» */
  since: string | null;
  /** Рабочих дней без движения (без выходных и отсутствий ответственного) */
  idle: number;
  /** Напоминаний с начала простоя */
  sent: number;
  lastSentAt: string | null;
  /** Следующий шаг и когда он наступит */
  next: { action: 'remind' | 'escalate'; on: string; num: number } | null;
}

const ROW_SQL = `SELECT t.id, t.title, t.status, t.stage_id, t.group_id, t.responsible_id, t.responsible_name, t.deadline, t.start_date_plan,
    t.created_date, t.activity_date, t.human_activity_date, t.responsible_since, r.mode, r.check_from,
    EXISTS(SELECT 1 FROM employees e WHERE e.id = t.responsible_id AND e.user_id = :u) AS is_employee
  FROM tasks t LEFT JOIN task_remind r ON r.task_id = t.id`;
const rows = (userId: number, where: string, ...params: unknown[]) =>
  q.all<Row>(`${ROW_SQL.replace(':u', String(userId))} WHERE ${where}`, ...params);

const ms = (iso: string | null | undefined) => (iso ? new Date(iso).getTime() : NaN);
const escalationKey = (taskId: number, lastReminderId: number) => `escalation:${taskId}:${lastReminderId}`;

function computeState(userId: number, t: Row, s: RemindSettings, today: string, roles = stageRoles(), skip?: Set<string>): RemindState {
  const base: RemindState = { status: 'waiting', since: null, idle: 0, sent: 0, lastSentAt: null, next: null };
  if (t.status === 5 || t.status === 7) return { ...base, status: 'closed' };

  // Начало отсчёта — самое позднее из событий, после которых от ответственного ждём движения
  const candidates = [
    t.human_activity_date || t.activity_date || t.created_date,
    t.responsible_since,
    t.start_date_plan,
    t.check_from ? mskIso(t.check_from, '00:00:00') : null,
  ].filter((x): x is string => !!x && !isNaN(ms(x)));
  const since = candidates.reduce<string | null>((m, x) => (!m || ms(x) > ms(m) ? x : m), null);
  if (!since) return base;
  const sinceYmd = mskParts(since).ymd;
  const off = skip ?? (t.is_employee && t.responsible_id ? absentDays(userId, t.responsible_id) : new Set<string>());
  const idle = sinceYmd < today ? workdaysIn(sinceYmd, today).filter((d) => d !== sinceYmd && !off.has(d)).length : 0;

  const cycle = q.all<Reminder>('SELECT * FROM task_reminders WHERE task_id = ? ORDER BY sent_at', t.id).filter((r) => ms(r.sent_at) > ms(since));
  const last = cycle[cycle.length - 1];
  const st: RemindState = { ...base, since, idle, sent: cycle.length, lastSentAt: last?.sent_at ?? null };

  if (t.mode === 'off') return { ...st, status: 'off' };
  if (t.status === 4) return { ...st, status: 'review' };
  if (t.status === 6 || taskState(t, roles).paused) return { ...st, status: 'paused' };

  const n = cycle.length;
  st.next = !last
    ? { action: 'remind', on: addWorkdays(sinceYmd, s.firstDays, off), num: 1 }
    : { action: n < s.maxReminders ? 'remind' : 'escalate', on: addWorkdays(mskParts(last.sent_at).ymd, s.repeatDays, off), num: n + 1 };

  if (st.next.action === 'escalate' && q.get('SELECT 1 FROM alerts WHERE dedupe_key = ?', `u${userId}:${escalationKey(t.id, last!.id)}`)) {
    return { ...st, status: 'escalated', next: null };
  }
  if (sinceYmd > today) return { ...st, status: 'later' };
  if (st.next.on > today) return { ...st, status: 'waiting' };
  if (t.is_employee && t.responsible_id && absenceOn(userId, t.responsible_id, today)) return { ...st, status: 'absent' };
  return { ...st, status: st.next.action === 'remind' ? 'due' : 'escalate' };
}

function reminderText(s: RemindSettings, t: Row, num: number, idle: number) {
  const tpl = num <= 1 ? s.firstText : s.repeatText;
  const deadline = t.deadline ? new Date(t.deadline).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' }) : 'не задан';
  const body = tpl.replaceAll('{days}', String(idle)).replaceAll('{deadline}', deadline);
  return `[USER=${t.responsible_id}]${t.responsible_name || 'Коллега'}[/USER], ${body}`;
}

/** Комментарий в чат задачи. Запись в журнал — до отправки: синхронизация по ней узнаёт своё сообщение. */
async function postReminder(userId: number, taskId: number, kind: 'auto' | 'manual', text: string) {
  const r = q.run('INSERT INTO task_reminders(task_id, user_id, kind, text, sent_at) VALUES(?,?,?,?,?)', taskId, userId, kind, text, new Date().toISOString());
  const id = Number(r.lastInsertRowid);
  try {
    const messageId = await callResult<number>('task.commentitem.add', { TASKID: taskId, FIELDS: { POST_MESSAGE: text } });
    q.run('UPDATE task_reminders SET message_id = ? WHERE id = ?', Number(messageId) || null, id);
  } catch (e) {
    q.run('DELETE FROM task_reminders WHERE id = ?', id);
    throw e;
  }
}

const mskHour = () => Number(mskParts(new Date().toISOString()).time.slice(0, 2));

export const remindStatus = { lastRunAt: null as string | null, lastError: null as string | null, lastSent: 0 };

/** Проход по задачам сотрудников всех пользователей: отправка напоминаний и эскалации. Вызывается после синхронизации. */
export async function runReminders(selfUserId: number) {
  const today = todayYmd();
  if (isWeekend(today)) return;
  const hour = mskHour();
  const roles = stageRoles();
  const handled = new Set<number>();
  let budget = PER_RUN;
  let sentNow = 0;
  for (const uid of allUserIds()) {
    const s = getRemindSettings(uid);
    if (!s.enabled || hour < s.sendHour || hour >= SEND_UNTIL_HOUR) continue;
    const absences = new Map<number, Set<string>>();
    for (const t of rows(uid, 't.status NOT IN (4, 5, 6, 7) AND t.responsible_id IN (SELECT id FROM employees WHERE user_id = ?)', uid)) {
      if (handled.has(t.id) || t.responsible_id === selfUserId) continue;
      if (!absences.has(t.responsible_id!)) absences.set(t.responsible_id!, absentDays(uid, t.responsible_id!));
      const st = computeState(uid, t, s, today, roles, absences.get(t.responsible_id!));
      if (st.status === 'escalate') {
        const last = q.get<{ id: number }>('SELECT id FROM task_reminders WHERE task_id = ? ORDER BY sent_at DESC LIMIT 1', t.id)!;
        addAlert(uid, {
          key: escalationKey(t.id, last.id), type: 'escalation', taskId: t.id, employeeId: t.responsible_id,
          title: `Нет ответа на напоминания: ${t.title}`,
          message: `${t.responsible_name || '—'}: напоминаний без ответа — ${st.sent}, без движения ${st.idle} раб. дн.`,
        });
        continue;
      }
      if (st.status !== 'due' || budget <= 0) continue;
      handled.add(t.id);
      try {
        await postReminder(uid, t.id, 'auto', reminderText(s, t, st.next!.num, st.idle));
        budget--;
        sentNow++;
        remindStatus.lastError = null;
      } catch (e: any) {
        remindStatus.lastError = `#${t.id}: ${e?.message || e}`;
        console.error('[remind]', remindStatus.lastError);
      }
    }
  }
  remindStatus.lastRunAt = new Date().toISOString();
  remindStatus.lastSent = sentNow;
  if (sentNow) emit({ type: 'tasks', ids: [...handled] });
}

// ---------- API ----------
class RemindError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
const uid = (req: any) => req.user.id as number;
const taskId = (v: unknown) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new RemindError(400, 'Некорректный id');
  return n;
};

export const remindApi = Router();

remindApi.get('/remind/settings', (req, res) => res.json({ ...getRemindSettings(uid(req)), status: remindStatus }));
remindApi.put('/remind/settings', (req, res) => res.json({ ...saveRemindSettings(uid(req), req.body || {}), status: remindStatus }));

/** Открытые задачи сотрудников пользователя с состоянием напоминаний */
export function remindList(u: number, today = todayYmd()) {
  const s = getRemindSettings(u);
  const roles = stageRoles();
  const absences = new Map<number, Set<string>>();
  const items = rows(u, 't.status NOT IN (5, 7) AND t.responsible_id IN (SELECT id FROM employees WHERE user_id = ?)', u).map((t) => {
    if (!absences.has(t.responsible_id!)) absences.set(t.responsible_id!, absentDays(u, t.responsible_id!));
    const { is_employee: _, ...task } = t;
    return { task, state: computeState(u, t, s, today, roles, absences.get(t.responsible_id!)) };
  });
  return { today, enabled: s.enabled, items };
}

remindApi.get('/remind/tasks', (req, res) => res.json(remindList(uid(req))));

/** Состояние напоминаний задачи, журнал и черновик следующего текста */
remindApi.get('/tasks/:id/remind', (req, res) => {
  const id = taskId(req.params.id);
  const u = uid(req);
  assertTaskAccess(u, id);
  const t = rows(u, 't.id = ?', id)[0];
  const s = getRemindSettings(u);
  const state = computeState(u, t, s, todayYmd());
  const human = ms(t.human_activity_date || t.activity_date);
  const log = q.all<Reminder & { user_name: string | null }>(
    'SELECT r.*, u.name AS user_name FROM task_reminders r LEFT JOIN users u ON u.id = r.user_id WHERE r.task_id = ? ORDER BY r.sent_at DESC LIMIT 20', id,
  ).map((r) => ({ ...r, answered: human > ms(r.sent_at) }));
  res.json({
    mode: t.mode || 'auto', checkFrom: t.check_from, state, log, enabled: s.enabled,
    draft: state.idle > 0
      ? reminderText(s, t, state.sent + 1, state.idle)
      : `[USER=${t.responsible_id}]${t.responsible_name || 'Коллега'}[/USER], подскажите, пожалуйста, какой статус по задаче?`,
  });
});

/** Режим задачи и дата, с которой проверять движение */
remindApi.put('/tasks/:id/remind', (req, res) => {
  const id = taskId(req.params.id);
  const u = uid(req);
  assertTaskAccess(u, id);
  const cur = q.get<{ mode: string; check_from: string | null }>('SELECT mode, check_from FROM task_remind WHERE task_id = ?', id);
  const b = req.body || {};
  const mode = b.mode === 'off' ? 'off' : b.mode === 'auto' ? 'auto' : cur?.mode || 'auto';
  if (b.checkFrom !== undefined && b.checkFrom !== null && b.checkFrom !== '' && !isYmd(b.checkFrom)) throw new RemindError(400, 'Некорректная дата');
  const checkFrom = b.checkFrom === undefined ? cur?.check_from ?? null : b.checkFrom || null;
  if (mode === 'auto' && !checkFrom) q.run('DELETE FROM task_remind WHERE task_id = ?', id);
  else {
    q.run(
      `INSERT INTO task_remind(task_id, mode, check_from, updated_by, updated_at) VALUES(?,?,?,?,?)
       ON CONFLICT(task_id) DO UPDATE SET mode = excluded.mode, check_from = excluded.check_from, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      id, mode, checkFrom, u, new Date().toISOString(),
    );
  }
  emit({ type: 'tasks', ids: [id] });
  res.json({ mode, checkFrom });
});

/** Напомнить сейчас: текст правит пользователь, упоминание ответственного добавляется, если его убрали */
remindApi.post('/tasks/:id/remind', async (req, res) => {
  const id = taskId(req.params.id);
  const u = uid(req);
  assertTaskAccess(u, id);
  const t = rows(u, 't.id = ?', id)[0];
  if (t.status === 5 || t.status === 7) throw new RemindError(400, 'Задача закрыта');
  let text = String(req.body?.text || '').trim().slice(0, 2000);
  if (!text) throw new RemindError(400, 'Пустой текст напоминания');
  if (t.responsible_id && !text.includes(`[USER=${t.responsible_id}]`)) text = `[USER=${t.responsible_id}]${t.responsible_name || 'Коллега'}[/USER], ${text}`;
  await postReminder(u, id, 'manual', text);
  emit({ type: 'tasks', ids: [id] });
  res.json({ ok: true });
});

remindApi.use((err: any, _req: any, res: any, next: any) => {
  if (err instanceof RemindError) return res.status(err.status).json({ error: err.message });
  next(err);
});
