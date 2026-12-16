// Активность сотрудников за период: учёт времени (task.elapseditem) и изменения задач (tasks.task.history).
// Комментарии не учитываются: они живут в чатах задач, а у вебхука нет скоупа im.
import { Router } from 'express';
import { q } from './db.ts';
import { batch, call, listTasks, PORTAL_URL, type B24Task, type HistoryItem } from './bitrix.ts';
import { FIELD_NAMES, STATUS_NAMES, fmtValue, userName } from './sync.ts';
import { addDays, daysIn, isYmd, mskIso, mskParts, todayYmd } from './calendar.ts';
import { ScopeError, assertEmployee, taskInScope } from './scope.ts';

export const activityApi = Router();

const uid = (req: any) => req.user.id as number;
const MAX_DAYS = 93;

type Kind = 'time' | 'status' | 'stage' | 'new' | 'other';
export interface ActEvent { at: string; emp: number; kind: Kind; text: string; seconds?: number }
export interface ActCounters { seconds: number; entries: number; status: number; stage: number; other: number }
type Counters = ActCounters;
export interface ActTask {
  id: number;
  title: string;
  status: string;
  groupId: number | null;
  group: string | null;
  url: string;
  /** Есть в локальной базе и в области пользователя — можно открыть карточку */
  local: boolean;
  seconds: number;
  lastAt: string;
  perEmp: Record<number, Counters>;
  events: ActEvent[];
}
export interface ActivityReport {
  from: string;
  to: string;
  generatedAt: string;
  employees: number[];
  days: string[];
  /** Секунды по дням: сотрудник → день → секунды */
  daily: Record<number, Record<string, number>>;
  totals: Record<number, Counters & { tasks: number }>;
  tasks: ActTask[];
}

interface Elapsed { ID: string; TASK_ID: string; USER_ID: string; SECONDS: string; COMMENT_TEXT?: string; CREATED_DATE: string }

/** Записи учёта времени сотрудников за период: первая страница, затем остальные пачкой */
async function fetchElapsed(userIds: number[], fromIso: string, toIso: string): Promise<Elapsed[]> {
  const params = (page: number) => ({
    ORDER: { ID: 'asc' },
    FILTER: { USER_ID: userIds, '>=CREATED_DATE': fromIso, '<CREATED_DATE': toIso },
    SELECT: ['ID', 'TASK_ID', 'USER_ID', 'SECONDS', 'COMMENT_TEXT', 'CREATED_DATE'],
    PARAMS: { NAV_PARAMS: { nPageSize: 50, iNumPage: page } },
  });
  const first = await call<{ result: Elapsed[]; total?: number }>('task.elapseditem.getlist', params(1));
  const out = [...(first.result || [])];
  const pages = Math.ceil((first.total || 0) / 50);
  if (pages > 1) {
    const cmds: Record<string, [string, Record<string, unknown>]> = {};
    for (let p = 2; p <= pages; p++) cmds[`p${p}`] = ['task.elapseditem.getlist', params(p)];
    const { result } = await batch(cmds);
    for (let p = 2; p <= pages; p++) out.push(...((result[`p${p}`] as Elapsed[]) || []));
  }
  return out;
}

const TASK_FIELDS = ['ID', 'TITLE', 'STATUS', 'GROUP_ID', 'RESPONSIBLE_ID'];

const CHECKLIST: Record<string, string> = {
  CHECKLIST_ITEM_CREATE: 'добавлен пункт', CHECKLIST_ITEM_CHECK: 'отмечен пункт', CHECKLIST_ITEM_UNCHECK: 'снята отметка',
  CHECKLIST_ITEM_RENAME: 'переименован пункт', CHECKLIST_ITEM_REMOVE: 'удалён пункт',
};

/** Поля истории, где значение — ID пользователей через запятую */
const PEOPLE_FIELDS = new Set(['AUDITORS', 'ACCOMPLICES', 'RESPONSIBLE_ID', 'CREATED_BY']);
const peopleIds = (v: string | null | undefined) => (v ? v.split(',').map(Number).filter((n) => n > 0) : []);

/** Имена людей вне списка сотрудников и локальной базы — из Б24 (скоуп user) */
async function resolveNames(ids: number[]): Promise<Map<number, string>> {
  const names = new Map<number, string>();
  const unknown = [...new Set(ids)].filter((id) => userName(id).startsWith('#'));
  if (!unknown.length) return names;
  const cmds: Record<string, [string, Record<string, unknown>]> = {};
  for (const id of unknown) cmds[`u${id}`] = ['user.get', { ID: id }];
  const { result } = await batch(cmds).catch(() => ({ result: {} as Record<string, any> }));
  for (const id of unknown) {
    const u = result[`u${id}`]?.[0];
    const name = u && [u.NAME, u.LAST_NAME].filter(Boolean).join(' ').trim();
    if (name) names.set(id, name);
  }
  return names;
}

function describe(i: HistoryItem, names: Map<number, string>): { kind: Kind; text: string } {
  if (PEOPLE_FIELDS.has(i.field)) {
    const people = (v: string | null) => peopleIds(v).map((id) => names.get(id) || userName(id)).join(', ') || '—';
    return { kind: 'other', text: `${FIELD_NAMES[i.field]}: ${people(i.value?.from)} → ${people(i.value?.to)}` };
  }
  const from = fmtValue(i.field, i.value?.from ?? null);
  const to = fmtValue(i.field, i.value?.to ?? null);
  if (i.field === 'NEW') return { kind: 'new', text: 'Создал(а) задачу' };
  if (i.field === 'STATUS') return { kind: 'status', text: `Статус: ${from} → ${to}` };
  if (i.field === 'STAGE') return { kind: 'stage', text: `Стадия: ${from} → ${to}` };
  if (i.field === 'DESCRIPTION') return { kind: 'other', text: 'Изменено описание' };
  if (CHECKLIST[i.field]) {
    const item = i.value?.to || i.value?.from;
    return { kind: 'other', text: `Чек-лист: ${CHECKLIST[i.field]}${item ? ` «${fmtValue('', item)}»` : ''}` };
  }
  return { kind: 'other', text: `${FIELD_NAMES[i.field] || i.field}: ${from} → ${to}` };
}

const zero = (): Counters => ({ seconds: 0, entries: 0, status: 0, stage: 0, other: 0 });

export async function buildReport(
  userId: number,
  empIds: number[],
  from: string,
  to: string,
  projectGroupIds?: number[],
): Promise<ActivityReport> {
  const fromIso = mskIso(from, '00:00:00');
  const toIso = mskIso(addDays(to, 1), '00:00:00');
  const fromMs = Date.parse(fromIso);
  const toMs = Date.parse(toIso);
  const emps = new Set(empIds);
  const projSet = projectGroupIds && projectGroupIds.length ? new Set(projectGroupIds) : null;

  const elapsedAll = await fetchElapsed(empIds, fromIso, toIso);

  const taskGroupId = (b?: B24Task) => {
    const g = b?.group && !Array.isArray(b.group) ? b.group : null;
    const raw = Number(b?.groupId) || Number(g?.id) || 0;
    return raw > 0 ? raw : 0;
  };

  // Задачи-кандидаты: если выбраны только конкретные группы Б24 (без «Без проекта») и их меньше/равно числу сотрудников —
  // опрашиваем по GROUP_ID вместо полного обхода всех сотрудников.
  const info = new Map<number, B24Task>();
  const positiveOnly = projSet !== null && !projSet.has(0);
  if (positiveOnly && projSet.size <= empIds.length) {
    for (const gid of projSet) {
      const filter: Record<string, unknown> = { GROUP_ID: gid, '>=ACTIVITY_DATE': fromIso };
      if (empIds.length === 1) filter.MEMBER = empIds[0];
      for (const t of await listTasks(filter, TASK_FIELDS)) info.set(Number(t.id), t);
    }
  } else {
    for (const id of empIds) {
      for (const t of await listTasks({ MEMBER: id, '>=ACTIVITY_DATE': fromIso }, TASK_FIELDS)) info.set(Number(t.id), t);
    }
  }
  const missing = [...new Set(elapsedAll.map((e) => Number(e.TASK_ID)))].filter((id) => !info.has(id));
  for (let i = 0; i < missing.length; i += 50) {
    for (const t of await listTasks({ ID: missing.slice(i, i + 50) }, TASK_FIELDS)) info.set(Number(t.id), t);
  }

  const allIds = [...new Set([...info.keys(), ...missing])];
  const ids = projSet === null
    ? allIds
    : allIds.filter((id) => projSet.has(taskGroupId(info.get(id))));
  const allowedIds = new Set(ids);
  const elapsed = projSet === null
    ? elapsedAll
    : elapsedAll.filter((e) => allowedIds.has(Number(e.TASK_ID)));

  const cmds: Record<string, [string, Record<string, unknown>]> = {};
  for (const id of ids) cmds[`h${id}`] = ['tasks.task.history.list', { taskId: id }];
  const { result } = ids.length ? await batch(cmds) : { result: {} as Record<string, any> };

  const tasks = new Map<number, ActTask>();
  const daily: ActivityReport['daily'] = {};
  const task = (id: number): ActTask => {
    let t = tasks.get(id);
    if (!t) {
      const b = info.get(id);
      const g = b?.group && !Array.isArray(b.group) ? b.group : null;
      const rawG = Number(b?.groupId) || Number(g?.id) || 0;
      t = {
        id,
        title: b?.title || `Задача #${id}`,
        status: b ? STATUS_NAMES[Number(b.status)] || String(b.status) : '—',
        groupId: rawG > 0 ? rawG : null,
        group: g?.name ?? null,
        url: `${PORTAL_URL}/company/personal/user/${b?.responsibleId || 0}/tasks/task/view/${id}/`,
        local: taskInScope(userId, id),
        seconds: 0,
        lastAt: '',
        perEmp: {},
        events: [],
      };
      tasks.set(id, t);
    }
    return t;
  };
  const add = (id: number, ev: ActEvent) => {
    const t = task(id);
    const c = (t.perEmp[ev.emp] ||= zero());
    if (ev.kind === 'time') {
      c.seconds += ev.seconds || 0;
      c.entries++;
      t.seconds += ev.seconds || 0;
      const day = mskParts(ev.at).ymd;
      const d = (daily[ev.emp] ||= {});
      d[day] = (d[day] || 0) + (ev.seconds || 0);
    } else if (ev.kind === 'status') c.status++;
    else if (ev.kind === 'stage') c.stage++;
    else c.other++;
    t.events.push(ev);
    if (ev.at > t.lastAt) t.lastAt = ev.at;
  };

  for (const e of elapsed) {
    add(Number(e.TASK_ID), { at: e.CREATED_DATE, emp: Number(e.USER_ID), kind: 'time', seconds: Number(e.SECONDS) || 0, text: (e.COMMENT_TEXT || '').trim() });
  }
  const changes: { id: number; h: HistoryItem }[] = [];
  for (const id of ids) {
    for (const h of (result[`h${id}`]?.list as HistoryItem[]) || []) {
      if (!emps.has(Number(h.user?.id)) || h.field === 'TIME_SPENT_IN_LOGS') continue; // время берём из самих записей учёта
      const at = Date.parse(h.createdDate);
      if (at >= fromMs && at < toMs) changes.push({ id, h });
    }
  }
  const names = await resolveNames(
    changes.filter(({ h }) => PEOPLE_FIELDS.has(h.field)).flatMap(({ h }) => [...peopleIds(h.value?.from), ...peopleIds(h.value?.to)]),
  );
  for (const { id, h } of changes) add(id, { at: h.createdDate, emp: Number(h.user.id), ...describe(h, names) });

  const totals: ActivityReport['totals'] = {};
  for (const id of empIds) totals[id] = { ...zero(), tasks: 0 };
  for (const t of tasks.values()) {
    t.events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    for (const [emp, c] of Object.entries(t.perEmp)) {
      const s = totals[Number(emp)];
      if (!s) continue;
      s.tasks++;
      s.seconds += c.seconds;
      s.entries += c.entries;
      s.status += c.status;
      s.stage += c.stage;
      s.other += c.other;
    }
  }

  return {
    from,
    to,
    generatedAt: new Date().toISOString(),
    employees: empIds,
    days: daysIn(from, to),
    daily,
    totals,
    tasks: [...tasks.values()].sort((a, b) => b.seconds - a.seconds || b.lastAt.localeCompare(a.lastAt)),
  };
}

// Отчёт собирается из Б24 десятками запросов — держим готовый в памяти.
// Прошедший период почти не меняется, текущий — обновляем чаще.
const cache = new Map<string, { expires: number; report: Promise<ActivityReport> }>();

/** Проекты для предфильтрации активности (с привязанными сотрудниками для синхронизации фильтров) */
activityApi.get('/activity/projects', (req, res) => {
  const u = uid(req);
  const empTasks = q.all<{ group_id: number; group_name: string | null; responsible_id: number; cnt: number }>(
    `SELECT COALESCE(t.group_id, 0) AS group_id, MAX(t.group_name) AS group_name, t.responsible_id, COUNT(*) AS cnt
     FROM tasks t
     WHERE t.responsible_id IN (SELECT id FROM employees WHERE user_id = ?)
     GROUP BY COALESCE(t.group_id, 0), t.responsible_id`,
    u,
  );
  const empsByGroup = new Map<number, Set<number>>();
  const countByGroup = new Map<number, number>();
  const nameByGroup = new Map<number, string>();
  for (const row of empTasks) {
    const gid = row.group_id || 0;
    let set = empsByGroup.get(gid);
    if (!set) { set = new Set(); empsByGroup.set(gid, set); }
    set.add(row.responsible_id);
    countByGroup.set(gid, (countByGroup.get(gid) || 0) + row.cnt);
    if (row.group_name?.trim() && !nameByGroup.has(gid)) nameByGroup.set(gid, row.group_name.trim());
  }

  const depts = q.all<{ group_id: number; title: string; color: string; lead_id: number | null; lead_name: string | null }>(
    `SELECT d.group_id, d.title, d.color, d.lead_id, e.name AS lead_name
     FROM departments d
     LEFT JOIN employees e ON e.user_id = d.user_id AND e.id = d.lead_id
     WHERE d.user_id = ?
     ORDER BY d.sort_order, d.id`,
    u,
  );
  const deptGroups = new Set(depts.map((d) => d.group_id));

  const out: {
    key: string;
    group_id: number;
    title: string;
    color: string | null;
    connected: boolean;
    lead_id: number | null;
    lead_name: string | null;
    employee_ids: number[];
    tasks_count: number;
  }[] = [];

  for (const d of depts) {
    const ids = new Set(empsByGroup.get(d.group_id) || []);
    if (d.lead_id) ids.add(d.lead_id);
    out.push({
      key: `g:${d.group_id}`,
      group_id: d.group_id,
      title: d.title,
      color: d.color || null,
      connected: true,
      lead_id: d.lead_id ?? null,
      lead_name: d.lead_name ?? null,
      employee_ids: [...ids],
      tasks_count: countByGroup.get(d.group_id) || 0,
    });
  }

  const external = [...empsByGroup.keys()]
    .filter((gid) => gid > 0 && !deptGroups.has(gid))
    .map((gid) => ({
      key: `g:${gid}`,
      group_id: gid,
      title: nameByGroup.get(gid) || `Проект #${gid}`,
      color: null as string | null,
      connected: false,
      lead_id: null as number | null,
      lead_name: null as string | null,
      employee_ids: [...(empsByGroup.get(gid) || [])],
      tasks_count: countByGroup.get(gid) || 0,
    }))
    .sort((a, b) => b.tasks_count - a.tasks_count || a.title.localeCompare(b.title, 'ru'));

  out.push(...external);

  if (empsByGroup.has(0)) {
    out.push({
      key: 'none',
      group_id: 0,
      title: 'Без проекта',
      color: null,
      connected: false,
      lead_id: null,
      lead_name: null,
      employee_ids: [...(empsByGroup.get(0) || [])],
      tasks_count: countByGroup.get(0) || 0,
    });
  }

  res.json(out);
});

activityApi.get('/activity', async (req, res) => {
  const u = uid(req);
  const from = req.query.from;
  const to = req.query.to;
  if (!isYmd(from) || !isYmd(to) || from > to) throw new ScopeError(400, 'Укажите период: from и to в формате ГГГГ-ММ-ДД');
  if (daysIn(from, to).length > MAX_DAYS) throw new ScopeError(400, `Период не длиннее ${MAX_DAYS} дней`);

  // Поддержка одиночного (?project=7) и множественного (?projects=7,9,0) фильтра проектов
  const rawProjParam = req.query.projects !== undefined ? req.query.projects : req.query.project;
  let projectGroupIds: number[] | undefined;
  if (rawProjParam !== undefined && rawProjParam !== '') {
    const tokens = (Array.isArray(rawProjParam) ? rawProjParam : [rawProjParam])
      .flatMap((v) => String(v).split(','))
      .map((s) => s.trim())
      .filter(Boolean);
    if (tokens.length) {
      const parsed = new Set<number>();
      for (const tok of tokens) {
        if (tok === '0' || tok === 'none') {
          parsed.add(0);
        } else {
          const n = Number(tok);
          if (!Number.isInteger(n) || n <= 0) throw new ScopeError(400, 'Некорректный ID проекта');
          parsed.add(n);
        }
      }
      projectGroupIds = [...parsed].sort((a, b) => a - b);
    }
  }

  // Поддержка одиночного (?employee=10) и множественного (?employees=10,11) фильтра сотрудников
  const rawEmpParam = req.query.employees !== undefined ? req.query.employees : req.query.employee;
  let empIds: number[];
  if (rawEmpParam !== undefined && rawEmpParam !== '') {
    const tokens = (Array.isArray(rawEmpParam) ? rawEmpParam : [rawEmpParam])
      .flatMap((v) => String(v).split(','))
      .map((s) => s.trim())
      .filter(Boolean);
    const parsed = new Set<number>();
    for (const tok of tokens) {
      const id = Number(tok);
      if (!Number.isInteger(id) || id <= 0) throw new ScopeError(400, 'Некорректный ID сотрудника');
      assertEmployee(u, id);
      parsed.add(id);
    }
    empIds = parsed.size
      ? [...parsed]
      : q.all<{ id: number }>('SELECT id FROM employees WHERE user_id = ? ORDER BY sort_order, name', u).map((r) => r.id);
  } else {
    empIds = q.all<{ id: number }>('SELECT id FROM employees WHERE user_id = ? ORDER BY sort_order, name', u).map((r) => r.id);
  }
  if (!empIds.length) {
    return res.json({ from, to, generatedAt: new Date().toISOString(), employees: [], days: daysIn(from, to), daily: {}, totals: {}, tasks: [] });
  }

  const key = `${u}|${from}|${to}|${projectGroupIds ? projectGroupIds.join(',') : 'all'}|${[...empIds].sort((a, b) => a - b).join(',')}`;
  const now = Date.now();
  for (const [k, v] of cache) if (v.expires < now) cache.delete(k);
  let hit = cache.get(key);
  if (!hit || req.query.refresh) {
    // Вчера и сегодня могут меняться в течение дня (сотрудники доотмечают время) — кешируем ненадолго
    const ttl = to < addDays(todayYmd(), -1) ? 30 * 60e3 : 3 * 60e3;
    hit = { expires: now + ttl, report: buildReport(u, empIds, from, to, projectGroupIds) };
    cache.set(key, hit);
    hit.report.catch(() => cache.delete(key));
  }
  res.json(await hit.report);
});
