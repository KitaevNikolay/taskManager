import { toYmd, type ActCounters, type ActTask, type ActivityReport, type Department } from '../api';

export interface ProjectActivityGroup {
  key: string;
  groupId: number | null;
  title: string;
  color: string | null;
  leadId: number | null;
  leadName: string | null;
  tasks: ActTask[];
  seconds: number;
  entries: number;
  status: number;
  stage: number;
  other: number;
  perEmp: Record<number, ActCounters>;
}

export interface ResolvedTaskProject {
  key: string;
  groupId: number | null;
  title: string;
  color: string | null;
  leadId: number | null;
  leadName: string | null;
}

const zeroCounters = (): ActCounters => ({ seconds: 0, entries: 0, status: 0, stage: 0, other: 0 });

/** Стабильный ключ проекта для задачи активности: `g:<id>`, `name:<имя>` или `'none'`. */
export function projectKeyOf(t: Pick<ActTask, 'groupId' | 'group'>): string {
  if (t.groupId != null && t.groupId > 0) return `g:${t.groupId}`;
  const name = t.group?.trim();
  return name ? `name:${name}` : 'none';
}

/** Определяет проект задачи, цвет отдела и руководителя проекта по `meta.departments`. */
export function resolveTaskProject(
  t: Pick<ActTask, 'groupId' | 'group'>,
  departments: Department[],
): ResolvedTaskProject {
  const key = projectKeyOf(t);
  if (key === 'none') {
    return { key: 'none', groupId: null, title: 'Без проекта', color: null, leadId: null, leadName: null };
  }
  const groupId = t.groupId != null && t.groupId > 0 ? t.groupId : null;
  if (groupId !== null) {
    const dept = departments.find((d) => d.group_id === groupId);
    if (dept) {
      return {
        key,
        groupId,
        title: dept.title,
        color: dept.color || null,
        leadId: dept.lead_id ?? null,
        leadName: dept.lead_name ?? null,
      };
    }
    return {
      key,
      groupId,
      title: t.group?.trim() || `Группа #${groupId}`,
      color: null,
      leadId: null,
      leadName: null,
    };
  }
  return {
    key,
    groupId: null,
    title: t.group!.trim(),
    color: null,
    leadId: null,
    leadName: null,
  };
}

/**
 * Агрегирует задачи активности по проектам без двойного учёта времени многопользовательских задач.
 * Именованные проекты сортируются по времени DESC, задачам DESC, названию ASC; «Без проекта» всегда в конце.
 */
export function groupActivityByProject(tasks: ActTask[], departments: Department[]): ProjectActivityGroup[] {
  const groups = new Map<string, ProjectActivityGroup>();

  for (const t of tasks) {
    const info = resolveTaskProject(t, departments);
    let g = groups.get(info.key);
    if (!g) {
      g = {
        key: info.key,
        groupId: info.groupId,
        title: info.title,
        color: info.color,
        leadId: info.leadId,
        leadName: info.leadName,
        tasks: [],
        seconds: 0,
        entries: 0,
        status: 0,
        stage: 0,
        other: 0,
        perEmp: {},
      };
      groups.set(info.key, g);
    } else if (g.groupId !== null && g.color === null && g.title === `Группа #${g.groupId}` && t.group?.trim()) {
      g.title = t.group.trim();
    }

    g.tasks.push(t);
    g.seconds += t.seconds;
    for (const [empKey, c] of Object.entries(t.perEmp)) {
      const empId = Number(empKey);
      const pe = (g.perEmp[empId] ||= zeroCounters());
      pe.seconds += c.seconds;
      pe.entries += c.entries;
      pe.status += c.status;
      pe.stage += c.stage;
      pe.other += c.other;
      g.entries += c.entries;
      g.status += c.status;
      g.stage += c.stage;
      g.other += c.other;
    }
  }

  return [...groups.values()].sort((a, b) => {
    if (a.key === 'none' && b.key !== 'none') return 1;
    if (b.key === 'none' && a.key !== 'none') return -1;
    return b.seconds - a.seconds || b.tasks.length - a.tasks.length || a.title.localeCompare(b.title, 'ru');
  });
}

/** Фильтрует задачи по ключу или списку ключей проекта (`'all'` / `[]` — без фильтрации). */
export function filterTasksByProject(tasks: ActTask[], projectKeys: string | string[]): ActTask[] {
  if (Array.isArray(projectKeys)) {
    if (!projectKeys.length || projectKeys.includes('all')) return tasks;
    const set = new Set(projectKeys);
    return tasks.filter((t) => set.has(projectKeyOf(t)));
  }
  if (!projectKeys || projectKeys === 'all') return tasks;
  return tasks.filter((t) => projectKeyOf(t) === projectKeys);
}

/**
 * Пересчитывает срез `ActivityReport` для выбранного проекта (или нескольких проектов) по событиям отфильтрованных задач
 * (даты учёта времени определяются по Europe/Moscow, как на сервере).
 */
export function projectReportView(report: ActivityReport, projectKeys: string | string[]): ActivityReport {
  if (Array.isArray(projectKeys) ? (!projectKeys.length || projectKeys.includes('all')) : (!projectKeys || projectKeys === 'all')) {
    return report;
  }
  const tasks = filterTasksByProject(report.tasks, projectKeys);
  const totals: ActivityReport['totals'] = {};
  for (const id of report.employees) totals[id] = { ...zeroCounters(), tasks: 0 };
  const daily: ActivityReport['daily'] = {};

  for (const t of tasks) {
    const seen = new Set<number>();
    for (const ev of t.events) {
      const s = totals[ev.emp];
      if (!s) continue;
      seen.add(ev.emp);
      if (ev.kind === 'time') {
        const sec = ev.seconds || 0;
        s.seconds += sec;
        s.entries++;
        const day = toYmd(ev.at);
        if (day) {
          const d = (daily[ev.emp] ||= {});
          d[day] = (d[day] || 0) + sec;
        }
      } else if (ev.kind === 'status') {
        s.status++;
      } else if (ev.kind === 'stage') {
        s.stage++;
      } else {
        s.other++;
      }
    }
    for (const emp of seen) totals[emp].tasks++;
  }

  return { ...report, tasks, totals, daily };
}

/**
 * Палитра различимых цветов для графиков активности без ограничения в 8 слотов:
 * 24 подобранных контрастных оттенка (читаются в светлой и тёмной темах), далее — золотой угол HSL.
 */
const EMPLOYEE_PALETTE = [
  '#3b82f6', '#ef6c35', '#10b981', '#eab308', '#ec4899', '#8b5cf6', '#06b6d4', '#ef4444',
  '#84cc16', '#f97316', '#14b8a6', '#a855f7', '#0ea5e9', '#f43f5e', '#22c55e', '#d946ef',
  '#6366f1', '#f59e0b', '#2dd4bf', '#fb7185', '#38bdf8', '#a3e635', '#c084fc', '#fb923c',
];

export function employeeColor(index: number): string {
  const safe = index >= 0 ? index : 0;
  if (safe < EMPLOYEE_PALETTE.length) return EMPLOYEE_PALETTE[safe];
  const hue = Math.round((safe * 137.508) % 360);
  const sat = safe % 2 === 0 ? 68 : 58;
  const light = safe % 3 === 0 ? 54 : safe % 3 === 1 ? 62 : 46;
  return `hsl(${hue}, ${sat}%, ${light}%)`;
}
