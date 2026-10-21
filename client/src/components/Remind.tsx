// Напоминания в задачах Б24: метка на карточке, блок в карточке задачи, настройки в кабинете.
import { useEffect, useState } from 'react';
import { addDays, api, fmtDateTime, fmtYmd, fmtYmdShort, toYmd, type RemindSettings, type RemindState, type Task } from '../api';
import { useApp } from '../App';

export const todayYmd = () => toYmd(new Date().toISOString());
const nextMonth = (ymd: string) => {
  const [y, m] = ymd.split('-').map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
};
/** Текст комментария без BB-кодов упоминаний */
const plain = (s: string) => s.replace(/\[USER=\d+\]([^[]*)\[\/USER\]/gi, '$1');

/** Состояние напоминаний одной строкой */
export function remindLabel(st: RemindState, enabled: boolean): { text: string; tone: string } {
  const step = (n: RemindState['next']) => (n?.action === 'escalate' ? 'Эскалация' : `Напоминание №${n?.num}`);
  switch (st.status) {
    case 'off': return { text: 'Не напоминать', tone: 'muted' };
    case 'closed': return { text: 'Задача закрыта', tone: 'muted' };
    case 'review': return { text: 'Ждёт контроля — не напоминаем', tone: 'muted' };
    case 'paused': return { text: 'Отложена или на паузе — не напоминаем', tone: 'muted' };
    case 'absent': return { text: 'Ответственный отсутствует — ждём выхода', tone: 'muted' };
    case 'later': return { text: `Проверка с ${fmtYmd(toYmd(st.since))}, ${step(st.next).toLowerCase()} — ${fmtYmd(st.next!.on)}`, tone: 'muted' };
    case 'waiting': return { text: st.next ? `${step(st.next)} — ${fmtYmd(st.next.on)}` : '—', tone: '' };
    case 'due': return { text: `${step(st.next)} — ${enabled ? 'сегодня' : 'ушло бы сегодня'}`, tone: 'warn' };
    case 'escalate': return { text: 'Эскалация — сегодня', tone: 'danger' };
    case 'escalated': return { text: 'Нет ответа — передано руководителю', tone: 'danger' };
  }
}

/** Метка на карточке: проверка отложена или сколько напоминаний без ответа */
export function RemindChip({ task }: { task: Task }) {
  if (task.status === 5 || task.status === 7) return null;
  if (task.check_from && task.check_from > todayYmd()) {
    return <span className="chip muted" title={`Движение по задаче проверяется с ${fmtYmd(task.check_from)}`}>⏸ с {fmtYmdShort(task.check_from)}</span>;
  }
  if (task.remind_count) {
    return <span className="chip warn" title={`Напоминаний в Б24 без ответа: ${task.remind_count}`}>⏰ {task.remind_count}</span>;
  }
  return null;
}

interface Info {
  mode: 'auto' | 'off';
  checkFrom: string | null;
  state: RemindState;
  enabled: boolean;
  draft: string;
  log: { id: number; kind: string; text: string; sent_at: string; user_name: string | null; answered: boolean }[];
}

/** Блок «Напоминания» в карточке задачи */
export function TaskRemind({ taskId, onChange }: { taskId: number; onChange: () => void }) {
  const { toast, version } = useApp();
  const [info, setInfo] = useState<Info | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api.get<Info>(`/tasks/${taskId}/remind`).then(setInfo).catch(() => setInfo(null));
  useEffect(() => { void load(); }, [taskId, version]); // eslint-disable-line
  if (!info) return null;

  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    try {
      await fn();
      if (ok) toast(ok, 'ok');
      await load();
      onChange();
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const put = (body: { mode?: string; checkFrom?: string | null }) => run(() => api.put(`/tasks/${taskId}/remind`, body));
  const send = () => run(() => api.post(`/tasks/${taskId}/remind`, { text }), 'Напоминание отправлено в задачу').then(() => setText(null));
  const today = todayYmd();
  const label = remindLabel(info.state, info.enabled);

  return (
    <section className="remind">
      <div className="row between">
        <h3>Напоминания в Б24</h3>
        {text === null && info.state.status !== 'closed' && (
          <button className="btn sm" disabled={busy} onClick={() => setText(plain(info.draft).replace(/^[^,]*,\s*/, ''))}>Напомнить сейчас</button>
        )}
      </div>
      <div className="kv">
        <div className="k">Режим</div>
        <div className="v">
          <div className="seg seg-sm">
            <button className={info.mode === 'auto' ? 'active' : ''} disabled={busy} onClick={() => put({ mode: 'auto' })}>⏰ Авто</button>
            <button className={info.mode === 'off' ? 'active' : ''} disabled={busy} onClick={() => put({ mode: 'off' })}>Не напоминать</button>
          </div>
        </div>

        <div className="k" title="До этой даты движение не проверяется, отсчёт простоя начинается с неё">Проверять с</div>
        <div className="v row wrap">
          <input type="date" value={info.checkFrom || ''} min={today} disabled={busy} onChange={(e) => put({ checkFrom: e.target.value || null })} />
          {info.checkFrom ? (
            <button className="btn ghost xs" disabled={busy} title="Проверять сразу" onClick={() => put({ checkFrom: null })}>✕</button>
          ) : (
            <>
              <button className="btn ghost xs" disabled={busy} onClick={() => put({ checkFrom: addDays(today, 7) })}>через неделю</button>
              <button className="btn ghost xs" disabled={busy} onClick={() => put({ checkFrom: nextMonth(today) })}>со след. месяца</button>
            </>
          )}
        </div>

        <div className="k">Без движения</div>
        <div className="v">
          {info.state.since ? <>{info.state.idle} раб. дн. <span className="muted small">(отсчёт с {fmtDateTime(info.state.since)})</span></> : '—'}
        </div>

        <div className="k">Дальше</div>
        <div className="v">
          <span className={`chip ${label.tone}`}>{label.text}</span>
          {!info.enabled && <a className="muted small" href="#/settings?remind"> · отправка выключена</a>}
        </div>
      </div>

      {text !== null && (
        <div className="remind-compose">
          <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} autoFocus />
          <div className="muted small">Уйдёт комментарием в чат задачи с упоминанием ответственного.</div>
          <div className="row">
            <button className="btn primary sm" disabled={busy || !text.trim()} onClick={send}>Отправить</button>
            <button className="btn ghost sm" disabled={busy} onClick={() => setText(null)}>Отмена</button>
          </div>
        </div>
      )}

      {info.log.map((r) => (
        <div key={r.id} className="alert-mini">
          <span className={`chip ${r.answered ? 'ok' : 'warn'}`}>{r.answered ? 'есть движение' : 'без ответа'}</span>
          <span className="muted small">{fmtDateTime(r.sent_at)} · {r.kind === 'manual' ? `вручную${r.user_name ? ', ' + r.user_name : ''}` : 'авто'}</span>
          <div className="pre small">{plain(r.text)}</div>
        </div>
      ))}
    </section>
  );
}

/** Настройки напоминаний в кабинете */
export function RemindSettingsCard() {
  const { toast } = useApp();
  const [s, setS] = useState<RemindSettings | null>(null);
  useEffect(() => void api.get<RemindSettings>('/remind/settings').then(setS), []);
  useEffect(() => {
    if (s && location.hash.includes('?remind')) document.getElementById('remind')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [!!s]); // eslint-disable-line
  if (!s) return null;

  const save = async (patch: Partial<RemindSettings>) => {
    try {
      setS(await api.put<RemindSettings>('/remind/settings', { ...s, ...patch }));
      toast('Настройки напоминаний сохранены', 'ok');
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };
  const num = (key: 'firstDays' | 'repeatDays' | 'maxReminders' | 'sendHour', label: string, hint: string, min: number, max: number) => (
    <label className="field">
      <span>{label}</span>
      <input type="number" min={min} max={max} value={s[key]} onChange={(e) => setS({ ...s, [key]: Number(e.target.value) })} />
      {hint && <small className="muted">{hint}</small>}
    </label>
  );

  return (
    <form id="remind" className="card form" onSubmit={(e) => { e.preventDefault(); void save({}); }}>
      <h3>Напоминания в задачах</h3>
      <p className="muted small">
        Если по задаче вашего сотрудника нет движения, Стасик пишет комментарий в чат задачи в Б24 и упоминает ответственного.
        Без ответа — повторяет, затем присылает вам алерт «Нет ответа на напоминания». Любое движение по задаче начинает отсчёт заново.
        Выходные и отсутствия сотрудника не считаются; задачи на контроле, отложенные и на паузе пропускаются.
      </p>
      <label className="check">
        <input type="checkbox" checked={s.enabled} onChange={(e) => void save({ enabled: e.target.checked })} />
        Отправлять напоминания в Б24
      </label>
      {!s.enabled && <small className="muted">Пока выключено, на странице «Без движения» видно, что и когда ушло бы.</small>}
      {num('firstDays', 'Первое напоминание через, раб. дней без движения', '', 1, 30)}
      {num('repeatDays', 'Повтор и эскалация через, раб. дней', 'Сколько ждать ответа после каждого напоминания', 1, 30)}
      {num('maxReminders', 'Напоминаний до эскалации', '', 1, 5)}
      {num('sendHour', 'Отправлять с, час (МСК)', 'Напоминания уходят в рабочие дни с этого часа до 19:00', 7, 18)}
      <label className="field">
        <span>Текст первого напоминания</span>
        <textarea rows={3} value={s.firstText} onChange={(e) => setS({ ...s, firstText: e.target.value })} />
      </label>
      <label className="field">
        <span>Текст повторного напоминания</span>
        <textarea rows={3} value={s.repeatText} onChange={(e) => setS({ ...s, repeatText: e.target.value })} />
        <small className="muted">Перед текстом ставится упоминание ответственного. Подстановки: {'{days}'} — рабочих дней без движения, {'{deadline}'} — крайний срок.</small>
      </label>
      <button className="btn primary">Сохранить</button>
      {s.status.lastError && <small className="danger-text">Последняя ошибка отправки: {s.status.lastError}</small>}
    </form>
  );
}
