// Чистые вспомогательные функции для заметок: чек-листы, преобразование HTML→текст и распознавание URL задач Б24.

const decodeEntities = (s: string) =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

const escAttr = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Извлекает читаемый текст из HTML заметки (для FTS5-индексации при шаблонах и правках чекбоксов) */
export function htmlToPlainText(html: string): string {
  return decodeEntities(
    (html || '')
      .replace(/<\/(p|li|h[1-6]|ul|ol|blockquote|pre|div)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/** Считает выполненные и общие пункты чек-листов TipTap (<li data-type="taskItem" data-checked="...">) */
export function checklistProgress(html: string): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const m of (html || '').matchAll(/<li\b[^>]*\bdata-type="taskItem"[^>]*>/gi)) {
    total++;
    if (/\bdata-checked="true"/i.test(m[0])) done++;
  }
  return { done, total };
}

/** Переключает состояние N-го пункта чек-листа (0-based) прямо в HTML заметки (data-checked + input checked) */
export function toggleCheckboxInHtml(html: string, targetIndex: number): string {
  let idx = 0;
  return (html || '').replace(
    /(<li\b[^>]*\bdata-type="taskItem"[^>]*>)([\s\S]*?<input\b[^>]*type="checkbox"[^>]*>)?/gi,
    (full, liTag: string, inputPart: string | undefined) => {
      const cur = idx++;
      if (cur !== targetIndex) return full;
      const wasChecked = /\bdata-checked="true"/i.test(liTag);
      const nextChecked = !wasChecked;
      let nextLi = liTag;
      if (/\bdata-checked="(?:true|false)"/i.test(nextLi)) {
        nextLi = nextLi.replace(/\bdata-checked="(?:true|false)"/i, `data-checked="${nextChecked}"`);
      } else {
        nextLi = nextLi.replace(/>$/, ` data-checked="${nextChecked}">`);
      }
      if (!inputPart) return nextLi;
      const nextInput = nextChecked
        ? (/\bchecked\b/i.test(inputPart) ? inputPart : inputPart.replace(/(<input\b[^>]*?)(\/?>)$/i, '$1 checked="checked"$2'))
        : inputPart.replace(/\s*\bchecked(?:="[^"]*")?/gi, '');
      return nextLi + nextInput;
    },
  );
}

const B24_TASK_URL_RE = /https?:\/\/[^\s<>"']+\/tasks\/task\/view\/(\d+)\/?[^\s<>"']*/gi;

/** Находит сырые ссылки на задачи Битрикс24 в HTML заметки (для быстрого превращения в чипы #ID) */
export function extractBitrixTaskUrls(html: string): { url: string; taskId: number }[] {
  const seen = new Set<number>();
  const out: { url: string; taskId: number }[] = [];
  for (const m of (html || '').matchAll(B24_TASK_URL_RE)) {
    const taskId = Number(m[1]);
    if (taskId > 0 && !seen.has(taskId)) {
      seen.add(taskId);
      out.push({ url: m[0], taskId });
    }
  }
  return out;
}

/** Заменяет сырую ссылку (<a href="...">...</a> или голый URL) на упоминание задачи #ID */
export function replaceBitrixTaskUrlWithMention(html: string, url: string, taskId: number, label: string): string {
  const safeLabel = label.trim() || `Задача #${taskId}`;
  const chip = `<span data-type="mention" data-id="${taskId}" data-label="${escAttr(safeLabel)}" data-mention-suggestion-char="#">#${taskId} ${escAttr(safeLabel)}</span>`;
  const escRe = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Сначала пробуем заменить <a ... href="url"...>...</a>
  const anchorRe = new RegExp(`<a\\b[^>]*href=["']${escRe}["'][^>]*>[\\s\\S]*?<\\/a>`, 'gi');
  if (anchorRe.test(html)) {
    return html.replace(anchorRe, chip);
  }
  return html.replace(new RegExp(escRe, 'g'), chip);
}
