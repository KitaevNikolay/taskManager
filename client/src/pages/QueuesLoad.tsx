// Очереди для большой команды: «Нагрузка» (строка на сотрудника).
import { useEffect, useMemo, useState } from 'react';
import {
  DndContext, PointerSensor, closestCenter, useSensor, useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { SortableContext, arrayMove, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { api, type Employee, type Meta, type Task } from '../api';
import { useApp } from '../App';
import { Avatar } from '../components/TaskCard';
import { AbsenceBadge } from '../components/AbsenceBadge';
import { DepartmentDot } from '../components/Departments';
import { PickModal, PlanModal, SortableItem, type Queue } from './Queues';
import { computeQueueStats, groupQueuesByProject, type QueueStatsLike } from './queuesProjects';

// ---------- Показатели сотрудника ----------
export type QueueStats = QueueStatsLike;

export function queueStats(meta: Meta | null, q: Queue, norm: number): QueueStats {
  return computeQueueStats(meta, q.employee, q.tasks, norm);
}

function LoadBar({ stats, norm, totalOpen }: { stats: QueueStats; norm: number; totalOpen?: number }) {
  const pct = Math.min(100, Math.round(stats.load * 100));
  const tone = stats.load > 1 ? 'danger' : stats.load > 0.8 ? 'warn' : 'ok';
  return (
    <div className="load-load-col">
      <div className="loadbar" title={`Открытых задач: ${stats.open} при норме ${norm}`}>
        <div className={`loadbar-fill ${tone}`} style={{ width: `${Math.max(pct, stats.open ? 4 : 0)}%` }} />
        <span className="loadbar-text">{stats.open} / {norm}</span>
      </div>
      {totalOpen !== undefined && (
        <span className="muted load-total-hint" title={`Всего открытых задач у сотрудника во всех проектах: ${totalOpen}`}>
          всего {totalOpen}
        </span>
      )}
    </div>
  );
}

function Flags({ s }: { s: QueueStats }) {
  return (
    <>
      {s.idle && <span className="chip warn" title="Нет задачи в работе">простаивает</span>}
      {s.overloaded && <span className="chip danger" title="Открытых задач больше нормы">перегружен</span>}
      {s.overdue > 0 && <span className="chip danger">просрочено {s.overdue}</span>}
    </>
  );
}

/** Команда сотрудника — поле «Отдел» из карточки Б24. Общая для «Нагрузки» и «Колонок». */
export const teamOf = (e: Employee) => (e.department || '').trim() || 'Без команды';

// ---------- Нагрузка ----------
type Problem = 'idle' | 'overloaded' | 'overdue' | 'absent';
const PROBLEMS: { id: Problem; label: string }[] = [
  { id: 'idle', label: 'Простаивают' },
  { id: 'overloaded', label: 'Перегружены' },
  { id: 'overdue', label: 'С просрочками' },
  { id: 'absent', label: 'Отсутствуют' },
];

type LoadSort = 'order' | 'load' | 'free' | 'name' | 'overdue';

function compareQueueRows(
  a: { employee: Employee; stats: QueueStats },
  b: { employee: Employee; stats: QueueStats },
  sort: LoadSort,
) {
  if (sort === 'load') return b.stats.open - a.stats.open;
  if (sort === 'free') return a.stats.open - b.stats.open;
  if (sort === 'overdue') return b.stats.overdue - a.stats.overdue;
  if (sort === 'name') return a.employee.name.localeCompare(b.employee.name);
  return 0; // порядок из «Колонок» / списка сотрудников
}

export function LoadView({
  queues,
  norm,
  project = null,
  onOpen,
  reload,
  onOpenProjectColumns,
}: {
  queues: Queue[];
  norm: number;
  project?: number | null;
  onOpen: (id: number) => void;
  reload: () => void;
  onOpenProjectColumns?: (groupId: number) => void;
}) {
  const { meta, toast, bump, openTask } = useApp();
  const [search, setSearch] = useState('');
  const [team, setTeam] = useState('');
  const [problems, setProblems] = useState<Set<Problem>>(new Set());
  const [sort, setSort] = useState<LoadSort>('order');
  const [groupByTeam, setGroupByTeam] = useState(true);
  const [grouping, setGrouping] = useState<'team' | 'project'>('team');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [collapsedProjects, setCollapsedProjects] = useState<Set<number>>(new Set());
  const [planFor, setPlanFor] = useState<{ queue: Queue; project: number | null } | null>(null);
  const [pickFor, setPickFor] = useState<Queue | null>(null);

  const rows = useMemo(() => queues.map((q) => ({ q, s: queueStats(meta, q, norm) })), [queues, meta, norm]);
  const teams = useMemo(() => [...new Set(queues.map((q) => teamOf(q.employee)))].sort(), [queues]);
  const byProjectMode = project === null && grouping === 'project';

  const visible = useMemo(
    () =>
      rows.filter(({ q, s }) => {
        if (search && !q.employee.name.toLowerCase().includes(search.toLowerCase())) return false;
        if (team && teamOf(q.employee) !== team) return false;
        for (const p of problems) {
          if (p === 'idle' && !s.idle) return false;
          if (p === 'overloaded' && !s.overloaded) return false;
          if (p === 'overdue' && !s.overdue) return false;
          if (p === 'absent' && !s.absent) return false;
        }
        return true;
      }),
    [rows, search, team, problems],
  );

  const sorted = [...visible].sort((a, b) => compareQueueRows({ employee: a.q.employee, stats: a.s }, { employee: b.q.employee, stats: b.s }, sort));
  const grouped = groupByTeam && teams.length > 1
    ? teams.map((t) => ({ team: t, items: sorted.filter((r) => teamOf(r.q.employee) === t) })).filter((g) => g.items.length)
    : [{ team: '', items: sorted }];

  const projectGroups = useMemo(() => {
    if (!byProjectMode) return [];
    const groups = groupQueuesByProject(meta, visible.map((r) => r.q), norm);
    if (sort === 'order') return groups;
    return groups.map((g) => ({
      ...g,
      rows: [...g.rows].sort((a, b) => compareQueueRows({ employee: a.queue.employee, stats: a.stats }, { employee: b.queue.employee, stats: b.stats }, sort)),
    }));
  }, [byProjectMode, meta, visible, norm, sort]);

  // Сводка по команде
  const total = rows.reduce((a, { s }) => ({ open: a.open + s.open, working: a.working + (s.working.length ? 1 : 0), idle: a.idle + (s.idle ? 1 : 0), overloaded: a.overloaded + (s.overloaded ? 1 : 0), overdue: a.overdue + s.overdue, absent: a.absent + (s.absent ? 1 : 0) }),
    { open: 0, working: 0, idle: 0, overloaded: 0, overdue: 0, absent: 0 });

  const toggle = <T,>(set: Set<T>, v: T) => { const n = new Set(set); n.has(v) ? n.delete(v) : n.add(v); return n; };

  const allRowKeys = byProjectMode
    ? projectGroups.flatMap((g) => g.rows.map((r) => `${g.groupId}:${r.queue.employee.id}`))
    : sorted.map((r) => `team:${r.q.employee.id}`);
  const anyExpanded = allRowKeys.some((k) => expanded.has(k));

  const start = async (t: Task) => {
    try {
      const workStage = t.group_id != null ? meta?.workByGroup[t.group_id] : undefined;
      if (workStage) await api.post(`/tasks/${t.id}/stage`, { stageId: workStage });
      else await api.post(`/tasks/${t.id}/status`, { action: 'start' });
      toast(`#${t.id} взята в работу`, 'ok');
      bump();
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };

  return (
    <>
      <div className="team-summary">
        <span><b>{queues.length}</b> сотрудников</span>
        <span><b>{total.open}</b> открытых задач</span>
        <span><b className="accent-text">{total.working}</b> в работе</span>
        <button className={`chip ${problems.has('idle') ? 'on' : ''} ${total.idle ? 'warn' : 'muted'}`} onClick={() => setProblems(toggle(problems, 'idle'))}>простаивают: {total.idle}</button>
        <button className={`chip ${problems.has('overloaded') ? 'on' : ''} ${total.overloaded ? 'danger' : 'muted'}`} onClick={() => setProblems(toggle(problems, 'overloaded'))}>перегружены: {total.overloaded}</button>
        <button className={`chip ${problems.has('overdue') ? 'on' : ''} ${total.overdue ? 'danger' : 'muted'}`} onClick={() => setProblems(toggle(problems, 'overdue'))}>просрочек: {total.overdue}</button>
        <button className={`chip ${problems.has('absent') ? 'on' : ''} muted`} onClick={() => setProblems(toggle(problems, 'absent'))}>отсутствуют: {total.absent}</button>
      </div>

      <div className="toolbar load-toolbar">
        {project === null && (
          <div className="seg seg-sm" title="Группировка списка нагрузки">
            <button type="button" className={grouping === 'team' ? 'active' : ''} onClick={() => setGrouping('team')}>По командам</button>
            <button type="button" className={grouping === 'project' ? 'active' : ''} onClick={() => setGrouping('project')}>По проектам</button>
          </div>
        )}
        <input className="search" placeholder="Поиск сотрудника" value={search} onChange={(e) => setSearch(e.target.value)} />
        {teams.length > 1 && (
          <select value={team} onChange={(e) => setTeam(e.target.value)}>
            <option value="">Все команды</option>
            {teams.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        )}
        <select value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
          <option value="order">Порядок как в «Колонках»</option>
          <option value="load">Сначала загруженные</option>
          <option value="free">Сначала свободные</option>
          <option value="overdue">Сначала с просрочками</option>
          <option value="name">По имени</option>
        </select>
        {!byProjectMode && teams.length > 1 && (
          <label className="check"><input type="checkbox" checked={groupByTeam} onChange={(e) => setGroupByTeam(e.target.checked)} /> По командам</label>
        )}
        <button className="btn ghost sm" onClick={() => setExpanded(anyExpanded ? new Set() : new Set(allRowKeys))}>
          {anyExpanded ? 'Свернуть все' : 'Развернуть все'}
        </button>
      </div>
      <p className="muted small page-note">
        Команда — поле «Отдел» в карточке сотрудника. Норма загрузки ({norm} задач) меняется в «Кабинете». Строка раскрывается в очередь: порядок задач меняется перетаскиванием.
      </p>

      {byProjectMode ? (
        <>
          {projectGroups.length === 0 && <div className="card muted center">Никого не найдено</div>}
          {projectGroups.map((g) => {
            const collapsed = collapsedProjects.has(g.groupId);
            return (
              <div key={g.groupId} className={`load-group proj-group card ${collapsed ? 'collapsed' : ''}`}>
                <div className="proj-group-head" onClick={() => setCollapsedProjects(toggle(collapsedProjects, g.groupId))}>
                  <span className="load-caret">{collapsed ? '▸' : '▾'}</span>
                  <DepartmentDot color={g.color || 'var(--muted)'} size={10} />
                  <span className="proj-group-name">{g.title}</span>
                  {g.leadName && <span className="chip accent lead-chip" title="Руководитель проекта">РП: {g.leadName}</span>}
                  <div className="proj-group-stats">
                    <span><b>{g.open}</b> открыто</span>
                    <span><b className={g.working ? 'accent-text' : ''}>{g.working}</b> в работе</span>
                    <span><b className={g.overdue ? 'danger-text' : ''}>{g.overdue}</b> просрочено</span>
                    <span><b className={g.idleEmployees ? 'warn-text' : ''}>{g.idleEmployees}</b> простаивают</span>
                  </div>
                  {onOpenProjectColumns && (
                    <button
                      type="button"
                      className="btn ghost xs proj-dist-btn"
                      onClick={(ev) => {
                        ev.stopPropagation();
                        onOpenProjectColumns(g.groupId);
                      }}
                    >
                      Открыть в колонках →
                    </button>
                  )}
                </div>
                {!collapsed && (
                  <div className="load-list">
                    {g.rows.map((row) => {
                      const key = `${g.groupId}:${row.queue.employee.id}`;
                      return (
                        <LoadEmployeeRow
                          key={key}
                          q={row.queue}
                          s={row.stats}
                          norm={norm}
                          totalOpen={row.totalOpen}
                          isProjectLead={g.leadId !== null && g.leadId === row.queue.employee.id}
                          open={expanded.has(key)}
                          onToggle={() => setExpanded(toggle(expanded, key))}
                          onOpenEmp={() => onOpen(row.queue.employee.id)}
                          onOpenTask={openTask}
                          onStart={start}
                          onPick={() => setPickFor(row.queue)}
                          onPlan={() => setPlanFor({ queue: row.queue, project: g.groupId })}
                          projectScope={g.groupId}
                          onChanged={reload}
                        />
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </>
      ) : (
        <>
          {sorted.length === 0 && <div className="card muted center">Никого не найдено</div>}
          {grouped.map((g) => (
            <div key={g.team || 'all'} className="load-group">
              {g.team && <div className="load-group-title">{g.team} <span className="muted">· {g.items.length}</span></div>}
              <div className="load-list card">
                {g.items.map(({ q, s }) => {
                  const key = `team:${q.employee.id}`;
                  return (
                    <LoadEmployeeRow
                      key={q.employee.id}
                      q={q}
                      s={s}
                      norm={norm}
                      totalOpen={project !== null ? (q.employee.open_count ?? s.open) : undefined}
                      open={expanded.has(key)}
                      onToggle={() => setExpanded(toggle(expanded, key))}
                      onOpenEmp={() => onOpen(q.employee.id)}
                      onOpenTask={openTask}
                      onStart={start}
                      onPick={() => setPickFor(q)}
                      onPlan={() => setPlanFor({ queue: q, project })}
                      projectScope={project}
                      onChanged={reload}
                    />
                  );
                })}
              </div>
            </div>
          ))}
        </>
      )}
      {planFor && <PlanModal queue={planFor.queue} project={planFor.project} onClose={() => setPlanFor(null)} />}
      {pickFor && <PickModal queue={pickFor} onClose={() => setPickFor(null)} />}
    </>
  );
}

function LoadEmployeeRow({
  q,
  s,
  norm,
  totalOpen,
  isProjectLead,
  open,
  onToggle,
  onOpenEmp,
  onOpenTask,
  onStart,
  onPick,
  onPlan,
  projectScope,
  onChanged,
}: {
  q: Queue;
  s: QueueStats;
  norm: number;
  totalOpen?: number;
  isProjectLead?: boolean;
  open: boolean;
  onToggle: () => void;
  onOpenEmp: () => void;
  onOpenTask: (id: number) => void;
  onStart: (t: Task) => void;
  onPick: () => void;
  onPlan: () => void;
  projectScope: number | null;
  onChanged: () => void;
}) {
  const e = q.employee;
  const cur = s.working[0];
  return (
    <div className={`load-row ${open ? 'open' : ''} ${s.absent ? 'absent' : ''} ${e.is_buffer ? 'buffer' : ''}`}>
      <div className="load-main" onClick={onToggle}>
        <span className="load-caret">{open ? '▾' : '▸'}</span>
        <Avatar name={e.name} icon={e.photo} size={30} />
        <div className="load-who">
          <div className="emp-name">
            {e.name}
            {isProjectLead && <span className="chip accent lead-chip" title="Руководитель этого проекта">РП</span>}
            {!!e.is_buffer && <span className="chip warn buffer-chip">буфер</span>}
          </div>
          <div className="load-who-sub"><AbsenceBadge employee={e} compact /><span className="muted small">{e.position || ''}</span></div>
        </div>
        <LoadBar stats={s} norm={norm} totalOpen={totalOpen} />
        <div className="load-now">
          {cur ? (
            <button className="link load-task" onClick={(ev) => { ev.stopPropagation(); onOpenTask(cur.id); }} title={cur.title}>
              <span className="dot-work" />#{cur.id} {cur.title}{s.working.length > 1 && <span className="muted"> +{s.working.length - 1}</span>}
            </button>
          ) : s.next && !s.absent ? (
            <span className="load-task muted">
              следующая: <button className="link" onClick={(ev) => { ev.stopPropagation(); onOpenTask(s.next!.id); }}>#{s.next.id} {s.next.title}</button>
              <button className="btn xs primary" onClick={(ev) => { ev.stopPropagation(); void onStart(s.next!); }}>Начать</button>
            </span>
          ) : (
            <span className="muted small">{s.absent ? 'отсутствует' : 'очередь пуста'}</span>
          )}
        </div>
        <div className="load-nums">
          <span title="В работе"><b className="accent-text">{s.working.length}</b> в раб.</span>
          {s.estHours > 0 && <span title="Сумма оценок открытых задач"><b>{s.estHours}</b> ч</span>}
        </div>
        <div className="load-flags"><Flags s={s} /></div>
        <div className="load-actions" onClick={(ev) => ev.stopPropagation()}>
          <button className="btn ghost xs" title="Канбан сотрудника" onClick={onOpenEmp}>Канбан</button>
          <button className="btn ghost xs" title="Назначить задачу из отделов" onClick={onPick}>+ задача</button>
          <button className="btn ghost xs" title="Выстроить очередь цепочкой в Ганте" disabled={!q.tasks.length} onClick={onPlan}>Гант</button>
        </div>
      </div>
      {open && <InlineQueue queue={q} project={projectScope} onChanged={onChanged} />}
    </div>
  );
}

/** Раскрытая очередь сотрудника: перестановка задач */
function InlineQueue({ queue, project, onChanged }: { queue: Queue; project: number | null; onChanged: () => void }) {
  const { toast } = useApp();
  const [tasks, setTasks] = useState(queue.tasks);
  useEffect(() => setTasks(queue.tasks), [queue.tasks]);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const onDragEnd = (e: DragEndEvent) => {
    if (!e.over || e.active.id === e.over.id) return;
    const next = arrayMove(tasks, tasks.findIndex((t) => t.id === e.active.id), tasks.findIndex((t) => t.id === e.over!.id));
    setTasks(next);
    api
      .put(`/queues/${queue.employee.id}${project !== null ? `?project=${project}` : ''}`, { taskIds: next.map((t) => t.id) })
      .then(onChanged)
      .catch((err) => toast(err.message, 'error'));
  };
  if (!tasks.length) return <div className="load-queue muted small">Очередь пуста</div>;
  return (
    <div className="load-queue">
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <SortableContext items={tasks.map((t) => t.id)} strategy={verticalListSortingStrategy}>
          <div className="load-queue-list">
            {tasks.map((t, i) => <SortableItem key={t.id} task={t} index={i} />)}
          </div>
        </SortableContext>
      </DndContext>
    </div>
  );
}

