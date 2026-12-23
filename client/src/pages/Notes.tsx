import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DndContext, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, arrayMove, horizontalListSortingStrategy, rectSortingStrategy, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { api, fmtYmd, relTime, toYmd } from '../api';
import { useApp } from '../App';
import { RichEditor, safeHtml } from '../components/RichEditor';
import { mentionFromEvent, mentionHtml, type MentionKind } from '../components/mentions';
import { NotesGraph } from '../components/NotesGraph';
import { TaskSliceDrawer } from '../components/TaskSliceDrawer';
import {
  checklistProgress,
  extractBitrixTaskUrls,
  htmlToPlainText,
  replaceBitrixTaskUrlWithMention,
  toggleCheckboxInHtml,
} from './notesHelpers';

interface Tab { id: number; title: string; color: string | null; open_count: number; total_count: number }
interface Note {
  id: number;
  tab_id: number;
  tab_title?: string;
  title: string | null;
  content: string;
  content_text: string;
  color: string | null;
  pinned: boolean;
  done: boolean;
  remind_on: string | null;
  updated_at: string;
  /** Отрывок с совпадением при поиске: \u0001…\u0002 — границы совпадения */
  snippet?: string;
}
interface Link { kind: MentionKind; id: number }
type NotesMode = 'split' | 'cards' | 'graph';

export const NOTE_COLORS: { id: string | null; label: string }[] = [
  { id: null, label: 'Без цвета' },
  { id: 'yellow', label: 'Жёлтый' },
  { id: 'green', label: 'Зелёный' },
  { id: 'blue', label: 'Синий' },
  { id: 'red', label: 'Красный' },
  { id: 'purple', label: 'Фиолетовый' },
];

const hashParams = () => new URLSearchParams(window.location.hash.split('?')[1] || '');
const parseLink = (s: string | null): Link | null => {
  const m = (s || '').match(/^(task|employee|note):(\d+)$/);
  return m ? { kind: m[1] as MentionKind, id: Number(m[2]) } : null;
};
const noteLabel = (n: Pick<Note, 'id' | 'title' | 'content_text'>) =>
  n.title || (n.content_text || '').split('\n').map((s) => s.trim()).find(Boolean)?.slice(0, 60) || `Заметка ${n.id}`;
const escHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const snippetHtml = (s: string) => escHtml(s).replace(/\u0001/g, '<mark>').replace(/\u0002/g, '</mark>');

function TrashIcon({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 6h18" />
      <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6M14 11v6" />
    </svg>
  );
}

const savedMode = (): NotesMode => {
  try {
    const m = localStorage.getItem('notes-mode');
    return m === 'graph' || m === 'cards' || m === 'split' ? m : 'split';
  } catch {
    return 'split';
  }
};

export function NotesPage() {
  const { toast, version, openTask, openQuickNote, employees } = useApp();
  const [tabs, setTabs] = useState<Tab[] | null>(null);
  const [tabId, setTabId] = useState<number | null>(() => Number(hashParams().get('tab')) || null);
  const [link, setLink] = useState<Link | null>(() => parseLink(hashParams().get('link')));
  const [remindersOnly, setRemindersOnly] = useState(false);
  const [remCount, setRemCount] = useState<{ total: number; overdue: number }>({ total: 0, overdue: 0 });
  const [linkLabel, setLinkLabel] = useState('');
  const [mode, setMode] = useState<NotesMode>(savedMode);
  const [notes, setNotes] = useState<Note[]>([]);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [showDone, setShowDone] = useState(false);
  /** В режиме 'split' — открытая заметка в правой панели; в 'cards'/'graph' — в модалке */
  const [editing, setEditing] = useState<Partial<Note> | null>(null);
  const editingRef = useRef<Partial<Note> | null>(editing);
  editingRef.current = editing;
  /** Счётчик сессий редактора: меняется только при смене заметки, а не когда новая заметка получает id после автосохранения */
  const [editorSessionKey, setEditorSessionKey] = useState(0);
  const selectEditing = useCallback((next: Partial<Note> | null, forceNewSession = false) => {
    const prev = editingRef.current;
    const sameExisting = !forceNewSession && prev?.id != null && next?.id != null && prev.id === next.id;
    editingRef.current = next;
    setEditing(next);
    if (!sameExisting) setEditorSessionKey((k) => k + 1);
  }, []);
  const [quickText, setQuickText] = useState('');
  const [newTab, setNewTab] = useState<string | null>(null);
  const [tabEdit, setTabEdit] = useState<Tab | null>(null);
  const [vaultOpen, setVaultOpen] = useState(false);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  // Debounce полнотекстового поиска (250 мс)
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput), 250);
    return () => clearTimeout(t);
  }, [searchInput]);

  const loadRemindersCount = useCallback(
    () => api.get<{ total: number; overdue: number }>('/notes/reminders/count').then(setRemCount).catch(() => null),
    [],
  );

  const loadTabs = useCallback(() => api.get<Tab[]>('/notes/tabs').then((t) => {
    setTabs(t);
    setTabId((cur) => (cur && t.some((x) => x.id === cur) ? cur : t[0]?.id ?? null));
    return t;
  }).catch((e) => { toast(e.message, 'error'); return [] as Tab[]; }), [toast]);

  const loadNotes = useCallback(() => {
    if (search.trim()) return api.get<Note[]>(`/notes?q=${encodeURIComponent(search.trim())}`).then(setNotes);
    if (remindersOnly) return api.get<Note[]>('/notes?reminders=1').then(setNotes);
    if (link) return api.get<Note[]>(`/notes?link=${link.kind}:${link.id}`).then(setNotes);
    if (!tabId) return Promise.resolve(setNotes([]));
    return api.get<Note[]>(`/notes?tab=${tabId}`).then(setNotes);
  }, [search, remindersOnly, tabId, link]);

  useEffect(() => void loadTabs(), [loadTabs, version]);
  useEffect(() => void loadRemindersCount(), [loadRemindersCount, version]);
  useEffect(() => void loadNotes()?.catch((e: any) => toast(e.message, 'error')), [loadNotes, version, toast]);

  const openNote = useCallback((id: number) => {
    api.get<Note>(`/notes/${id}`).then((n) => {
      selectEditing(n);
      if (n.tab_id) setTabId(n.tab_id);
    }).catch((e) => toast(e.message, 'error'));
  }, [selectEditing, toast]);

  /** Новая заметка; если табов нет — создаём первый */
  const startNew = useCallback(async (content = '') => {
    let tab = tabId;
    if (!tab) tab = (await loadTabs())[0]?.id ?? null;
    if (!tab) {
      try {
        tab = (await api.post<Tab>('/notes/tabs', { title: 'Заметки' })).id;
        await loadTabs();
        setTabId(tab);
      } catch (e: any) {
        return toast(e.message, 'error');
      }
    }
    selectEditing({ tab_id: tab, content, content_text: htmlToPlainText(content), title: '', color: null, pinned: false, done: false, remind_on: null }, true);
  }, [tabId, loadTabs, selectEditing, toast]);

  // Ссылки на страницу: #/notes?note=ID, ?link=task:ID, ?new=task:ID&label=…
  const startNewRef = useRef(startNew);
  startNewRef.current = startNew;
  useEffect(() => {
    const read = () => {
      const p = hashParams();
      const id = Number(p.get('note'));
      if (id) openNote(id);
      const l = parseLink(p.get('link'));
      if (l) { setSearchInput(''); setSearch(''); setRemindersOnly(false); setLink(l); }
      const n = parseLink(p.get('new'));
      if (n) void startNewRef.current(`<p>${mentionHtml(n.kind, n.id, p.get('label') || '')} </p>`);
      if (id || n) {
        ['note', 'new', 'label'].forEach((k) => p.delete(k));
        window.history.replaceState(null, '', `#/notes${p.size ? '?' + p : ''}`);
      }
    };
    read();
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, [openNote]);

  // Адрес отражает текущий таб или фильтр по связи
  useEffect(() => {
    const q = link ? `link=${link.kind}:${link.id}` : tabId ? `tab=${tabId}` : '';
    window.history.replaceState(null, '', `#/notes${q ? '?' + q : ''}`);
  }, [tabId, link]);

  // Подпись фильтра по связи
  useEffect(() => {
    if (!link) return setLinkLabel('');
    if (link.kind === 'employee') return setLinkLabel(employees.find((e) => e.id === link.id)?.name || `сотрудник #${link.id}`);
    if (link.kind === 'note') {
      api.get<Note>(`/notes/${link.id}`).then((n) => setLinkLabel(`«${noteLabel(n)}»`)).catch(() => setLinkLabel(`заметка #${link.id}`));
      return;
    }
    setLinkLabel(`задача #${link.id}`);
    api.get<{ id: number; label: string }[]>(`/notes/suggest?kind=task&q=${link.id}`)
      .then((r) => { const t = r.find((x) => x.id === link.id); if (t) setLinkLabel(`задача #${t.id} «${t.label}»`); })
      .catch(() => null);
  }, [link, employees]);

  const refresh = useCallback(() => {
    void loadTabs();
    void loadNotes();
    void loadRemindersCount();
  }, [loadTabs, loadNotes, loadRemindersCount]);

  const addTab = async () => {
    const title = (newTab || '').trim();
    if (!title) return setNewTab(null);
    try {
      const t = await api.post<Tab>('/notes/tabs', { title });
      setNewTab(null);
      await loadTabs();
      setTabId(t.id);
      setLink(null);
      setRemindersOnly(false);
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const openDaily = async () => {
    try {
      const n = await api.post<Note>('/notes/daily');
      await loadTabs();
      setSearchInput('');
      setSearch('');
      setLink(null);
      setRemindersOnly(false);
      setTabId(n.tab_id);
      if (mode === 'graph') switchMode('split');
      selectEditing(n);
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const openCallpad = async () => {
    try {
      const n = await api.post<Note>('/notes/callpad');
      await loadTabs();
      setSearchInput('');
      setSearch('');
      setLink(null);
      setRemindersOnly(false);
      setTabId(n.tab_id);
      switchMode('split');
      selectEditing(n);
      void loadNotes();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const switchMode = (m: NotesMode) => {
    setMode(m);
    try {
      localStorage.setItem('notes-mode', m);
    } catch {
      /* приватный режим */
    }
  };

  /** Клик по упоминанию в карточке или графе */
  const followLink = useCallback((l: Link) => {
    if (l.kind === 'task') return openTask(l.id);
    if (l.kind === 'note') return openNote(l.id);
    setSearchInput('');
    setSearch('');
    setRemindersOnly(false);
    if (mode === 'graph') switchMode('split');
    setLink(l);
  }, [openTask, openNote, mode]);

  const onTabDrag = (e: DragEndEvent) => {
    if (!tabs || !e.over || e.active.id === e.over.id) return;
    const next = arrayMove(tabs, tabs.findIndex((t) => t.id === e.active.id), tabs.findIndex((t) => t.id === e.over!.id));
    setTabs(next);
    api.put('/notes/tabs-order', { ids: next.map((t) => t.id) }).catch((err) => toast(err.message, 'error'));
  };

  const visible = useMemo(() => notes.filter((n) => showDone || !n.done), [notes, showDone]);
  const doneCount = useMemo(() => notes.filter((n) => n.done).length, [notes]);
  const filtered = !!search.trim() || !!link || remindersOnly;

  // В режиме «База знаний» автоматически открываем первую заметку таба, если ничего не выбрано или переключили таб/фильтр
  useEffect(() => {
    if (mode !== 'split') return;
    if (editing && !editing.id) return; // создаётся новая заметка
    if (editing?.id && visible.some((n) => n.id === editing.id)) return;
    // Если открытая заметка относится к текущему табу (например, только что пометили выполненной или ждём подгрузку таба), не выкидываем из редактора
    if (editing?.id && !filtered && editing.tab_id === tabId) return;
    selectEditing(visible[0] || null);
  }, [mode, visible, tabId, filtered]); // eslint-disable-line react-hooks/exhaustive-deps

  const onNoteDrag = (e: DragEndEvent) => {
    if (!e.over || e.active.id === e.over.id || filtered) return;
    const fromIdx = notes.findIndex((n) => n.id === e.active.id);
    const toIdx = notes.findIndex((n) => n.id === e.over!.id);
    if (fromIdx < 0 || toIdx < 0) return;
    // Не даём перетаскивать между закреплёнными и обычными (сервер сортирует pinned DESC)
    if (notes[fromIdx].pinned !== notes[toIdx].pinned) {
      toast('Закреплённые и обычные заметки сортируются отдельно', 'info');
      return;
    }
    const next = arrayMove(notes, fromIdx, toIdx);
    setNotes(next);
    api.put('/notes-order', { ids: next.map((n) => n.id) }).catch((err) => toast(err.message, 'error'));
  };

  const patch = async (n: Note, body: Partial<Note>) => {
    setNotes((list) => list.map((x) => (x.id === n.id ? { ...x, ...body } : x)));
    if (editing?.id === n.id) setEditing((cur) => (cur ? { ...cur, ...body } : cur));
    try {
      const updated = await api.patch<Note>(`/notes/${n.id}`, body);
      setNotes((list) => list.map((x) => (x.id === n.id ? { ...x, ...updated } : x)));
      if ('done' in body || 'pinned' in body) refresh();
    } catch (e: any) {
      toast(e.message, 'error');
      void loadNotes();
    }
  };

  const quickCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = quickText.trim();
    if (!raw || !tabId) return;
    try {
      const html = `<p>${escHtml(raw)}</p>`;
      const created = await api.post<Note>('/notes', { tab_id: tabId, title: null, content: html, content_text: raw });
      setQuickText('');
      setNotes((list) => [created, ...list]);
      void loadTabs();
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };

  const deleteFromSplit = async (id: number) => {
    try {
      await api.del(`/notes/${id}`);
      selectEditing(null);
      refresh();
      toast('Заметка удалена', 'ok');
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const onNoteSynced = useCallback((saved: Note, metaChanged = false) => {
    setNotes((list) => {
      const exists = list.some((x) => x.id === saved.id);
      if (exists) return list.map((x) => (x.id === saved.id ? { ...x, ...saved } : x));
      return [saved, ...list];
    });
    // Обновляем editing на месте без смены editorSessionKey — редактор не размонтируется и фокус не теряется
    setEditing((cur) => {
      if (!cur || (cur.id && cur.id !== saved.id)) return cur;
      const next = { ...cur, ...saved };
      editingRef.current = next;
      return next;
    });
    if (metaChanged) {
      void loadTabs();
      void loadRemindersCount();
    }
  }, [loadTabs, loadRemindersCount]);

  if (!tabs) return <div className="page muted">Загрузка…</div>;

  return (
    <div className="page page-wide notes-page">
      <div className="page-head">
        <h1>Заметки</h1>
        <div className="toolbar">
          <input
            className="search"
            placeholder="Поиск по всем заметкам"
            value={searchInput}
            onChange={(e) => {
              setSearchInput(e.target.value);
              if (e.target.value && mode === 'graph') switchMode('split');
            }}
          />
          {remCount.total > 0 && (
            <button
              type="button"
              className={`chip notes-rem-chip ${remindersOnly ? 'on' : ''} ${remCount.overdue > 0 ? 'danger' : 'accent'}`}
              title="Показать все заметки с напоминаниями по всем табам"
              onClick={() => {
                const next = !remindersOnly;
                setRemindersOnly(next);
                if (next) {
                  setSearchInput('');
                  setSearch('');
                  setLink(null);
                  if (mode === 'graph') switchMode('split');
                }
              }}
            >
              ⏰ Напоминания ({remCount.total})
            </button>
          )}
          <label className="check">
            <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} />
            Выполненные{doneCount && mode !== 'graph' ? ` (${doneCount})` : ''}
          </label>
          <div className="seg" role="group" aria-label="Вид">
            <button className={mode === 'split' ? 'active' : ''} onClick={() => switchMode('split')}>База знаний</button>
            <button className={mode === 'cards' ? 'active' : ''} onClick={() => switchMode('cards')}>Карточки</button>
            <button className={mode === 'graph' ? 'active' : ''} onClick={() => switchMode('graph')}>Граф</button>
          </div>
          <button className="btn" onClick={openDaily} title="Заметка на сегодня: кто отсутствует, сроки и план дня">Сегодня</button>
          <button className="btn" onClick={() => setVaultOpen(true)} title="Выгрузка заметок в Markdown для Obsidian">Obsidian</button>
          <button
            className="btn quick-note-btn"
            onClick={openQuickNote}
            title="Быстро записать мысль без выбора таба (сохранится в «Быстрые заметки», Alt+N)"
          >
            ⚡ Быстрая заметка
          </button>
          <button
            className="btn callpad-btn"
            onClick={openCallpad}
            title="Создать заметку для конспекта созвона с быстрой нарезкой в задачи Битрикс24"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="9" y="2" width="6" height="11" rx="3" />
              <path d="M5 10a7 7 0 0 0 14 0" />
              <path d="M12 17v5M8 22h8" />
            </svg>
            Блокнот созвона
          </button>
          <button className="btn primary" onClick={() => void startNew()}>+ Заметка</button>
        </div>
      </div>

      {mode === 'graph' ? (
        <NotesGraph showDone={showDone} onNote={openNote} onTask={openTask} onEmployee={(id) => followLink({ kind: 'employee', id })} />
      ) : (
        <>
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onTabDrag}>
            <SortableContext items={tabs.map((t) => t.id)} strategy={horizontalListSortingStrategy}>
              <div className="note-tabs">
                {tabs.map((t) => (
                  <TabPill
                    key={t.id}
                    tab={t}
                    active={!filtered && t.id === tabId}
                    onClick={() => { setSearchInput(''); setSearch(''); setLink(null); setRemindersOnly(false); setTabId(t.id); }}
                    onEdit={() => setTabEdit(t)}
                  />
                ))}
                {newTab === null ? (
                  <button className="note-tab add" onClick={() => setNewTab('')}>+ Таб</button>
                ) : (
                  <form className="note-tab-new" onSubmit={(e) => { e.preventDefault(); void addTab(); }}>
                    <input autoFocus placeholder="Например, Проекты" value={newTab} onChange={(e) => setNewTab(e.target.value)} onBlur={() => void addTab()} onKeyDown={(e) => e.key === 'Escape' && setNewTab(null)} />
                  </form>
                )}
              </div>
            </SortableContext>
          </DndContext>

          {tabs.length === 0 && !link && (
            <div className="card notes-empty">
              <h3>Создайте первый таб</h3>
              <p className="muted">Табы — это разделы базы знаний: «Проекты», «Созвоны», «Бюджет», «Задачи на другие отделы»…</p>
              <button className="btn primary" onClick={() => setNewTab('')}>+ Таб</button>
            </div>
          )}

          {search.trim() && <p className="muted small page-note">Найдено заметок: {visible.length} (поиск по всем табам)</p>}
          {!search.trim() && remindersOnly && (
            <div className="link-filter">
              <span>⏰ Заметки с напоминаниями по всем табам: <b>{visible.length}</b></span>
              <button className="btn ghost sm" onClick={() => setRemindersOnly(false)}>✕ Сбросить</button>
            </div>
          )}
          {!search.trim() && !remindersOnly && link && (
            <div className="link-filter">
              <span>Заметки, где упомянут{link.kind === 'task' ? 'а' : link.kind === 'note' ? 'а' : ''} <b>{linkLabel}</b>: {visible.length}</span>
              <button className="btn ghost sm" onClick={() => setLink(null)}>✕ Сбросить</button>
            </div>
          )}

          {mode === 'split' && (tabs.length > 0 || filtered) ? (
            <div className="notes-split">
              <aside className="card notes-list-pane">
                <div className="notes-list-head">
                  <span className="muted small">{visible.length} заметок</span>
                  <button type="button" className="btn ghost xs" onClick={() => void startNew()}>+ Новая</button>
                </div>
                <div className="notes-list-items">
                  {visible.length === 0 && (
                    <div className="muted small center notes-list-empty">
                      {search ? 'Ничего не найдено' : 'Пока нет заметок'}
                    </div>
                  )}
                  {visible.map((n) => {
                    const prog = checklistProgress(n.content);
                    const today = toYmd(new Date().toISOString());
                    const due = n.remind_on && n.remind_on <= today && !n.done;
                    const active = editing?.id === n.id;
                    return (
                      <button
                        key={n.id}
                        type="button"
                        className={`notes-list-row ${active ? 'active' : ''} ${n.color ? 'c-' + n.color : ''} ${n.done ? 'done' : ''}`}
                        onClick={() => selectEditing(n)}
                      >
                        <div className="notes-list-title">
                          {n.pinned && <span title="Закреплено">📌 </span>}
                          {noteLabel(n)}
                        </div>
                        {n.snippet && n.snippet.includes('\u0001') ? (
                          <div className="notes-list-preview" dangerouslySetInnerHTML={{ __html: snippetHtml(n.snippet) }} />
                        ) : (
                          <div className="notes-list-preview">{(n.content_text || '').replace(/\s+/g, ' ').slice(0, 90) || 'Пустая заметка'}</div>
                        )}
                        <div className="notes-list-meta">
                          {filtered && n.tab_title && <span className="chip muted">{n.tab_title}</span>}
                          {prog.total > 0 && <span className={`chip ${prog.done === prog.total ? 'ok' : 'muted'}`}>☑ {prog.done}/{prog.total}</span>}
                          {n.remind_on && <span className={`chip ${due ? 'danger' : 'muted'}`}>⏰ {fmtYmd(n.remind_on)}</span>}
                          <span className="muted small">{relTime(n.updated_at)}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </aside>

              <section className="notes-editor-pane">
                {editing ? (
                  <NoteEditorPanel
                    key={editorSessionKey}
                    note={editing}
                    tabs={tabs}
                    inline
                    onClose={() => selectEditing(null)}
                    onSaved={() => refresh()}
                    onSynced={onNoteSynced}
                    onDelete={editing.id ? () => void deleteFromSplit(editing.id!) : undefined}
                    onOpenNote={openNote}
                    onTabsChanged={loadTabs}
                  />
                ) : (
                  <div className="card notes-empty">
                    <p className="muted">Выберите заметку слева, создайте новую или откройте «🎙 Созвон» для конспекта встречи.</p>
                    <div className="row" style={{ justifyContent: 'center' }}>
                      <button className="btn primary" onClick={() => void startNew()}>+ Заметка</button>
                      <button className="btn" onClick={openCallpad}>🎙 Блокнот созвона</button>
                    </div>
                  </div>
                )}
              </section>
            </div>
          ) : mode === 'cards' ? (
            <>
              {!filtered && tabId && (
                <form className="note-quick-add card" onSubmit={quickCreate}>
                  <input
                    placeholder="Быстрая заметка в текущий таб… (Enter — сохранить)"
                    value={quickText}
                    onChange={(e) => setQuickText(e.target.value)}
                  />
                  {quickText.trim() && <button className="btn sm primary">Добавить</button>}
                </form>
              )}

              {(tabs.length > 0 || filtered) && visible.length === 0 && (
                <div className="card muted center notes-empty">{search ? 'Ничего не найдено' : link ? 'Таких заметок пока нет' : 'В этом табе пока нет заметок'}</div>
              )}

              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onNoteDrag}>
                <SortableContext items={visible.map((n) => n.id)} strategy={rectSortingStrategy}>
                  <div className="notes-grid">
                    {visible.map((n) => (
                      <NoteCard key={n.id} note={n} showTab={filtered} onOpen={() => selectEditing(n)} onPatch={(b) => patch(n, b)} onDeleted={refresh} onLink={followLink} />
                    ))}
                  </div>
                </SortableContext>
              </DndContext>
            </>
          ) : null}
        </>
      )}

      {/* В режимах «Карточки» и «Граф» редактор открывается модалкой */}
      {editing && mode !== 'split' && (
        <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && selectEditing(null)}>
          <NoteEditorPanel
            key={editorSessionKey}
            note={editing}
            tabs={tabs}
            inline={false}
            onClose={() => selectEditing(null)}
            onSaved={() => { selectEditing(null); refresh(); }}
            onSynced={onNoteSynced}
            onOpenNote={openNote}
            onTabsChanged={loadTabs}
          />
        </div>
      )}
      {tabEdit && <TabEditor tab={tabEdit} onClose={() => setTabEdit(null)} onSaved={() => { setTabEdit(null); refresh(); }} />}
      {vaultOpen && <VaultDialog onClose={() => setVaultOpen(false)} />}
    </div>
  );
}

function TabPill({ tab, active, onClick, onEdit }: { tab: Tab; active: boolean; onClick: () => void; onEdit: () => void }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: tab.id });
  return (
    <div
      ref={setNodeRef}
      className={`note-tab ${active ? 'active' : ''}`}
      style={{ transform: CSS.Translate.toString(transform), transition, opacity: isDragging ? 0.5 : 1 }}
      onClick={onClick}
      onDoubleClick={onEdit}
      title="Двойной клик — переименовать или сменить цвет. Перетащите, чтобы поменять порядок."
      {...attributes}
      {...listeners}
    >
      {tab.color && <span className={`tab-color-dot c-${tab.color}`} />}
      {tab.title}
      {tab.open_count > 0 && <span className="note-tab-count">{tab.open_count}</span>}
      {active && <button className="note-tab-edit" title="Настроить или удалить таб" onClick={(e) => { e.stopPropagation(); onEdit(); }}>⋯</button>}
    </div>
  );
}

function NoteCard({ note: n, showTab, onOpen, onPatch, onDeleted, onLink }: {
  note: Note; showTab: boolean; onOpen: () => void; onPatch: (b: Partial<Note>) => void; onDeleted: () => void; onLink: (l: Link) => void;
}) {
  const { toast } = useApp();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: n.id });
  const [confirmDel, setConfirmDel] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const today = toYmd(new Date().toISOString());
  const due = n.remind_on && n.remind_on <= today && !n.done;
  const prog = useMemo(() => checklistProgress(n.content), [n.content]);

  const del = async () => {
    try {
      await api.del(`/notes/${n.id}`);
      onDeleted();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const onBodyClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    // Живой клик по чекбоксу чек-листа прямо на карточке
    if (target.matches('input[type="checkbox"]') && contentRef.current) {
      e.stopPropagation();
      const boxes = Array.from(contentRef.current.querySelectorAll('input[type="checkbox"]'));
      const idx = boxes.indexOf(target as HTMLInputElement);
      if (idx >= 0) {
        const nextHtml = toggleCheckboxInHtml(n.content, idx);
        onPatch({ content: nextHtml, content_text: htmlToPlainText(nextHtml) });
      }
      return;
    }
    const m = mentionFromEvent(e);
    if (m) return onLink(m);
    if (!target.closest('a')) onOpen();
  };

  return (
    <div
      ref={setNodeRef}
      className={`note-card ${n.color ? 'c-' + n.color : ''} ${n.done ? 'done' : ''} ${n.pinned ? 'pinned' : ''}`}
      style={{ transform: CSS.Translate.toString(transform), transition, opacity: isDragging ? 0.5 : 1 }}
      {...attributes}
      {...listeners}
    >
      <div className="note-body" onClick={onBodyClick}>
        {showTab && n.tab_title && <div className="note-tabname">{n.tab_title}</div>}
        {n.title && <div className="note-title">{n.title}</div>}
        {n.snippet && n.snippet.includes('\u0001') ? (
          <div className="note-snippet" dangerouslySetInnerHTML={{ __html: snippetHtml(n.snippet) }} />
        ) : (
          n.content && (
            <div
              ref={contentRef}
              className="rich-content note-content"
              onPointerDown={(e) => {
                if ((e.target as HTMLElement).matches('input[type="checkbox"]')) e.stopPropagation();
              }}
              dangerouslySetInnerHTML={{ __html: safeHtml(n.content) }}
            />
          )
        )}
      </div>
      <div className="note-foot" onPointerDown={(e) => e.stopPropagation()}>
        <label className="check" title="Выполнено">
          <input type="checkbox" checked={n.done} onChange={(e) => onPatch({ done: e.target.checked })} />
        </label>
        {prog.total > 0 && (
          <span className={`chip ${prog.done === prog.total ? 'ok' : 'muted'}`} title="Прогресс чек-листа">
            ☑ {prog.done}/{prog.total}
          </span>
        )}
        {n.remind_on && <span className={`chip ${due ? 'danger' : 'muted'}`} title="Напоминание">⏰ {fmtYmd(n.remind_on)}</span>}
        <span className="muted small note-time" title={new Date(n.updated_at).toLocaleString('ru-RU')}>{relTime(n.updated_at)}</span>
        <button className={`btn ghost xs ${n.pinned ? 'pin-on' : ''}`} title={n.pinned ? 'Открепить' : 'Закрепить сверху'} onClick={() => onPatch({ pinned: !n.pinned })}>📌</button>
        {!confirmDel ? (
          <button className="btn ghost xs danger" title="Удалить заметку" aria-label="Удалить заметку" onClick={() => setConfirmDel(true)}>
            <TrashIcon size={14} />
          </button>
        ) : (
          <>
            <button className="btn xs danger" onClick={del}>Удалить</button>
            <button className="btn ghost xs" onClick={() => setConfirmDel(false)}>Нет</button>
          </>
        )}
      </div>
    </div>
  );
}

// ---------- Шаблоны ----------
const TODO = '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p></p></li></ul>';
const UL = '<ul><li><p></p></li></ul>';
const ddmm = () => new Date().toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit' });
const BUILTIN_TEMPLATES = [
  { id: 'standup', title: 'Планёрка', make: () => ({ title: `Планёрка ${ddmm()}`, content: `<h2>Что сделано</h2>${UL}<h2>В работе</h2>${UL}<h2>Блокеры</h2>${UL}<h2>Договорились</h2>${TODO}` }) },
  { id: 'one-on-one', title: '1:1', make: () => ({ title: `1:1 ${ddmm()}`, content: `<p><strong>С кем:</strong> </p><h2>Как дела, что мешает</h2>${UL}<h2>Обратная связь</h2>${UL}<h2>Развитие</h2>${UL}<h2>Договорились</h2>${TODO}` }) },
  { id: 'retro', title: 'Ретро', make: () => ({ title: `Ретро ${ddmm()}`, content: `<h2>Что было хорошо</h2>${UL}<h2>Что мешало</h2>${UL}<h2>Что меняем</h2>${TODO}` }) },
];
const TEMPLATES_TAB = 'шаблоны';

function NoteEditorPanel({ note, tabs, inline, onClose, onSaved, onSynced, onDelete, onOpenNote, onTabsChanged }: {
  note: Partial<Note>;
  tabs: Tab[];
  inline: boolean;
  onClose: () => void;
  onSaved: () => void;
  onSynced: (saved: Note, metaChanged?: boolean) => void;
  onDelete?: () => void;
  onOpenNote: (id: number) => void;
  onTabsChanged: () => void;
}) {
  const { toast } = useApp();
  const [noteId, setNoteId] = useState<number | null>(note.id ?? null);
  const [f, setF] = useState({
    tab_id: note.tab_id!,
    title: note.title || '',
    content: note.content || '',
    content_text: note.content_text || htmlToPlainText(note.content || ''),
    color: note.color ?? null,
    pinned: !!note.pinned,
    done: !!note.done,
    remind_on: note.remind_on || '',
  });
  const [dirty, setDirty] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [askClose, setAskClose] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const [editorKey, setEditorKey] = useState(0);
  const [backlinks, setBacklinks] = useState<Note[]>([]);
  const [custom, setCustom] = useState<Note[]>([]);
  const [selectionText, setSelectionText] = useState('');
  const [sliceOpen, setSliceOpen] = useState(false);

  const fRef = useRef(f);
  fRef.current = f;
  const noteIdRef = useRef(noteId);
  noteIdRef.current = noteId;
  const revRef = useRef(0);
  const savedRevRef = useRef(0);
  const savedMetaRef = useRef({
    tab_id: note.tab_id!,
    done: !!note.done,
    remind_on: note.remind_on || '',
  });
  const inFlightRef = useRef<Promise<number | null> | null>(null);
  const mountedRef = useRef(true);
  const onSyncedRef = useRef(onSynced);
  onSyncedRef.current = onSynced;

  const set = (patch: Partial<typeof f>) => {
    revRef.current += 1;
    setF((x) => {
      const next = { ...x, ...patch };
      fRef.current = next;
      return next;
    });
    setDirty(true);
    setSaveState('idle');
  };

  // Обратные ссылки
  useEffect(() => {
    if (noteId) api.get<Note[]>(`/notes?link=note:${noteId}`).then(setBacklinks).catch(() => null);
    else setBacklinks([]);
  }, [noteId]);

  // Пользовательские шаблоны из таба «Шаблоны»
  const templatesTab = tabs.find((t) => t.title.trim().toLowerCase() === TEMPLATES_TAB);
  useEffect(() => {
    if (!noteId && templatesTab) api.get<Note[]>(`/notes?tab=${templatesTab.id}`).then(setCustom).catch(() => null);
  }, [noteId, templatesTab?.id]); // eslint-disable-line

  const applyTemplate = (t: { title: string; content: string }) => {
    // Фикс FTS5: сразу вычисляем content_text из HTML шаблона
    revRef.current += 1;
    setF((x) => {
      const next = { ...x, title: x.title || t.title, content: t.content, content_text: htmlToPlainText(t.content) };
      fRef.current = next;
      return next;
    });
    setDirty(true);
    setSaveState('idle');
    setEditorKey((k) => k + 1);
  };

  const runSingleSave = useCallback(async (): Promise<{ id: number | null; saved: boolean; error?: string }> => {
    const targetRev = revRef.current;
    const cur = fRef.current;
    const textVal = cur.content_text.trim() || htmlToPlainText(cur.content);
    if (!cur.title.trim() && !textVal) {
      return { id: noteIdRef.current, saved: false, error: 'Заметка пустая' };
    }
    const wasNew = !noteIdRef.current;
    const body = { ...cur, content_text: textVal, remind_on: cur.remind_on || null };
    const saved = noteIdRef.current
      ? await api.put<Note>(`/notes/${noteIdRef.current}`, body)
      : await api.post<Note>('/notes', body);
    noteIdRef.current = saved.id;
    savedRevRef.current = Math.max(savedRevRef.current, targetRev);
    const prevMeta = savedMetaRef.current;
    const metaChanged = wasNew
      || prevMeta.tab_id !== cur.tab_id
      || prevMeta.done !== cur.done
      || prevMeta.remind_on !== cur.remind_on;
    savedMetaRef.current = { tab_id: cur.tab_id, done: cur.done, remind_on: cur.remind_on };
    if (mountedRef.current) {
      setNoteId(saved.id);
      if (revRef.current <= savedRevRef.current) {
        setDirty(false);
        setSaveState('saved');
      } else {
        // Пользователь успел допечатать текст во время запроса — оставляем dirty = true, чтобы не потерять правки
        setDirty(true);
        setSaveState('idle');
      }
    }
    onSyncedRef.current(saved, metaChanged);
    return { id: saved.id, saved: true };
  }, []);

  const persist = useCallback(async (opts: { closeAfter?: boolean; silent?: boolean } = {}): Promise<number | null> => {
    // Если уже идёт автосохранение — дожидаемся его, а не сбрасываем ручной Ctrl+S / «Сохранить»
    if (inFlightRef.current) {
      try {
        await inFlightRef.current;
      } catch {
        /* ошибка предыдущего запроса уже показана/обработана */
      }
    }
    if (revRef.current <= savedRevRef.current && noteIdRef.current) {
      if (!opts.silent) toast('Заметка сохранена', 'ok');
      if (opts.closeAfter) onSaved();
      return noteIdRef.current;
    }

    const cur = fRef.current;
    const textVal = cur.content_text.trim() || htmlToPlainText(cur.content);
    if (!cur.title.trim() && !textVal) {
      if (!opts.silent) toast('Заметка пустая', 'error');
      return noteIdRef.current;
    }

    if (mountedRef.current) setSaveState('saving');
    const task = (async () => {
      try {
        let res = await runSingleSave();
        // При ручном сохранении или закрытии досохраняем правки, сделанные во время запроса
        while ((!opts.silent || opts.closeAfter) && revRef.current > savedRevRef.current) {
          res = await runSingleSave();
        }
        if (!res.saved && res.error) {
          if (!opts.silent) toast(res.error, 'error');
          return res.id;
        }
        if (!opts.silent) toast('Заметка сохранена', 'ok');
        if (opts.closeAfter) onSaved();
        return res.id;
      } catch (e: any) {
        if (mountedRef.current) setSaveState('idle');
        if (!opts.silent) toast(e.message, 'error');
        return noteIdRef.current;
      }
    })();

    inFlightRef.current = task;
    try {
      return await task;
    } finally {
      if (inFlightRef.current === task) inFlightRef.current = null;
    }
  }, [onSaved, runSingleSave, toast]);

  // Спокойное автосохранение (debounce 2500 мс) — не дёргает фокус и не мешает набору
  useEffect(() => {
    if (!dirty || saveState === 'saving') return;
    if (!f.title.trim() && !f.content_text.trim()) return;
    const t = setTimeout(() => {
      if (revRef.current > savedRevRef.current) {
        void persist({ silent: true });
      }
    }, 2500);
    return () => clearTimeout(t);
  }, [dirty, f, saveState, persist]);

  // При размонтировании (переключении на другую заметку в «Базе знаний») досохраняем хвост после текущего запроса
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const pending = inFlightRef.current;
      const flush = () => {
        if (revRef.current <= savedRevRef.current) return;
        const cur = fRef.current;
        const textVal = cur.content_text.trim() || htmlToPlainText(cur.content);
        if (!cur.title.trim() && !textVal) return;
        const body = { ...cur, content_text: textVal, remind_on: cur.remind_on || null };
        const req = noteIdRef.current
          ? api.put<Note>(`/notes/${noteIdRef.current}`, body)
          : api.post<Note>('/notes', body);
        void req.then((saved) => onSyncedRef.current(saved, true)).catch(() => null);
      };
      if (pending) void pending.finally(flush);
      else flush();
    };
  }, []);

  const tryClose = () => (dirty && !inline ? setAskClose(true) : onClose());

  const goTo = async (id: number) => {
    if (revRef.current > savedRevRef.current || inFlightRef.current) await persist({ silent: true });
    onOpenNote(id);
  };

  // Горячие клавиши: Ctrl+S / Ctrl+Enter сохранить; Esc закрыть модалку
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (sliceOpen) return;
      if (e.key === 'Escape' && !inline) return tryClose();
      if ((e.ctrlKey || e.metaKey) && (e.key === 'Enter' || e.code === 'KeyS')) {
        e.preventDefault();
        void persist({ closeAfter: !inline });
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }); // eslint-disable-line

  // Распознавание сырых ссылок на задачи Б24 внутри текста (https://.../tasks/task/view/15837/)
  const b24Urls = useMemo(() => extractBitrixTaskUrls(f.content), [f.content]);
  const convertUrlToChip = async (url: string, taskId: number) => {
    let label = `Задача #${taskId}`;
    try {
      const list = await api.get<{ id: number; label: string }[]>(`/notes/suggest?kind=task&q=${taskId}`);
      const hit = list.find((x) => x.id === taskId);
      if (hit?.label) label = hit.label;
    } catch {
      /* оставим #ID */
    }
    const nextHtml = replaceBitrixTaskUrlWithMention(f.content, url, taskId, label);
    set({ content: nextHtml, content_text: htmlToPlainText(nextHtml) });
    setEditorKey((k) => k + 1);
  };

  const openSlicer = async () => {
    if (revRef.current > savedRevRef.current || !noteIdRef.current || inFlightRef.current) {
      await persist({ silent: true });
    }
    setSliceOpen(true);
  };

  const mentions = {
    except: noteId ?? undefined,
    createNote: async (title: string) => {
      const n = await api.post<Note>('/notes', { tab_id: f.tab_id, title, content: '', content_text: '' });
      onTabsChanged();
      return { id: n.id, label: title };
    },
  };

  const sliceSource = selectionText.trim() || f.content_text.trim() || htmlToPlainText(f.content);

  return (
    <div className={`${inline ? 'card note-editor-inline' : 'modal card note-editor'} ${f.color ? 'c-' + f.color : ''}`}>
      <div className="note-editor-top">
        <input
          className="note-title-input"
          placeholder="Заголовок (необязательно)"
          value={f.title}
          onChange={(e) => set({ title: e.target.value })}
        />
        <div className="note-editor-top-acts">
          <span className="muted small note-save-badge">
            {saveState === 'saving' ? 'Сохраняется…' : saveState === 'saved' ? 'Сохранено ✓' : dirty ? 'Изменено' : ''}
          </span>
          <button
            type="button"
            className="btn sm slice-btn"
            disabled={!sliceSource}
            title={selectionText.trim() ? 'Нарезать выделенный текст на задачи в Битрикс24' : 'Нарезать конспект на задачи в Битрикс24'}
            onClick={() => void openSlicer()}
          >
            ✂ {selectionText.trim() ? 'Выделение → задачи Б24' : 'Нарезать на задачи в Б24'}
          </button>
          {inline && onDelete && (
            !confirmDel ? (
              <button type="button" className="btn ghost sm danger" title="Удалить заметку" onClick={() => setConfirmDel(true)}>
                <TrashIcon size={14} />
                Удалить
              </button>
            ) : (
              <>
                <button type="button" className="btn sm danger" onClick={onDelete}>Точно удалить</button>
                <button type="button" className="btn ghost sm" onClick={() => setConfirmDel(false)}>Отмена</button>
              </>
            )
          )}
        </div>
      </div>

      {!noteId && !f.content_text.trim() && (
        <div className="note-templates">
          <span className="muted small">Шаблон:</span>
          {BUILTIN_TEMPLATES.map((t) => <button key={t.id} type="button" className="btn ghost xs" onClick={() => applyTemplate(t.make())}>{t.title}</button>)}
          {custom.map((t) => <button key={t.id} type="button" className="btn ghost xs" onClick={() => applyTemplate({ title: t.title || '', content: t.content })}>{noteLabel(t)}</button>)}
          {!templatesTab && <span className="muted small">· свои шаблоны — заметки в табе «Шаблоны»</span>}
        </div>
      )}

      {b24Urls.length > 0 && (
        <div className="note-b24-bar">
          <span className="muted small">Найдены ссылки Б24:</span>
          {b24Urls.slice(0, 4).map((u) => (
            <button key={u.taskId} type="button" className="btn ghost xs" onClick={() => void convertUrlToChip(u.url, u.taskId)}>
              Превратить в чип #{u.taskId}
            </button>
          ))}
        </div>
      )}

      <RichEditor
        key={editorKey}
        value={f.content}
        autoFocus={!note.id}
        mentions={mentions}
        onSelectionText={setSelectionText}
        onChange={(html, text) => set({ content: html, content_text: text })}
      />

      {backlinks.length > 0 && (
        <div className="note-backlinks">
          <span className="muted small">Ссылаются сюда:</span>
          {backlinks.map((b) => (
            <button key={b.id} type="button" className="mention m-note" onClick={() => void goTo(b.id)}>
              {noteLabel(b)}
            </button>
          ))}
        </div>
      )}

      <div className="note-editor-meta">
        <label className="field inline">
          <span>Таб</span>
          <select value={f.tab_id} onChange={(e) => set({ tab_id: Number(e.target.value) })}>
            {tabs.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
          </select>
        </label>
        <label className="field inline">
          <span>Напомнить</span>
          <input type="date" value={f.remind_on} onChange={(e) => set({ remind_on: e.target.value })} />
          {f.remind_on && <button type="button" className="btn ghost xs" onClick={() => set({ remind_on: '' })}>✕</button>}
        </label>
        <div className="color-pick" title="Цвет карточки">
          {NOTE_COLORS.map((c) => (
            <button key={c.id ?? 'none'} type="button" title={c.label} className={`swatch ${c.id ? 'c-' + c.id : 'none'} ${f.color === c.id ? 'on' : ''}`} onClick={() => set({ color: c.id })} />
          ))}
        </div>
        <label className="check"><input type="checkbox" checked={f.pinned} onChange={(e) => set({ pinned: e.target.checked })} /> Закрепить</label>
        {noteId && <label className="check"><input type="checkbox" checked={f.done} onChange={(e) => set({ done: e.target.checked })} /> Выполнено</label>}
      </div>

      <div className="row between">
        <span className="muted small"># задача · @ сотрудник · [[ заметка · автосохранение включено</span>
        {!inline ? (
          askClose ? (
            <div className="row">
              <span className="small">Есть несохранённые изменения</span>
              <button className="btn ghost" onClick={onClose}>Не сохранять</button>
              <button className="btn primary" onClick={() => void persist({ closeAfter: true })}>Сохранить</button>
            </div>
          ) : (
            <div className="row">
              <button className="btn ghost" onClick={tryClose}>Закрыть</button>
              <button className="btn primary" onClick={() => void persist({ closeAfter: true })}>Сохранить</button>
            </div>
          )
        ) : (
          dirty && (
            <button className="btn sm primary" onClick={() => void persist()}>
              Сохранить сейчас
            </button>
          )
        )}
      </div>

      {sliceOpen && (
        <TaskSliceDrawer
          sourceText={sliceSource}
          isSelection={Boolean(selectionText.trim())}
          noteId={noteId}
          onClose={() => setSliceOpen(false)}
          onCreated={(updatedNote) => {
            if (updatedNote) {
              setF((x) => {
                const next = { ...x, content: updatedNote.content, content_text: updatedNote.content_text };
                fRef.current = next;
                return next;
              });
              savedRevRef.current = revRef.current;
              setDirty(false);
              setSaveState('saved');
              setEditorKey((k) => k + 1);
              onSyncedRef.current(updatedNote, false);
            }
          }}
        />
      )}
    </div>
  );
}

function TabEditor({ tab, onClose, onSaved }: { tab: Tab; onClose: () => void; onSaved: () => void }) {
  const { toast } = useApp();
  const [title, setTitle] = useState(tab.title);
  const [color, setColor] = useState<string | null>(tab.color ?? null);
  const [confirmDel, setConfirmDel] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      onSaved();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="modal card form tab-editor" onSubmit={(e) => { e.preventDefault(); void run(() => api.put(`/notes/tabs/${tab.id}`, { title, color })); }}>
        <h2>Таб</h2>
        <label className="field"><span>Название</span><input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        <div className="field">
          <span>Цвет таба</span>
          <div className="color-pick">
            {NOTE_COLORS.map((c) => (
              <button key={c.id ?? 'none'} type="button" title={c.label} className={`swatch ${c.id ? 'c-' + c.id : 'none'} ${color === c.id ? 'on' : ''}`} onClick={() => setColor(c.id)} />
            ))}
          </div>
        </div>
        <div className="row between">
          {!confirmDel ? (
            <button type="button" className="btn ghost danger" onClick={() => setConfirmDel(true)}>Удалить таб</button>
          ) : (
            <button type="button" className="btn danger" onClick={() => void run(() => api.del(`/notes/tabs/${tab.id}`))}>
              Удалить вместе с заметками ({tab.total_count})?
            </button>
          )}
          <div className="row">
            <button type="button" className="btn ghost" onClick={onClose}>Отмена</button>
            <button className="btn primary">Сохранить</button>
          </div>
        </div>
      </form>
    </div>
  );
}

// ---------- Obsidian ----------
interface VaultState { enabled: boolean; lastAt: string | null; files: number; error: string | null; dir: string }

function VaultDialog({ onClose }: { onClose: () => void }) {
  const { toast } = useApp();
  const [st, setSt] = useState<VaultState | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get<VaultState>('/notes/vault').then(setSt).catch((e) => toast(e.message, 'error'));
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [toast, onClose]);
  const run = async (fn: () => Promise<VaultState>, ok?: string) => {
    setBusy(true);
    try {
      const s = await fn();
      setSt(s);
      if (s.error) toast(`Не удалось выгрузить: ${s.error}`, 'error');
      else if (ok) toast(ok, 'ok');
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal card form vault-dialog">
        <h2>Заметки в Obsidian</h2>
        <p className="muted small">
          Каждый таб становится папкой, заметка — файлом Markdown. Упомянутые задачи и сотрудники получают свои карточки в папке «Кабинет»,
          поэтому граф и обратные ссылки работают и в Obsidian. Выгрузка односторонняя: правки, сделанные в Obsidian, в кабинет не возвращаются.
        </p>
        <div className="vault-block">
          <h3>Архив</h3>
          <p className="small muted">Распакуйте в папку хранилища Obsidian. Повторная выгрузка перезапишет эти файлы.</p>
          <a className="btn" href="/api/notes/export.zip" download>Скачать архив .zip</a>
        </div>
        <div className="vault-block">
          <h3>Папка на сервере</h3>
          <label className="check">
            <input type="checkbox" checked={!!st?.enabled} disabled={!st || busy} onChange={(e) => void run(() => api.put('/notes/vault', { enabled: e.target.checked }), e.target.checked ? 'Выгрузка включена' : 'Выгрузка выключена')} />
            Выгружать автоматически после каждого изменения
          </label>
          {st && (
            <>
              <div className="small">Папка: <code>{st.dir}</code></div>
              <p className="small muted">Подключите её к Obsidian через Syncthing или WebDAV. Файлы, добавленные в папку вручную, выгрузка не трогает.</p>
              {st.lastAt && <div className="small muted">Последняя выгрузка {relTime(st.lastAt)} · файлов: {st.files}</div>}
              {st.error && <div className="small danger-text">Ошибка: {st.error}</div>}
              {st.enabled && <button type="button" className="btn sm" disabled={busy} onClick={() => void run(() => api.post('/notes/vault/export'), 'Заметки выгружены')}>Выгрузить сейчас</button>}
            </>
          )}
        </div>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn ghost" onClick={onClose}>Закрыть</button>
        </div>
      </div>
    </div>
  );
}
