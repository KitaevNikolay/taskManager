import type { Employee, Task } from '../api';

export interface PendingTaskPatch {
  patch: Partial<Task>;
  seq: number;
}

/**
 * Топ-N наиболее часто просматриваемых сотрудников для правой панели канбана.
 * Активный сотрудник (activeId) всегда присутствует в результате, при этом длина <= limit.
 */
export function topKanbanEmployees(employees: Employee[], activeId: number | null, limit = 10): Employee[] {
  const sorted = [...employees].sort((a, b) => {
    const dv = (b.kanban_views ?? 0) - (a.kanban_views ?? 0);
    if (dv !== 0) return dv;
    const dt = (b.kanban_last_viewed_at || '').localeCompare(a.kanban_last_viewed_at || '');
    if (dt !== 0) return dt;
    if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order;
    return a.name.localeCompare(b.name, 'ru');
  });
  if (sorted.length <= limit) return sorted;
  const top = sorted.slice(0, limit);
  if (activeId != null && !top.some((e) => e.id === activeId)) {
    const active = sorted.find((e) => e.id === activeId);
    if (active) return [...top.slice(0, limit - 1), active];
  }
  return top;
}

/**
 * Накладывает ещё не подтверждённые сервером оптимистичные изменения на свежий список задач,
 * чтобы фоновые обновления/SSE не возвращали перетаскиваемые карточки обратно.
 */
export function applyPendingPatches(tasks: Task[], pending: Map<number, PendingTaskPatch>): Task[] {
  if (pending.size === 0) return tasks;
  return tasks.map((t) => {
    const entry = pending.get(t.id);
    return entry ? { ...t, ...entry.patch } : t;
  });
}
