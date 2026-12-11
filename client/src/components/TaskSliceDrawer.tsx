// Панель нарезки конспекта созвона / заметки в задачи Битрикс24 (пайплайн Bothub + ручной режим + вложения).
import { useEffect, useMemo, useState } from 'react';
import { api, type QueueProject } from '../api';
import { useApp } from '../App';
import { SearchSelect, type SearchOption } from './SearchSelect';

interface PipelineStatus {
  aiEnabled: boolean;
  model: string | null;
  filesEnabled: boolean;
}

interface DraftFile {
  name: string;
  content: string; // base64 data URL or raw base64
  type: string;
  size: number;
}

interface DraftItem {
  key: string;
  checked: boolean;
  title: string;
  description: string;
  responsibleId: number | null;
  groupId: number | null;
  deadline: string;
  files: DraftFile[];
}

interface CreatedResult {
  taskId: number;
  title: string;
  url: string;
  warnings: string[];
}

interface Props {
  sourceText: string;
  isSelection: boolean;
  noteId: number | null;
  onClose: () => void;
  onCreated: (updatedNote: any | null) => void;
}

let draftSeq = 0;
const nextKey = () => `d${++draftSeq}`;

function readFileAsBase64(file: File): Promise<DraftFile> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({
      name: file.name || `screenshot-${Date.now()}.png`,
      content: String(reader.result || ''),
      type: file.type || 'application/octet-stream',
      size: file.size,
    });
    reader.onerror = () => reject(new Error(`Не удалось прочитать файл ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export function TaskSliceDrawer({ sourceText, isSelection, noteId, onClose, onCreated }: Props) {
  const { employees, meta, toast, openTask, bump } = useApp();
  const [status, setStatus] = useState<PipelineStatus | null>(null);
  const [projects, setProjects] = useState<QueueProject[]>([]);
  const [defaultGroupId, setDefaultGroupId] = useState<number | null>(() => meta?.departments[0]?.group_id ?? null);
  const [sliceMode, setSliceMode] = useState<'ai' | 'manual'>('ai');
  const [slicing, setSlicing] = useState(true);
  const [fallbackNote, setFallbackNote] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<DraftItem[]>([]);
  const [creating, setCreating] = useState(false);
  const [doneResult, setDoneResult] = useState<{ created: CreatedResult[]; failed: { title: string; error: string }[] } | null>(null);

  const defaultEmpId = useMemo(
    () => employees.find((e) => e.is_buffer)?.id ?? employees[0]?.id ?? null,
    [employees],
  );

  const empOptions = useMemo<SearchOption[]>(() => [
    { value: '', label: '— Не выбран —' },
    ...employees.map((e) => ({
      value: String(e.id),
      label: `${e.name}${e.is_buffer ? ' (буфер)' : ''}`,
      sub: e.department || e.position || undefined,
      badge: e.lead_departments?.length ? 'РП' : undefined,
      keywords: [e.name, e.department, e.position].filter(Boolean).join(' '),
    })),
  ], [employees]);

  const projectOptions = useMemo<SearchOption[]>(() => {
    const list = projects.length
      ? projects
      : (meta?.departments || []).map((d) => ({ group_id: d.group_id, title: d.title, color: d.color, connected: true, open_count: 0 }));
    return [
      { value: '', label: 'Без проекта' },
      ...list.map((p) => ({
        value: String(p.group_id),
        label: p.title,
        color: p.color,
        group: p.connected ? 'Отделы' : 'Проекты из задач',
      })),
    ];
  }, [projects, meta]);

  const runSlice = async (mode: 'ai' | 'manual', groupId: number | null) => {
    setSlicing(true);
    setFallbackNote(null);
    setDoneResult(null);
    try {
      const res = await api.post<{
        mode: 'ai' | 'manual';
        fallbackReason?: string;
        tasks: { title: string; description: string; responsibleId: number | null; groupId: number | null; deadline: string | null }[];
      }>('/notes/slice-tasks', {
        text: sourceText,
        mode,
        defaultGroupId: groupId,
      });
      setSliceMode(res.mode);
      if (res.fallbackReason) setFallbackNote(res.fallbackReason);
      setDrafts(
        res.tasks.map((t) => ({
          key: nextKey(),
          checked: true,
          title: t.title,
          description: t.description || '',
          responsibleId: t.responsibleId ?? defaultEmpId,
          groupId: t.groupId ?? groupId,
          deadline: t.deadline || '',
          files: [],
        })),
      );
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setSlicing(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    api.get<QueueProject[]>('/queues/projects').then((p) => { if (!cancelled) setProjects(p); }).catch(() => null);
    api.get<PipelineStatus>('/notes/task-pipeline/status')
      .then((st) => {
        if (cancelled) return;
        setStatus(st);
        const initialMode = st.aiEnabled ? 'ai' : 'manual';
        setSliceMode(initialMode);
        void runSlice(initialMode, defaultGroupId);
      })
      .catch(() => {
        if (!cancelled) void runSlice('manual', defaultGroupId);
      });
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => {
      cancelled = true;
      window.removeEventListener('keydown', onKey);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const updateDraft = (key: string, patch: Partial<DraftItem>) => {
    setDrafts((list) => list.map((d) => (d.key === key ? { ...d, ...patch } : d)));
  };

  const removeDraft = (key: string) => setDrafts((list) => list.filter((d) => d.key !== key));

  const addEmptyDraft = () => {
    setDrafts((list) => [
      ...list,
      {
        key: nextKey(),
        checked: true,
        title: '',
        description: '',
        responsibleId: defaultEmpId,
        groupId: defaultGroupId,
        deadline: '',
        files: [],
      },
    ]);
  };

  const attachFiles = async (key: string, fileList: FileList | File[]) => {
    const arr = Array.from(fileList).slice(0, 6);
    if (!arr.length) return;
    try {
      const read = await Promise.all(arr.map(readFileAsBase64));
      setDrafts((list) => list.map((d) => (d.key === key ? { ...d, files: [...d.files, ...read].slice(0, 10) } : d)));
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const selectedDrafts = drafts.filter((d) => d.checked);
  const canCreate = selectedDrafts.length > 0 && selectedDrafts.every((d) => d.title.trim() && d.responsibleId);

  const createAll = async () => {
    if (!canCreate || creating) return;
    setCreating(true);
    try {
      const res = await api.post<{
        created: CreatedResult[];
        failed: { title: string; error: string }[];
        note: any | null;
      }>('/notes/create-tasks', {
        noteId,
        tasks: selectedDrafts.map((d) => ({
          title: d.title.trim(),
          description: d.description.trim(),
          responsibleId: d.responsibleId,
          groupId: d.groupId,
          deadline: d.deadline || null,
          files: d.files.map((f) => ({ name: f.name, content: f.content, type: f.type })),
        })),
      });
      setDoneResult({ created: res.created, failed: res.failed });
      if (res.created.length > 0) {
        toast(`Создано задач в Б24: ${res.created.length}`, 'ok');
        bump();
        onCreated(res.note || null);
      }
      if (res.failed.length > 0) {
        toast(`Не удалось создать задач: ${res.failed.length}`, 'error');
      }
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal card slice-modal">
        <div className="slice-head">
          <div>
            <h2>✂ Нарезка в задачи Битрикс24</h2>
            <div className="muted small">
              Источник: {isSelection ? 'выделенный фрагмент' : 'весь текст заметки'} · {sourceText.length} симв.
              {status?.aiEnabled && status.model ? ` · AI: ${status.model}` : ''}
            </div>
          </div>
          <button type="button" className="btn ghost sm" onClick={onClose}>✕</button>
        </div>

        <div className="slice-bar">
          <div className="seg seg-sm">
            <button
              type="button"
              className={sliceMode === 'ai' ? 'active' : ''}
              disabled={slicing || !status?.aiEnabled}
              title={status?.aiEnabled ? 'Разобрать через Bothub с подбором исполнителей и проектов' : 'Задайте BOTHUB_TOKEN в .env для AI-нарезки'}
              onClick={() => void runSlice('ai', defaultGroupId)}
            >
              AI (Bothub)
            </button>
            <button
              type="button"
              className={sliceMode === 'manual' ? 'active' : ''}
              disabled={slicing}
              onClick={() => void runSlice('manual', defaultGroupId)}
            >
              По строкам (без AI)
            </button>
          </div>
          <SearchSelect
            value={defaultGroupId ? String(defaultGroupId) : ''}
            options={projectOptions}
            onChange={(v) => {
              const g = v ? Number(v) : null;
              setDefaultGroupId(g);
              setDrafts((list) => list.map((d) => (d.groupId == null ? { ...d, groupId: g } : d)));
            }}
            clearValue=""
            placeholder="Проект по умолчанию"
            searchPlaceholder="Поиск проекта…"
            ariaLabel="Проект по умолчанию"
          />
          <button type="button" className="btn ghost sm" onClick={addEmptyDraft}>+ Добавить задачу</button>
        </div>

        {fallbackNote && <div className="form-hint slice-hint">{fallbackNote}</div>}

        {doneResult ? (
          <div className="slice-done">
            {doneResult.created.length > 0 && (
              <div className="slice-done-list">
                <h3>Создано в Битрикс24 ({doneResult.created.length})</h3>
                {noteId && <p className="muted small">Ссылки на созданные задачи автоматически добавлены в конец заметки.</p>}
                {doneResult.created.map((t) => (
                  <div key={t.taskId} className="slice-done-item">
                    <button type="button" className="link" onClick={() => { openTask(t.taskId); onClose(); }}>
                      <b>#{t.taskId}</b> {t.title}
                    </button>
                    <a className="btn ghost xs" href={t.url} target="_blank" rel="noreferrer">Открыть в Б24 ↗</a>
                    {t.warnings.length > 0 && <div className="warn-text small">{t.warnings.join('; ')}</div>}
                  </div>
                ))}
              </div>
            )}
            {doneResult.failed.length > 0 && (
              <div className="slice-done-err">
                <h3>Ошибки ({doneResult.failed.length})</h3>
                {doneResult.failed.map((f, i) => (
                  <div key={i} className="danger-text small">{f.title}: {f.error}</div>
                ))}
              </div>
            )}
            <div className="row end">
              <button type="button" className="btn primary" onClick={onClose}>Готово</button>
            </div>
          </div>
        ) : slicing ? (
          <div className="slice-loading muted">
            {sliceMode === 'ai' ? 'Разбираем конспект через Bothub…' : 'Нарезаем текст на задачи…'}
          </div>
        ) : (
          <>
            <div className="slice-list">
              {drafts.length === 0 && (
                <div className="muted center slice-empty">
                  Не удалось выделить задачи. Нажмите «+ Добавить задачу», чтобы создать вручную.
                </div>
              )}
              {drafts.map((d, idx) => (
                <div
                  key={d.key}
                  className={`slice-draft ${d.checked ? '' : 'off'}`}
                  onPaste={(e) => {
                    const files = Array.from(e.clipboardData?.files || []);
                    if (files.length > 0) {
                      e.preventDefault();
                      void attachFiles(d.key, files);
                    }
                  }}
                >
                  <div className="slice-draft-top">
                    <label className="check">
                      <input type="checkbox" checked={d.checked} onChange={(e) => updateDraft(d.key, { checked: e.target.checked })} />
                      <span className="muted small">#{idx + 1}</span>
                    </label>
                    <input
                      className="slice-draft-title"
                      placeholder="Название задачи…"
                      value={d.title}
                      onChange={(e) => updateDraft(d.key, { title: e.target.value })}
                    />
                    <button type="button" className="btn ghost xs danger" title="Удалить черновик" aria-label="Удалить черновик" onClick={() => removeDraft(d.key)}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M3 6h18" /><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" /><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /><path d="M10 11v6M14 11v6" />
                      </svg>
                    </button>
                  </div>
                  <textarea
                    className="slice-draft-desc"
                    rows={2}
                    placeholder="Описание задачи (контекст, ссылки, требования; Ctrl+V — вставить скриншот)…"
                    value={d.description}
                    onChange={(e) => updateDraft(d.key, { description: e.target.value })}
                  />
                  <div className="slice-draft-meta">
                    <SearchSelect
                      value={d.responsibleId ? String(d.responsibleId) : ''}
                      options={empOptions}
                      onChange={(v) => updateDraft(d.key, { responsibleId: v ? Number(v) : null })}
                      placeholder="Исполнитель*"
                      searchPlaceholder="Поиск сотрудника…"
                      ariaLabel="Исполнитель задачи"
                    />
                    <SearchSelect
                      value={d.groupId ? String(d.groupId) : ''}
                      options={projectOptions}
                      onChange={(v) => updateDraft(d.key, { groupId: v ? Number(v) : null })}
                      clearValue=""
                      placeholder="Проект / отдел"
                      searchPlaceholder="Поиск проекта…"
                      ariaLabel="Проект задачи"
                    />
                    <label className="field inline slice-deadline">
                      <span>Срок</span>
                      <input type="date" value={d.deadline} onChange={(e) => updateDraft(d.key, { deadline: e.target.value })} />
                    </label>
                    <label className="btn ghost xs slice-attach-btn" title={status?.filesEnabled ? 'Прикрепить файл или нажмите Ctrl+V в карточке' : 'Для загрузки файлов в Б24 задайте BITRIX_UPLOAD_FOLDER_ID в .env'}>
                      📎 Файл
                      <input
                        type="file"
                        multiple
                        hidden
                        onChange={(e) => {
                          if (e.target.files) void attachFiles(d.key, e.target.files);
                          e.target.value = '';
                        }}
                      />
                    </label>
                  </div>
                  {d.files.length > 0 && (
                    <div className="slice-files">
                      {d.files.map((f, fi) => (
                        <span key={fi} className="chip muted">
                          📎 {f.name}
                          <button
                            type="button"
                            className="btn ghost xs"
                            onClick={() => updateDraft(d.key, { files: d.files.filter((_, j) => j !== fi) })}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                      {status && !status.filesEnabled && (
                        <span className="warn-text small">Задайте BITRIX_UPLOAD_FOLDER_ID в .env, чтобы файлы ушли в Б24</span>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>

            <div className="row between slice-foot">
              <span className="muted small">
                {selectedDrafts.some((d) => !d.responsibleId)
                  ? 'Выберите исполнителя для всех отмеченных задач'
                  : 'После создания ссылки #ID автоматически добавятся в заметку'}
              </span>
              <div className="row">
                <button type="button" className="btn ghost" onClick={onClose}>Отмена</button>
                <button type="button" className="btn primary" disabled={!canCreate || creating} onClick={createAll}>
                  {creating ? 'Создаём в Б24…' : `Создать в Б24 (${selectedDrafts.length})`}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
