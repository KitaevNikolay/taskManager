import { useEffect, useMemo, useRef, useState } from 'react';
import { api, fmtYmd, toYmd, type DayoffGrant, type DayoffWorkoff, type Employee } from '../api';

export type ToastFn = (text: string, tone?: 'error' | 'ok' | 'info') => void;

const QUICK_DAYS = [0.5, 1, 2];

function newOpId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function fmtDays(n: number): string {
  const rounded = Math.round(n * 2) / 2 || 0;
  return String(rounded).replace('.', ',');
}

function parseDaysInput(raw: string): number | null {
  const normalized = raw.replace(',', '.').trim();
  if (!normalized) return null;
  const n = Number(normalized);
  if (!Number.isFinite(n) || n < 0.5 || n > 365 || Math.abs(n * 2 - Math.round(n * 2)) >= 1e-9) {
    return null;
  }
  return Math.round(n * 2) / 2;
}

function isYmdStr(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s);
}

function useEscape(onClose: () => void) {
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'Escape') ref.current();
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);
}

function LedgerAvatar({
  name,
  icon,
  portalUrl,
  size = 24,
}: {
  name: string | null;
  icon?: string | null;
  portalUrl?: string;
  size?: number;
}) {
  const initials = (name || '?')
    .split(/\s+/)
    .map((p) => p[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();
  const src = icon ? (icon.startsWith('http') ? icon : (portalUrl || '') + icon) : null;
  return (
    <span className="avatar" style={{ width: size, height: size, fontSize: size * 0.42 }} title={name || ''}>
      {src ? (
        <img
          src={src}
          alt=""
          referrerPolicy="no-referrer"
          onError={(e) => {
            e.currentTarget.style.display = 'none';
          }}
        />
      ) : null}
      <span>{initials}</span>
    </span>
  );
}

export function GrantDayoffModal({
  employees,
  initialEmployeeId,
  onClose,
  onSaved,
  onToast,
}: {
  employees: Employee[];
  initialEmployeeId?: number;
  onClose: () => void;
  onSaved: () => void;
  onToast?: ToastFn;
}) {
  useEscape(onClose);
  const opId = useRef(newOpId());
  const defaultEmpId =
    initialEmployeeId && employees.some((e) => e.id === initialEmployeeId)
      ? initialEmployeeId
      : (employees[0]?.id ?? 0);

  const [empId, setEmpId] = useState<number>(defaultEmpId);
  const [days, setDays] = useState('1');
  const [grantedOn, setGrantedOn] = useState(() => toYmd(new Date().toISOString()));
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!empId && employees.length > 0) setEmpId(employees[0].id);
  }, [empId, employees]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!empId) {
      setError('Выберите сотрудника');
      return;
    }
    const parsedDays = parseDaysInput(days);
    if (parsedDays === null) {
      setError('Укажите количество дней от 0,5 до 365 с шагом 0,5');
      return;
    }
    if (!isYmdStr(grantedOn)) {
      setError('Укажите корректную дату выдачи');
      return;
    }

    setBusy(true);
    setError('');
    try {
      await api.post(`/employees/${empId}/dayoff-grants`, {
        days: parsedDays,
        granted_on: grantedOn,
        comment: comment.trim() || null,
        client_op_id: opId.current,
      });
      onToast?.('Отгул выдан', 'ok');
      onSaved();
      onClose();
    } catch (err: any) {
      const msg = err?.message || 'Не удалось выдать отгул';
      setError(msg);
      onToast?.(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="modal card form dayoff-modal" onSubmit={submit}>
        <div className="row between">
          <h2>Выдать отгул</h2>
          <button type="button" className="btn ghost sm" onClick={onClose} aria-label="Закрыть">
            ✕
          </button>
        </div>

        <label className="field">
          <span>Сотрудник</span>
          <select
            value={empId || ''}
            disabled={employees.length === 0 || busy}
            onChange={(e) => {
              setEmpId(Number(e.target.value));
              setError('');
            }}
          >
            {employees.length === 0 && <option value="">Нет сотрудников</option>}
            {employees.map((emp) => (
              <option key={emp.id} value={emp.id}>
                {emp.name}
              </option>
            ))}
          </select>
        </label>

        <div className="field">
          <span>Дней (шаг 0,5)</span>
          <div className="row wrap">
            <input
              type="number"
              min="0.5"
              max="365"
              step="0.5"
              value={days}
              disabled={busy}
              onChange={(e) => {
                setDays(e.target.value);
                setError('');
              }}
              required
            />
            <div className="dayoff-chips-row">
              {QUICK_DAYS.map((v) => {
                const active = parseDaysInput(days) === v;
                return (
                  <button
                    key={v}
                    type="button"
                    className={`dayoff-chip-btn ${active ? 'active' : ''}`}
                    disabled={busy}
                    onClick={() => {
                      setDays(String(v));
                      setError('');
                    }}
                  >
                    {fmtDays(v)}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <label className="field">
          <span>Дата выдачи</span>
          <input
            type="date"
            value={grantedOn}
            disabled={busy}
            onChange={(e) => {
              setGrantedOn(e.target.value);
              setError('');
            }}
            required
          />
        </label>

        <label className="field">
          <span>Комментарий</span>
          <input
            value={comment}
            maxLength={500}
            disabled={busy}
            onChange={(e) => setComment(e.target.value)}
            placeholder="необязательно (до 500 символов)"
          />
        </label>

        {error && <div className="form-error">{error}</div>}

        <div className="row end">
          <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>
            Отмена
          </button>
          <button type="submit" className="btn primary" disabled={busy || employees.length === 0}>
            {busy ? 'Сохраняю…' : 'Выдать'}
          </button>
        </div>
      </form>
    </div>
  );
}

export function WorkoffModal({
  grant,
  employeeName,
  onClose,
  onSaved,
  onToast,
}: {
  grant: DayoffGrant;
  employeeName: string;
  onClose: () => void;
  onSaved: () => void;
  onToast?: ToastFn;
}) {
  useEscape(onClose);
  const opId = useRef(newOpId());
  const [workedOn, setWorkedOn] = useState(() => toYmd(new Date().toISOString()));
  const [days, setDays] = useState(() => String(grant.remaining));
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!isYmdStr(workedOn)) {
      setError('Укажите корректную дату отработки');
      return;
    }
    const parsedDays = parseDaysInput(days);
    if (parsedDays === null) {
      setError('Укажите количество дней от 0,5 с шагом 0,5');
      return;
    }
    if (parsedDays > grant.remaining + 1e-9) {
      setError(`Нельзя отметить больше остатка к отработке: ${fmtDays(grant.remaining)} дн.`);
      return;
    }

    setBusy(true);
    setError('');
    try {
      await api.post(`/dayoff-grants/${grant.id}/workoffs`, {
        days: parsedDays,
        worked_on: workedOn,
        comment: comment.trim() || null,
        client_op_id: opId.current,
      });
      onToast?.('Отработка отмечена', 'ok');
      onSaved();
      onClose();
    } catch (err: any) {
      const msg = err?.message || 'Не удалось отметить отработку';
      setError(msg);
      onToast?.(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  const parsedCurrent = parseDaysInput(days);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="modal card form dayoff-modal" onSubmit={submit}>
        <div className="row between">
          <h2>Отметить отработку</h2>
          <button type="button" className="btn ghost sm" onClick={onClose} aria-label="Закрыть">
            ✕
          </button>
        </div>

        <div className="dayoff-grant-summary">
          <div>
            <b>{employeeName}</b> · <span className="muted">выдан {fmtYmd(grant.granted_on)}</span>
          </div>
          <div className="muted small">
            Всего: <b style={{ color: 'var(--text)' }}>{fmtDays(grant.days)} дн.</b> · отработано{' '}
            {fmtDays(grant.worked)} · осталось{' '}
            <b style={{ color: 'var(--warn)' }}>{fmtDays(grant.remaining)}</b>
          </div>
          {grant.comment && <div className="small muted">{grant.comment}</div>}
        </div>

        <label className="field">
          <span>Дата отработки</span>
          <input
            type="date"
            value={workedOn}
            disabled={busy}
            onChange={(e) => {
              setWorkedOn(e.target.value);
              setError('');
            }}
            required
          />
        </label>

        <div className="field">
          <span>Отработано дней (шаг 0,5)</span>
          <div className="row wrap">
            <input
              type="number"
              min="0.5"
              max={grant.remaining}
              step="0.5"
              value={days}
              disabled={busy}
              onChange={(e) => {
                setDays(e.target.value);
                setError('');
              }}
              required
            />
            <div className="dayoff-chips-row">
              {grant.remaining > 0.5 && (
                <button
                  type="button"
                  className={`dayoff-chip-btn ${parsedCurrent === 0.5 ? 'active' : ''}`}
                  disabled={busy}
                  onClick={() => {
                    setDays('0.5');
                    setError('');
                  }}
                >
                  0,5
                </button>
              )}
              <button
                type="button"
                className={`dayoff-chip-btn ${parsedCurrent === grant.remaining ? 'active' : ''}`}
                disabled={busy}
                onClick={() => {
                  setDays(String(grant.remaining));
                  setError('');
                }}
              >
                Весь остаток ({fmtDays(grant.remaining)})
              </button>
            </div>
          </div>
        </div>

        <label className="field">
          <span>Комментарий</span>
          <input
            value={comment}
            maxLength={500}
            disabled={busy}
            onChange={(e) => setComment(e.target.value)}
            placeholder="необязательно (до 500 символов)"
          />
        </label>

        {error && <div className="form-error">{error}</div>}

        <div className="row end">
          <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>
            Отмена
          </button>
          <button type="submit" className="btn primary" disabled={busy || grant.remaining <= 0}>
            {busy ? 'Сохраняю…' : 'Сохранить'}
          </button>
        </div>
      </form>
    </div>
  );
}

export function DayoffLedger({
  employees,
  grants,
  onChanged,
  onOpenGrant,
  onToast,
  portalUrl,
}: {
  employees: Employee[];
  grants: DayoffGrant[];
  onChanged: () => void;
  onOpenGrant: (employeeId?: number) => void;
  onToast?: ToastFn;
  portalUrl?: string;
}) {
  const [tab, setTab] = useState<'open' | 'closed'>('open');
  const [empFilter, setEmpFilter] = useState('');
  const [workoffGrantId, setWorkoffGrantId] = useState<number | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const empMap = useMemo(() => new Map(employees.map((e) => [e.id, e])), [employees]);

  const filteredByEmp = useMemo(
    () => (empFilter ? grants.filter((g) => g.employee_id === Number(empFilter)) : grants),
    [grants, empFilter],
  );
  const openGrants = useMemo(() => filteredByEmp.filter((g) => g.status === 'open'), [filteredByEmp]);
  const closedGrants = useMemo(() => filteredByEmp.filter((g) => g.status === 'closed'), [filteredByEmp]);
  const visible = tab === 'open' ? openGrants : closedGrants;

  const activeWorkoffGrant =
    workoffGrantId !== null ? grants.find((g) => g.id === workoffGrantId) ?? null : null;

  const deleteGrant = async (g: DayoffGrant) => {
    const empName = empMap.get(g.employee_id)?.name ?? `#${g.employee_id}`;
    const extra = g.workoffs.length ? '\nСвязанные записи об отработке тоже будут удалены.' : '';
    if (
      !window.confirm(
        `Удалить выдачу отгула для ${empName} от ${fmtYmd(g.granted_on)} (${fmtDays(g.days)} дн.)?${extra}`,
      )
    ) {
      return;
    }
    setBusyKey(`g:${g.id}`);
    try {
      await api.del(`/dayoff-grants/${g.id}`);
      onToast?.('Выдача удалена', 'ok');
      onChanged();
    } catch (err: any) {
      onToast?.(err?.message || 'Не удалось удалить выдачу', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const deleteWorkoff = async (g: DayoffGrant, w: DayoffWorkoff) => {
    const empName = empMap.get(g.employee_id)?.name ?? `#${g.employee_id}`;
    if (
      !window.confirm(
        `Отменить отработку для ${empName} от ${fmtYmd(w.worked_on)} (${fmtDays(w.days)} дн.)?`,
      )
    ) {
      return;
    }
    setBusyKey(`w:${w.id}`);
    try {
      await api.del(`/dayoff-workoffs/${w.id}`);
      onToast?.('Отработка удалена', 'ok');
      onChanged();
    } catch (err: any) {
      onToast?.(err?.message || 'Не удалось удалить отработку', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section className="card dayoff-ledger">
      <div className="dayoff-ledger-head">
        <h2>Отгулы: выдачи и отработка</h2>
        <div className="dayoff-ledger-controls">
          <div className="seg seg-sm" role="group" aria-label="Статус выдач отгулов">
            <button type="button" className={tab === 'open' ? 'active' : ''} onClick={() => setTab('open')}>
              К отработке ({openGrants.length})
            </button>
            <button type="button" className={tab === 'closed' ? 'active' : ''} onClick={() => setTab('closed')}>
              Закрытые ({closedGrants.length})
            </button>
          </div>
          <select
            value={empFilter}
            onChange={(e) => setEmpFilter(e.target.value)}
            aria-label="Фильтр по сотруднику"
          >
            <option value="">Все сотрудники</option>
            {employees.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn sm"
            disabled={!employees.length}
            onClick={() => onOpenGrant(empFilter ? Number(empFilter) : undefined)}
          >
            + Выдать отгул
          </button>
        </div>
      </div>

      {visible.length === 0 ? (
        <div className="dayoff-ledger-empty muted small">
          {tab === 'open'
            ? empFilter
              ? 'У выбранного сотрудника нет неотработанных выдач'
              : 'Нет открытых выдач к отработке'
            : empFilter
              ? 'У выбранного сотрудника нет закрытых выдач'
              : 'Нет закрытых выдач отгулов'}
        </div>
      ) : (
        <div className="dayoff-ledger-list">
          {visible.map((g) => {
            const emp = empMap.get(g.employee_id);
            const empName = emp?.name ?? `#${g.employee_id}`;
            const grantBusy = busyKey === `g:${g.id}`;
            return (
              <div key={g.id} className={`dayoff-grant ${g.status === 'closed' ? 'closed' : ''}`}>
                <div className="dayoff-grant-top">
                  <div className="dayoff-grant-main">
                    <div className="dayoff-grant-who">
                      <LedgerAvatar name={empName} icon={emp?.photo} portalUrl={portalUrl} size={24} />
                      <b>{empName}</b>
                      <span className="muted small">выдан {fmtYmd(g.granted_on)}</span>
                      <span className={`chip ${g.status === 'open' ? 'warn' : 'ok'}`}>
                        {g.status === 'open' ? `осталось ${fmtDays(g.remaining)} дн.` : 'отработано'}
                      </span>
                    </div>
                    <div className="dayoff-grant-meta muted">
                      {g.status === 'open' ? (
                        <span>
                          {fmtDays(g.days)} дн. · отработано {fmtDays(g.worked)} · осталось {fmtDays(g.remaining)}
                        </span>
                      ) : (
                        <span>{fmtDays(g.days)} дн. · отработано полностью</span>
                      )}
                    </div>
                    {g.comment && <div className="dayoff-grant-comment">{g.comment}</div>}
                  </div>
                  <div className="dayoff-grant-actions">
                    {g.status === 'open' && (
                      <button
                        type="button"
                        className="btn primary sm"
                        disabled={busyKey !== null}
                        onClick={() => setWorkoffGrantId(g.id)}
                      >
                        Отметить отработку
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn ghost sm danger"
                      disabled={busyKey !== null}
                      onClick={() => deleteGrant(g)}
                    >
                      {grantBusy ? 'Удаляю…' : 'Удалить'}
                    </button>
                  </div>
                </div>

                {g.workoffs.length > 0 && (
                  <div className="dayoff-workoffs">
                    {g.workoffs.map((w) => (
                      <div key={w.id} className="dayoff-workoff">
                        <span>{fmtYmd(w.worked_on)}</span>
                        <b>{fmtDays(w.days)} дн.</b>
                        {w.comment && <span className="dayoff-workoff-comment">{w.comment}</span>}
                        <button
                          type="button"
                          className="btn ghost xs danger dayoff-workoff-del"
                          disabled={busyKey !== null}
                          title="Удалить отработку"
                          aria-label={`Удалить отработку от ${fmtYmd(w.worked_on)}`}
                          onClick={() => deleteWorkoff(g, w)}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {activeWorkoffGrant && (
        <WorkoffModal
          grant={activeWorkoffGrant}
          employeeName={empMap.get(activeWorkoffGrant.employee_id)?.name ?? `#${activeWorkoffGrant.employee_id}`}
          onClose={() => setWorkoffGrantId(null)}
          onSaved={() => {
            setWorkoffGrantId(null);
            onChanged();
          }}
          onToast={onToast}
        />
      )}
    </section>
  );
}
