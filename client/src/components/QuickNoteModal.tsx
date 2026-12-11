import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useApp } from '../App';

export function QuickNoteModal({ onClose }: { onClose: () => void }) {
  const { toast, bump } = useApp();
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [remindOn, setRemindOn] = useState('');
  const [busy, setBusy] = useState(false);
  const savingRef = useRef(false);

  const save = async () => {
    if (savingRef.current) return;
    if (!title.trim() && !text.trim()) {
      toast('Введите текст заметки', 'error');
      return;
    }
    savingRef.current = true;
    setBusy(true);
    try {
      await api.post('/notes/quick', {
        title: title.trim() || null,
        text: text.trim(),
        remind_on: remindOn || null,
      });
      bump();
      toast('Сохранено в «Быстрые заметки»', 'ok');
      onClose();
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      savingRef.current = false;
      setBusy(false);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 'Enter' || e.code === 'KeyS')) {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal card quick-note-modal">
        <div className="quick-note-head">
          <div>
            <h2>⚡ Быстрая заметка</h2>
            <div className="muted small">Сразу сохранится в таб «Быстрые заметки» — разобрать можно позже</div>
          </div>
          <button type="button" className="btn ghost sm" onClick={onClose}>✕</button>
        </div>

        <input
          className="quick-note-title"
          placeholder="Заголовок (необязательно)"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />

        <textarea
          autoFocus
          className="quick-note-text"
          rows={6}
          placeholder="Запишите мысль, ссылку, договорённость или задачу…"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />

        <div className="row between quick-note-foot">
          <label className="field inline">
            <span>Напомнить</span>
            <input type="date" value={remindOn} onChange={(e) => setRemindOn(e.target.value)} />
            {remindOn && <button type="button" className="btn ghost xs" onClick={() => setRemindOn('')}>✕</button>}
          </label>
          <div className="row">
            <span className="muted small">Ctrl+Enter</span>
            <button type="button" className="btn ghost" onClick={onClose}>Отмена</button>
            <button type="button" className="btn primary" disabled={busy || (!title.trim() && !text.trim())} onClick={() => void save()}>
              {busy ? 'Сохраняю…' : 'Сохранить'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
