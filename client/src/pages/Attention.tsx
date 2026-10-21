import { useEffect, useMemo, useState } from 'react';
import { api, fmtDateTime, type RemindState, type Task } from '../api';
import { useApp } from '../App';
import { remindLabel } from '../components/Remind';

interface Item { task: Pick<Task, 'id' | 'title' | 'status' | 'responsible_id' | 'responsible_name' | 'deadline' | 'check_from'> & { mode: 'auto' | 'off' | null }; state: RemindState }

const ACTION: RemindState['status'][] = ['due', 'escalate', 'escalated'];
const IDLE: RemindState['status'][] = [...ACTION, 'waiting', 'absent'];
const FILTERS = [
  { id: 'action', label: 'Нужно действие', test: (i: Item) => ACTION.includes(i.state.status) || (i.state.status === 'waiting' && i.state.sent > 0) },
  { id: 'idle', label: 'Без движения', test: (i: Item) => IDLE.includes(i.state.status) && i.state.idle > 0 },
  { id: 'later', label: 'Проверка отложена', test: (i: Item) => i.state.status === 'later' },
  { id: 'off', label: 'Не напоминать', test: (i: Item) => i.state.status === 'off' },
] as const;

/** Задачи сотрудников, по которым нет движения: напоминания, эскалации, отложенные проверки */
export function AttentionPage() {
  const { employees, version, openTask, toast, bump } = useApp();
  const [data, setData] = useState<{ enabled: boolean; items: Item[] } | null>(null);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['id']>('action');
  const [employeeId, setEmployeeId] = useState('');

  const load = () => api.get<{ enabled: boolean; items: Item[] }>('/remind/tasks').then(setData).catch((e) => toast(e.message, 'error'));
  useEffect(() => void load(), [version]); // eslint-disable-line

  const counts = useMemo(() => Object.fromEntries(FILTERS.map((f) => [f.id, data?.items.filter(f.test).length ?? 0])), [data]);
  const list = useMemo(() => {
    const f = FILTERS.find((x) => x.id === filter)!;
    return (data?.items || [])
      .filter((i) => f.test(i) && (!employeeId || i.task.responsible_id === Number(employeeId)))
      .sort((a, b) => b.state.idle - a.state.idle || b.state.sent - a.state.sent);
  }, [data, filter, employeeId]);

  const put = async (id: number, body: { mode?: string; checkFrom?: string | null }) => {
    try {
      await api.put(`/tasks/${id}/remind`, body);
      bump();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  if (!data) return null;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Без движения</h1>
        <div className="toolbar">
          <div className="seg">
            {FILTERS.map((f) => (
              <button key={f.id} className={filter === f.id ? 'active' : ''} onClick={() => setFilter(f.id)}>
                {f.label} {counts[f.id] > 0 && <span className="muted">{counts[f.id]}</span>}
              </button>
            ))}
          </div>
          <select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
            <option value="">Все сотрудники</option>
            {employees.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
          <a className="btn ghost sm" href="#/settings?remind">⚙ Настройки напоминаний</a>
        </div>
      </div>

      {!data.enabled && (
        <div className="card muted small attention-note">
          Отправка напоминаний в Б24 выключена — ниже показано, что и когда ушло бы. Включить: <a href="#/settings?remind">Кабинет → Напоминания в задачах</a>.
        </div>
      )}

      <div className="card table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Задача</th><th>Ответственный</th><th title="Рабочих дней без движения (без выходных и отсутствий)">Без движения</th>
              <th title="Напоминаний с начала простоя">Напом.</th><th>Дальше</th><th title="До этой даты движение не проверяется">Проверять с</th><th />
            </tr>
          </thead>
          <tbody>
            {list.length === 0 && <tr><td colSpan={7} className="muted center">Нет задач</td></tr>}
            {list.map(({ task: t, state: st }) => {
              const label = remindLabel(st, data.enabled);
              return (
                <tr key={t.id}>
                  <td><button className="link" onClick={() => openTask(t.id)}>#{t.id} {t.title}</button></td>
                  <td>{t.responsible_name || '—'}</td>
                  <td title={st.since ? `Последнее движение или начало отсчёта: ${fmtDateTime(st.since)}` : ''}>{st.idle} дн.</td>
                  <td>{st.sent || <span className="muted">—</span>}</td>
                  <td><span className={`chip ${label.tone}`}>{label.text}</span></td>
                  <td>
                    <input type="date" value={t.check_from || ''} onChange={(e) => put(t.id, { checkFrom: e.target.value || null })} />
                  </td>
                  <td className="actions">
                    {t.mode === 'off'
                      ? <button className="btn ghost sm" onClick={() => put(t.id, { mode: 'auto' })}>Напоминать</button>
                      : <button className="btn ghost sm" onClick={() => put(t.id, { mode: 'off' })} title="Не напоминать по этой задаче">Не напоминать</button>}
                    <button className="btn sm" onClick={() => openTask(t.id)}>Открыть</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
