import { useState } from 'react';
import { api, type Employee } from '../api';
import { useApp } from '../App';
import { Avatar } from '../components/TaskCard';
import { AbsenceBadge } from '../components/AbsenceBadge';
import { DepartmentDot } from '../components/Departments';
import { GrantDayoffModal, fmtDays } from '../components/DayoffLedger';

const EMPTY = { id: '', name: '', department: '', email: '', position: '', photo: '', is_buffer: false, lead_department_ids: [] as number[] };
type Form = typeof EMPTY;

export function EmployeesPage() {
  const { employees, meta, reloadEmployees, reloadMeta, toast } = useApp();
  const [form, setForm] = useState<Form>(EMPTY);
  const [editing, setEditing] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState('');
  const [grantEmpId, setGrantEmpId] = useState<number | null>(null);

  const set = (k: Exclude<keyof Form, 'is_buffer' | 'lead_department_ids'>) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });

  const fill = async () => {
    if (!form.id) return toast('Введите ID сотрудника в Битрикс24', 'error');
    setBusy(true);
    setHint('');
    try {
      const u = await api.get<any>(`/bitrix/user/${form.id}`);
      setForm({
        ...form,
        name: u.name || form.name,
        position: u.position || form.position,
        email: u.email || form.email,
        department: u.department || form.department,
        photo: u.photo || form.photo,
      });
      if (u.hint) setHint(u.hint);
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const payload = {
        name: form.name,
        department: form.department,
        email: form.email,
        position: form.position,
        photo: form.photo || null,
        is_buffer: form.is_buffer,
        lead_department_ids: form.lead_department_ids,
      };
      if (editing) await api.put(`/employees/${editing}`, payload);
      else await api.post('/employees', { ...payload, id: Number(form.id) });
      toast(editing ? 'Сохранено' : 'Сотрудник добавлен, подтягиваю его задачи…', 'ok');
      setForm(EMPTY);
      setEditing(null);
      setHint('');
      reloadEmployees();
      reloadMeta();
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const edit = (e: Employee) => {
    setEditing(e.id);
    setHint('');
    setForm({
      id: String(e.id),
      name: e.name,
      department: e.department || '',
      email: e.email || '',
      position: e.position || '',
      photo: e.photo || '',
      is_buffer: !!e.is_buffer,
      lead_department_ids: e.lead_departments?.map((d) => d.id) || [],
    });
  };

  const remove = async (e: Employee) => {
    if (!window.confirm(`Удалить ${e.name} из списка? Задачи в Битрикс24 не изменятся.`)) return;
    await api.del(`/employees/${e.id}`);
    if (editing === e.id) {
      setEditing(null);
      setForm(EMPTY);
      setHint('');
    }
    reloadEmployees();
    reloadMeta();
  };

  return (
    <div className="page page-wide">
      <div className="page-head">
        <h1>Сотрудники</h1>
        <span className="muted">{employees.length} чел. · порядок меняется перетаскиванием колонок в «Очередях»</span>
      </div>

      <div className="split">
        <form className="card form" onSubmit={save}>
          <h3>{editing ? `Редактирование #${editing}` : 'Новый сотрудник'}</h3>
          <label className="field">
            <span>ID в Битрикс24</span>
            <div className="row">
              <input value={form.id} disabled={!!editing} onChange={(e) => setForm({ ...form, id: e.target.value.replace(/\D/g, '') })} placeholder="например, 227" />
              <button type="button" className="btn" onClick={fill} disabled={busy || !form.id}>Заполнить из Б24</button>
            </div>
          </label>
          {hint && <div className="form-hint">{hint}</div>}
          <label className="field"><span>ФИО</span><input value={form.name} onChange={set('name')} required /></label>
          <label className="field"><span>Отдел</span><input value={form.department} onChange={set('department')} /></label>
          <label className="field"><span>Почта</span><input type="email" value={form.email} onChange={set('email')} /></label>
          <label className="field"><span>Должность</span><input value={form.position} onChange={set('position')} /></label>
          {editing && (() => {
            const d = employees.find((x) => x.id === editing)?.dayoff;
            return (
              <div className="field">
                <span>Отгулы</span>
                <div className="dayoff-summary">
                  {d ? (
                    <small className={d.left < 0 ? 'danger-text' : 'muted'}>
                      Доступно {fmtDays(d.left)} · выдано {fmtDays(d.granted)}, исп. {fmtDays(d.used)}{d.to_work ? ` · к отработке ${fmtDays(d.to_work)}` : ''}
                    </small>
                  ) : (
                    <small className="muted">Нет данных по отгулам</small>
                  )}
                  <a className="small" href="#/absences">Управление отгулами →</a>
                </div>
              </div>
            );
          })()}
          {meta && meta.departments.length > 0 && (
            <div className="field">
              <span>Руководитель проектов</span>
              <div className="lead-dep-list">
                {meta.departments.map((d) => {
                  const checked = form.lead_department_ids.includes(d.id);
                  const otherLead = d.lead_id && d.lead_id !== editing ? d.lead_name : null;
                  return (
                    <label key={d.id} className="check lead-dep-opt">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(ev) => {
                          const on = ev.target.checked;
                          setForm((f) => ({
                            ...f,
                            lead_department_ids: on
                              ? [...f.lead_department_ids, d.id]
                              : f.lead_department_ids.filter((id) => id !== d.id),
                          }));
                        }}
                      />
                      <DepartmentDot color={d.color} size={9} />
                      <span>{d.title}</span>
                      {otherLead && <span className="muted small">(сейчас: {otherLead})</span>}
                    </label>
                  );
                })}
              </div>
            </div>
          )}
          <label className="check">
            <input type="checkbox" checked={form.is_buffer} onChange={(e) => setForm({ ...form, is_buffer: e.target.checked })} />
            Буфер — на него сначала ставятся задачи, затем распределяются
          </label>
          <div className="row">
            <button className="btn primary" disabled={busy}>{editing ? 'Сохранить' : 'Добавить'}</button>
            {editing && <button type="button" className="btn ghost" onClick={() => { setEditing(null); setForm(EMPTY); setHint(''); }}>Отмена</button>}
          </div>
        </form>

        <div className="card table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Сотрудник</th><th>ID</th><th>Отдел</th><th>Должность</th><th>Почта</th>
                <th title="Открытые / в работе / просрочено">Задачи</th><th title="Доступно (выдано − использовано) и к отработке">Отгулы</th><th />
              </tr>
            </thead>
            <tbody>
              {employees.length === 0 && (
                <tr><td colSpan={8} className="muted center">Добавьте сотрудников отдела — по ним строятся очереди, алерты и фильтры</td></tr>
              )}
              {employees.map((e) => (
                <tr key={e.id}>
                  <td>
                    <span className="who who-wrap">
                      <Avatar name={e.name} icon={e.photo} size={26} /> {e.name}
                      {!!e.is_buffer && <span className="chip warn buffer-chip">буфер</span>}
                      <AbsenceBadge employee={e} />
                      {e.lead_departments?.map((d) => (
                        <span key={d.id} className="chip lead-chip" title={`Руководитель проекта «${d.title}»`}>
                          <DepartmentDot color={d.color} size={8} /> РП: {d.title}
                        </span>
                      ))}
                      {!!e.notes_count && <a className="chip muted" href={`#/notes?link=employee:${e.id}`} title="Заметки, где упомянут сотрудник">📝 {e.notes_count}</a>}
                    </span>
                  </td>
                  <td className="muted">{e.id}</td>
                  <td>{e.department || <span className="muted">—</span>}</td>
                  <td>{e.position || <span className="muted">—</span>}</td>
                  <td>{e.email || <span className="muted">—</span>}</td>
                  <td>
                    <span className="nums">
                      {e.open_count ?? 0} / <span className="accent-text">{e.in_progress_count ?? 0}</span>
                      {!!e.overdue_count && <> / <span className="danger-text">{e.overdue_count}</span></>}
                    </span>
                  </td>
                  <td>
                    {(() => {
                      const d = e.dayoff || { granted: 0, used: 0, left: 0, to_work: 0, open_grants: 0, legacy_granted: 0 };
                      return (
                        <span className="dayoff-cell">
                          <span
                            className="dayoff-balance"
                            title={`Выдано ${fmtDays(d.granted)}, использовано ${fmtDays(d.used)}, доступно ${fmtDays(d.left)}${d.to_work > 0 ? `, к отработке ${fmtDays(d.to_work)}` : ''}`}
                          >
                            <span className="muted small">дост.</span>{' '}
                            <b className={d.left < 0 ? 'danger-text' : ''}>{fmtDays(d.left)}</b>
                          </span>
                          {d.to_work > 0 && (
                            <span className="chip warn" title={`Нужно отработать: ${fmtDays(d.to_work)} дн.`}>
                              отработать {fmtDays(d.to_work)}
                            </span>
                          )}
                          <button
                            type="button"
                            className="btn ghost xs"
                            onClick={() => setGrantEmpId(e.id)}
                            title="Выдать отгул"
                          >
                            + Выдать
                          </button>
                        </span>
                      );
                    })()}
                  </td>
                  <td className="actions">
                    <a className="btn ghost sm" href={`#/queues?employee=${e.id}`}>Задачи</a>
                    <a className="btn ghost sm" href={`#/activity?employee=${e.id}`} title="Учтённое время и изменения задач за период">Активность</a>
                    <button className="btn ghost sm" onClick={() => edit(e)}>Изменить</button>
                    <button className="btn ghost sm danger" onClick={() => remove(e)}>Удалить</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {grantEmpId !== null && (
        <GrantDayoffModal
          employees={employees}
          initialEmployeeId={grantEmpId}
          onClose={() => setGrantEmpId(null)}
          onSaved={() => {
            setGrantEmpId(null);
            reloadEmployees();
          }}
          onToast={toast}
        />
      )}
    </div>
  );
}
