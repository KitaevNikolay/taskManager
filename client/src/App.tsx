import { Suspense, createContext, lazy, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, relTime, type Alert, type Employee, type Meta } from './api';
import { DashboardPage } from './pages/Dashboard';
import { EmployeesPage } from './pages/Employees';
import { QueuesPage } from './pages/Queues';
import { GanttPage } from './pages/Gantt';
import { AlertsPage } from './pages/Alerts';
import { SettingsPage } from './pages/Settings';
import { AbsencesPage } from './pages/Absences';
import { ActivityPage } from './pages/Activity';
import { AttentionPage } from './pages/Attention';
// Заметки тянут редактор (TipTap) — грузим отдельным чанком
const NotesPage = lazy(() => import('./pages/Notes').then((m) => ({ default: m.NotesPage })));
import { TaskDrawer } from './components/TaskDrawer';
import { QuickNoteModal } from './components/QuickNoteModal';
import { currentSubscription, showLocal } from './push';
import { applyTheme, type ThemePref } from './theme';
import { LoginScreen, ResetScreen, SetupScreen, type AuthStatus } from './components/Auth';

type User = NonNullable<AuthStatus['user']>;

interface Ctx {
  user: User;
  isAdmin: boolean;
  meta: Meta | null;
  reloadMeta: () => void;
  employees: Employee[];
  reloadEmployees: () => void;
  /** Растёт при каждом изменении задач — страницы перезапрашивают данные */
  version: number;
  bump: () => void;
  /** Растёт при фоновом обновлении снимков дашборда (SSE) */
  dashboardVersion: number;
  openTask: (id: number) => void;
  openQuickNote: () => void;
  toast: (text: string, tone?: 'error' | 'ok' | 'info') => void;
  unread: number;
  refreshUnread: () => void;
  warnHours: number;
  /** Этот браузер подписан на Web Push */
  pushActive: boolean;
  refreshPush: () => void;
}
const AppCtx = createContext<Ctx>(null!);
export const useApp = () => useContext(AppCtx);

type NavId = 'dashboard' | 'queues' | 'activity' | 'absences' | 'attention' | 'notes' | 'employees' | 'settings';

function NavIcon({ id }: { id: NavId }) {
  const p = { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
  switch (id) {
    case 'dashboard':
      return <svg {...p}><rect x="3" y="3" width="8" height="9" rx="1.5" /><rect x="13" y="3" width="8" height="5" rx="1.5" /><rect x="13" y="10" width="8" height="11" rx="1.5" /><rect x="3" y="14" width="8" height="7" rx="1.5" /></svg>;
    case 'queues':
      return <svg {...p}><rect x="3" y="4" width="5" height="16" rx="1.2" /><rect x="10" y="4" width="5" height="11" rx="1.2" /><rect x="17" y="4" width="4" height="14" rx="1.2" /></svg>;
    case 'activity':
      return <svg {...p}><path d="M3 12h4l3-7 4 14 3-7h4" /></svg>;
    case 'absences':
      return <svg {...p}><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M16 3v4M8 3v4M3 10h18" /></svg>;
    case 'attention':
      return <svg {...p}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>;
    case 'notes':
      return <svg {...p}><path d="M5 4h11l3 3v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z" /><path d="M8 10h8M8 14h8M8 18h5" /></svg>;
    case 'employees':
      return <svg {...p}><circle cx="9" cy="8" r="3.5" /><path d="M3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5" /><circle cx="17" cy="9" r="2.5" /><path d="M16.5 14.5c2.2.3 4.5 1.8 4.5 5.5" /></svg>;
    case 'settings':
      return <svg {...p}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3h.1a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8v.1a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z" /></svg>;
  }
}

const NAV_PAGES: { id: NavId; title: string; el: () => ReactNode }[] = [
  { id: 'dashboard', title: 'Дашборд', el: DashboardPage },
  { id: 'queues', title: 'Очереди', el: QueuesPage },
  { id: 'activity', title: 'Активность', el: ActivityPage },
  { id: 'absences', title: 'Отсутствия', el: AbsencesPage },
  { id: 'attention', title: 'Без движения', el: AttentionPage },
  { id: 'notes', title: 'Заметки', el: () => <NotesPage /> },
  { id: 'employees', title: 'Сотрудники', el: EmployeesPage },
  { id: 'settings', title: 'Кабинет', el: SettingsPage },
];

// Скрытые маршруты (убраны из верхнего меню, но доступны по прямой ссылке / из уведомлений)
const HIDDEN_PAGES: Record<string, () => ReactNode> = {
  alerts: AlertsPage,
  gantt: () => <GanttPage />,
};

function useHashRoute() {
  const read = () => {
    const raw = window.location.hash.replace(/^#\/?/, '');
    const [path, qs] = raw.split('?');
    // Старый раздел «Канбан» перенаправляем в «Очереди» (сохраняя ?employee=X)
    if (path === 'kanban') {
      const p = new URLSearchParams(qs || '');
      const emp = p.get('employee');
      const target = emp ? `#/queues?employee=${encodeURIComponent(emp)}` : '#/queues';
      window.history.replaceState(null, '', target);
      return 'queues';
    }
    return path || 'dashboard';
  };
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const h = () => setRoute(read());
    window.addEventListener('hashchange', h);
    return () => window.removeEventListener('hashchange', h);
  }, []);
  return route;
}

export function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [isReset, setIsReset] = useState(() => window.location.hash.startsWith('#/reset'));
  const load = useCallback(() => void api.get<AuthStatus>('/auth/status').then(setStatus).catch(() => setStatus({ user: null, needsSetup: false, mailConfigured: false })), []);
  useEffect(() => {
    load();
    const onUnauth = () => setStatus((s) => (s ? { ...s, user: null } : s));
    const onHash = () => setIsReset(window.location.hash.startsWith('#/reset'));
    window.addEventListener('unauthorized', onUnauth);
    window.addEventListener('hashchange', onHash);
    return () => {
      window.removeEventListener('unauthorized', onUnauth);
      window.removeEventListener('hashchange', onHash);
    };
  }, [load]);
  if (!status) return null;
  if (isReset) return <ResetScreen onDone={() => { setIsReset(false); load(); }} />;
  if (status.needsSetup) return <SetupScreen onDone={load} />;
  if (!status.user) return <LoginScreen status={status} onDone={load} />;
  return <Shell user={status.user} />;
}

interface Toast { id: number; text: string; tone: string }

function Shell({ user }: { user: User }) {
  const route = useHashRoute();
  const [meta, setMeta] = useState<Meta | null>(null);
  const reloadMeta = useCallback(() => void api.get<Meta>('/meta').then(setMeta), []);
  // Тема из профиля пользователя важнее запомненной в браузере
  useEffect(() => applyTheme(user.theme), [user.theme]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [version, setVersion] = useState(0);
  const [dashboardVersion, setDashboardVersion] = useState(0);
  const [taskId, setTaskId] = useState<number | null>(null);
  const [quickNoteOpen, setQuickNoteOpen] = useState(false);
  const openQuickNote = useCallback(() => setQuickNoteOpen(true), []);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [unread, setUnread] = useState(0);
  const [warnHours, setWarnHours] = useState(24);
  const toastId = useRef(0);
  const [pushActive, setPushActive] = useState(false);
  const pushRef = useRef(false);
  const refreshPush = useCallback(() => void currentSubscription().then((s) => { pushRef.current = !!s; setPushActive(!!s); }), []);

  const reloadEmployees = useCallback(() => void api.get<Employee[]>('/employees').then(setEmployees), []);
  const refreshUnread = useCallback(() => void api.get<{ unread: number }>('/alerts/count').then((r) => setUnread(r.unread)), []);
  const toast = useCallback((text: string, tone: string = 'info') => {
    const id = ++toastId.current;
    setToasts((t) => [...t, { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === 'error' ? 8000 : 5000);
  }, []);
  const bump = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    reloadMeta();
    api.get<any>('/settings').then((s) => setWarnHours(s.deadlineWarnHours));
    reloadEmployees();
    refreshUnread();
    refreshPush();
  }, [reloadMeta, reloadEmployees, refreshUnread, refreshPush]);

  // Клик по оповещению: service worker просит открыть задачу; при открытии новой вкладки — ?task=ID
  useEffect(() => {
    const fromUrl = Number(new URLSearchParams(location.search).get('task'));
    if (fromUrl) {
      setTaskId(fromUrl);
      history.replaceState(null, '', location.pathname + location.hash);
    }
    const onMsg = (e: MessageEvent) => {
      if (e.data?.type !== 'open') return;
      if (e.data.taskId) setTaskId(e.data.taskId);
      else location.hash = e.data.url ? e.data.url.replace(/^\/?/, '').replace(/^#?/, '#') : '#/alerts';
    };
    navigator.serviceWorker?.addEventListener('message', onMsg);
    return () => navigator.serviceWorker?.removeEventListener('message', onMsg);
  }, []);

  // Алерты, пришедшие пачкой (например, после добавления отдела), показываем одним уведомлением
  const alertBuf = useRef<(Alert & { notify?: boolean })[]>([]);
  const alertTimer = useRef<number | null>(null);
  const queueAlertToast = useCallback((a: Alert) => {
    alertBuf.current.push(a);
    if (alertTimer.current) return;
    alertTimer.current = window.setTimeout(() => {
      const batch = alertBuf.current;
      alertBuf.current = [];
      alertTimer.current = null;
      if (batch.length <= 3) {
        for (const x of batch) {
          toast(x.title, 'info');
          // Подписанный браузер получит Web Push от сервера — здесь не дублируем
          if (!pushRef.current) void showLocal(x.title, x.message || '', `alert-${x.id}`, x.task_id, x.note_id ? `/#/notes?note=${x.note_id}` : undefined);
        }
      } else {
        toast(`Новых алертов: ${batch.length}`, 'info');
        if (!pushRef.current) void showLocal(`Новых алертов: ${batch.length}`, batch.slice(0, 3).map((x) => '• ' + x.title).join('\n'), 'alert-batch', null, '/#/alerts');
      }
    }, 1500);
  }, [toast]);

  // Живые обновления через SSE
  useEffect(() => {
    const es = new EventSource('/api/events');
    es.onmessage = (m) => {
      const e = JSON.parse(m.data);
      if (e.type === 'tasks') {
        bump();
        reloadEmployees();
      } else if (e.type === 'sync') {
        setMeta((mt) => (mt ? { ...mt, sync: e.status } : mt));
      } else if (e.type === 'dashboard') {
        setDashboardVersion((v) => v + 1);
      } else if (e.type === 'alert') {
        const a = e.alert as Alert & { notify?: boolean };
        refreshUnread();
        if (a.notify) queueAlertToast(a);
      }
    };
    return () => es.close();
  }, [bump, reloadEmployees, refreshUnread, queueAlertToast]);

  // Число непрочитанных алертов во вкладке браузера
  useEffect(() => {
    document.title = unread > 0 ? `(${unread > 99 ? '99+' : unread}) Стасик` : 'Стасик';
  }, [unread]);

  // Горячая клавиша Alt+N — быстрая заметка с любой страницы
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyN') {
        e.preventDefault();
        setQuickNoteOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const ctx = useMemo<Ctx>(
    () => ({ user, isAdmin: user.role === 'admin', meta, reloadMeta, employees, reloadEmployees, version, bump, dashboardVersion, openTask: setTaskId, openQuickNote, toast, unread, refreshUnread, warnHours, pushActive, refreshPush }),
    [user, meta, reloadMeta, employees, reloadEmployees, version, bump, dashboardVersion, openQuickNote, toast, unread, refreshUnread, warnHours, pushActive, refreshPush],
  );
  const Page = NAV_PAGES.find((p) => p.id === route)?.el || HIDDEN_PAGES[route] || NAV_PAGES[0].el;
  const knownRoute = NAV_PAGES.some((x) => x.id === route) || route in HIDDEN_PAGES;

  return (
    <AppCtx.Provider value={ctx}>
      <div className="shell">
        <header className="topbar">
          <a className="brand" href="#/dashboard" title="На дашборд">
            <img src="/favicon.svg" alt="" width={28} height={28} />
            <span>Стасик</span>
          </a>
          <nav>
            {NAV_PAGES.map((p) => (
              <a
                key={p.id}
                href={`#/${p.id}`}
                className={route === p.id || (!knownRoute && p.id === 'dashboard') ? 'active' : ''}
              >
                <NavIcon id={p.id} />
                <span>{p.title}</span>
              </a>
            ))}
          </nav>
          <div className="topbar-right">
            <button
              type="button"
              className="btn sm quick-note-btn"
              title="Быстрая заметка в «Быстрые заметки» (Alt+N)"
              onClick={openQuickNote}
            >
              ⚡ Быстрая заметка
            </button>
            <SyncIndicator />
            <a className={`btn ghost sm notify-link ${pushActive ? 'on' : ''}`} href="#/settings?notify" title={pushActive ? 'Оповещения в браузере включены' : 'Включить оповещения в браузере'}>
              {pushActive ? '🔔' : '🔕'}
            </a>
            <ThemeToggle initial={user.theme} />
            <a className="topbar-user" href="#/settings" title={`${user.login}${user.email ? ' · ' + user.email : ''} — личный кабинет`}>
              {user.name || user.login}
              {user.role === 'admin' && <span className="chip accent role-chip">админ</span>}
            </a>
            <button className="btn ghost sm" onClick={() => api.post('/auth/logout').then(() => location.reload())}>
              Выйти
            </button>
          </div>
        </header>
        <main className="content">
          <Suspense fallback={<div className="muted">Загрузка…</div>}>
            <Page />
          </Suspense>
        </main>
        {taskId !== null && <TaskDrawer taskId={taskId} onClose={() => setTaskId(null)} />}
        {quickNoteOpen && <QuickNoteModal onClose={() => setQuickNoteOpen(false)} />}
        <div className="toasts">
          {toasts.map((t) => (
            <div key={t.id} className={`toast ${t.tone}`}>{t.text}</div>
          ))}
        </div>
      </div>
    </AppCtx.Provider>
  );
}

const THEMES: { id: ThemePref; icon: string; title: string }[] = [
  { id: 'auto', icon: '◐', title: 'Тема: как в системе' },
  { id: 'light', icon: '☀', title: 'Тема: светлая' },
  { id: 'dark', icon: '☾', title: 'Тема: тёмная' },
];

/** Переключатель темы: авто → светлая → тёмная. Выбор сохраняется в профиле. */
function ThemeToggle({ initial }: { initial: ThemePref }) {
  const [theme, setTheme] = useState<ThemePref>(initial);
  const cur = THEMES.find((t) => t.id === theme) || THEMES[0];
  const next = () => {
    const n = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length].id;
    setTheme(n);
    applyTheme(n);
    void api.put('/me/theme', { theme: n }).catch(() => null);
  };
  return (
    <button className="btn ghost sm theme-toggle" onClick={next} title={`${cur.title} (нажмите, чтобы сменить)`} aria-label={cur.title}>
      {cur.icon}
    </button>
  );
}

function SyncIndicator() {
  const { meta, toast, bump } = useApp();
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 30000);
    return () => clearInterval(t);
  }, []);
  const s = meta?.sync;
  if (!s) return null;
  return (
    <button
      className={`sync ${s.lastError ? 'err' : ''}`}
      title={s.lastError || 'Синхронизировать сейчас'}
      onClick={async () => {
        try {
          await api.post('/sync', { full: true });
          bump();
          toast('Синхронизация завершена', 'ok');
        } catch (e: any) {
          toast(e.message, 'error');
        }
      }}
    >
      <span className={`dot ${s.running ? 'pulse' : ''}`} />
      {s.running ? 'Синхронизация…' : s.lastError ? 'Ошибка синхр.' : s.lastSyncAt ? `Синхр. ${relTime(s.lastSyncAt)}` : '—'}
    </button>
  );
}
