import { deadlineState, taskState, type Department, type Employee, type Meta, type Task } from '../api';

export interface QueueStatsLike {
  open: number;
  working: Task[];
  next: Task | null;
  overdue: number;
  estHours: number;
  absent: boolean;
  idle: boolean;
  overloaded: boolean;
  load: number; // доля от нормы, 1 = норма
}

export interface ProjectQueueEmployeeRow {
  queue: { employee: Employee; tasks: Task[] };
  stats: QueueStatsLike;
  totalOpen: number;
}

export interface ProjectQueueGroup {
  groupId: number;
  title: string;
  color: string | null;
  leadId: number | null;
  leadName: string | null;
  open: number;
  working: number;
  overdue: number;
  idleEmployees: number;
  rows: ProjectQueueEmployeeRow[];
}

/** Расчёт показателей очереди сотрудника (общий для общего вида и проектного среза). */
export function computeQueueStats(meta: Meta | null, employee: Employee, tasks: Task[], norm: number): QueueStatsLike {
  const working = tasks.filter((t) => taskState(meta, t).working);
  const next = tasks.find((t) => {
    const s = taskState(meta, t);
    return !s.working && !s.paused && t.status !== 4;
  }) || null;
  const absent = !!employee.absence_now;
  const open = tasks.length;
  return {
    open,
    working,
    next,
    overdue: tasks.filter((t) => deadlineState(t) === 'overdue').length,
    estHours: Math.round(tasks.reduce((s, t) => s + (t.time_estimate || 0), 0) / 3600),
    absent,
    idle: !absent && working.length === 0,
    overloaded: open > norm,
    load: norm > 0 ? open / norm : 0,
  };
}

const normalizeGroupId = (groupId: number | null | undefined) => (groupId && groupId > 0 ? groupId : 0);

function buildProjectGroup(
  groupId: number,
  title: string,
  color: string | null,
  leadId: number | null,
  leadName: string | null,
  rows: ProjectQueueEmployeeRow[],
): ProjectQueueGroup {
  let open = 0;
  let working = 0;
  let overdue = 0;
  let idleEmployees = 0;
  for (const r of rows) {
    open += r.stats.open;
    working += r.stats.working.length;
    overdue += r.stats.overdue;
    if (r.stats.idle) idleEmployees++;
  }
  return { groupId, title, color, leadId, leadName, open, working, overdue, idleEmployees, rows };
}

/** Группировка очередей сотрудников по проектам: подключённые отделы → прочие группы Б24 → «Без проекта». */
export function groupQueuesByProject(
  meta: Meta | null,
  queues: { employee: Employee; tasks: Task[] }[],
  norm: number,
): ProjectQueueGroup[] {
  const departments = [...(meta?.departments || [])].sort(
    (a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.id - b.id,
  );
  const deptByGroup = new Map<number, Department>();
  for (const d of departments) {
    if (!deptByGroup.has(d.group_id)) deptByGroup.set(d.group_id, d);
  }

  const rowsByGroup = new Map<number, ProjectQueueEmployeeRow[]>();
  const unknownTitles = new Map<number, string>();

  for (const q of queues) {
    const totalOpen = q.tasks.length;
    if (!totalOpen) continue;
    const tasksByGroup = new Map<number, Task[]>();
    for (const t of q.tasks) {
      const gid = normalizeGroupId(t.group_id);
      let bucket = tasksByGroup.get(gid);
      if (!bucket) {
        bucket = [];
        tasksByGroup.set(gid, bucket);
      }
      bucket.push(t);
      if (gid > 0 && !deptByGroup.has(gid) && !unknownTitles.has(gid) && t.group_name?.trim()) {
        unknownTitles.set(gid, t.group_name.trim());
      }
    }

    for (const [gid, tasks] of tasksByGroup) {
      const stats = computeQueueStats(meta, q.employee, tasks, norm);
      let rows = rowsByGroup.get(gid);
      if (!rows) {
        rows = [];
        rowsByGroup.set(gid, rows);
      }
      rows.push({ queue: { employee: q.employee, tasks }, stats, totalOpen });
    }
  }

  const groups: ProjectQueueGroup[] = [];
  const emitted = new Set<number>();

  for (const d of departments) {
    if (emitted.has(d.group_id)) continue;
    const rows = rowsByGroup.get(d.group_id);
    if (!rows?.length) continue;
    emitted.add(d.group_id);
    groups.push(buildProjectGroup(d.group_id, d.title, d.color, d.lead_id ?? null, d.lead_name ?? null, rows));
  }

  const unknownIds = [...rowsByGroup.keys()]
    .filter((gid) => gid > 0 && !emitted.has(gid))
    .map((gid) => ({ gid, title: unknownTitles.get(gid) || `Группа #${gid}` }))
    .sort((a, b) => a.title.localeCompare(b.title, 'ru') || a.gid - b.gid);

  for (const { gid, title } of unknownIds) {
    groups.push(buildProjectGroup(gid, title, null, null, null, rowsByGroup.get(gid)!));
  }

  const noProjectRows = rowsByGroup.get(0);
  if (noProjectRows?.length) {
    groups.push(buildProjectGroup(0, 'Без проекта', null, null, null, noProjectRows));
  }

  return groups;
}
