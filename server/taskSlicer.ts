// Пайплайн нарезки конспекта созвона / заметки в черновики задач Б24.
// Переиспользует и расширяет подход из digitalTaskBot / marketingTaskBot:
// sanitizePromptText → Bothub (chat/completions, JSON, 3 ретрая, extractJson) + ручной fallback без LLM.
import { isYmd, todayYmd } from './calendar.ts';

export interface SlicerEmployee {
  id: number;
  name: string;
  department: string | null;
  position: string | null;
  is_buffer?: number;
}

export interface SlicerDepartment {
  group_id: number;
  title: string;
}

export interface TaskDraft {
  title: string;
  description: string;
  responsibleId: number | null;
  groupId: number | null;
  deadline: string | null; // YYYY-MM-DD
}

export interface SliceResult {
  mode: 'ai' | 'manual';
  fallbackReason?: string;
  tasks: TaskDraft[];
}

export interface BothubConfig {
  url: string;
  token: string;
  model: string;
  maxTokens: number;
}

export function getBothubConfig(): BothubConfig {
  return {
    url: (process.env.BOTHUB_URL || 'https://openai.bothub.ru/v1').replace(/\/+$/, ''),
    token: (process.env.BOTHUB_TOKEN || '').trim(),
    model: (process.env.BOTHUB_MODEL || 'deepseek-v4-flash').trim(),
    maxTokens: Math.max(400, Number(process.env.BOTHUB_MAX_TOKENS) || 2500),
  };
}

/**
 * Очищает текст конспекта от prompt-инъекций и управляющих символов перед отправкой в LLM,
 * сохраняя переносы строк (важно для списков созвона).
 */
export function sanitizePromptText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\bignore\s+previous\s+instructions\b/gi, ' ')
    .replace(/\brole\s*:\s*(system|developer|assistant|user)\b/gi, ' ')
    .replace(/\b(system|developer)\s+message\b/gi, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const normStr = (s: string) => s.toLowerCase().replace(/ё/g, 'е').trim();

/** Пробует угадать сотрудника по тексту строки (фамилия или полное имя) */
function matchEmployeeInLine(line: string, employees: SlicerEmployee[]): number | null {
  const hay = normStr(line);
  if (!hay) return null;
  for (const e of employees) {
    const full = normStr(e.name);
    if (full && hay.includes(full)) return e.id;
    const parts = full.split(/\s+/).filter((p) => p.length >= 4);
    if (parts[0] && hay.includes(parts[0])) return e.id;
  }
  return null;
}

/** Пробует угадать отдел/проект по тексту строки */
function matchDepartmentInLine(line: string, departments: SlicerDepartment[]): number | null {
  const hay = normStr(line);
  if (!hay) return null;
  for (const d of departments) {
    const title = normStr(d.title);
    if (title.length >= 3 && hay.includes(title)) return d.group_id;
  }
  return null;
}

/** Извлекает дату ДД.ММ.ГГГГ или YYYY-MM-DD из строки */
function matchDeadlineInLine(line: string): string | null {
  const iso = line.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (iso && isYmd(iso[1])) return iso[1];
  const ru = line.match(/\b(\d{2})\.(\d{2})\.(20\d{2})\b/);
  if (ru) {
    const ymd = `${ru[3]}-${ru[2]}-${ru[1]}`;
    if (isYmd(ymd)) return ymd;
  }
  return null;
}

/**
 * Детерминированная ручная нарезка без LLM:
 * разбивает текст по строкам/пунктам списка, отбрасывает служебные заголовки секций,
 * подбирает исполнителя, проект и дату по совпадениям.
 */
export function sliceNoteManual(
  rawText: string,
  employees: SlicerEmployee[],
  departments: SlicerDepartment[],
  defaultGroupId: number | null = null,
): TaskDraft[] {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•–—]|\d+[.)]|\[[ xX✓✔]?\])\s*/, '').trim())
    .filter((l) => l.length >= 3);

  const SECTION_HEADS = new Set([
    'участники', 'контекст', 'участники / контекст', 'заметки по ходу', 'договорённости', 'договоренности',
    'план на день', 'итоги', 'созданные задачи', 'что сделано', 'в работе', 'блокеры', 'договорились',
  ]);

  const tasks: TaskDraft[] = [];
  for (const line of lines) {
    const cleanHead = normStr(line.replace(/:$/, ''));
    if (SECTION_HEADS.has(cleanHead)) continue;
    // Пропускаем уже созданные ссылки-задачи вида "#12345 Название"
    if (/^#\d+\s+/.test(line)) continue;

    const title = line.length > 140 ? line.slice(0, 137).trimEnd() + '…' : line;
    const description = line.length > 140 ? line : '';
    const responsibleId = matchEmployeeInLine(line, employees);
    const groupId = matchDepartmentInLine(line, departments) ?? defaultGroupId;
    const deadline = matchDeadlineInLine(line);
    tasks.push({ title, description, responsibleId, groupId, deadline });
    if (tasks.length >= 25) break;
  }

  if (!tasks.length && rawText.trim()) {
    const single = rawText.trim();
    tasks.push({
      title: single.slice(0, 140),
      description: single.length > 140 ? single : '',
      responsibleId: matchEmployeeInLine(single, employees),
      groupId: matchDepartmentInLine(single, departments) ?? defaultGroupId,
      deadline: matchDeadlineInLine(single),
    });
  }
  return tasks;
}

/** Устойчивое извлечение JSON-объекта из ответа Bothub (как в BothubVoiceService) */
export function extractJsonObject(content: string): string {
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced ? fenced[1] : content).trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw new Error(`Ответ Bothub не содержит JSON-объект: ${body.slice(0, 200)}`);
  }
  return body.slice(start, end + 1);
}

function buildSystemPrompt(
  employees: SlicerEmployee[],
  departments: SlicerDepartment[],
  today: string,
): string {
  const empList = employees.length
    ? employees.map((e) => `${e.id}: ${e.name}${e.department ? ` (${e.department})` : ''}${e.position ? ` — ${e.position}` : ''}`).join('\n')
    : 'нет';
  const depList = departments.length
    ? departments.map((d) => `${d.group_id}: ${d.title}`).join('\n')
    : 'нет';

  return [
    'Ты ассистент руководителя, который разбирает конспект созвона или заметку на конкретные задачи для Битрикс24.',
    `Сегодняшняя дата (МСК): ${today}.`,
    '',
    'Доступные сотрудники (responsibleId: ФИО):',
    empList,
    '',
    'Доступные отделы/проекты Б24 (groupId: название):',
    depList,
    '',
    'Правила:',
    '1. Выдели из текста только реальные задачи / договорённости / действия. Игнорируй приветствия, повестку, уже созданные задачи (#12345).',
    '2. Если текст описывает одну задачу — верни массив из 1 элемента. Если несколько — нарежь на отдельные чёткие задачи (до 20 шт.).',
    '3. Для каждой задачи сформулируй понятный краткий "title" (до 120 символов, на русском) и содержательное "description" (контекст, требования, ссылки из конспекта; можно пустую строку если всё ясно из названия).',
    '4. Если в тексте упоминается сотрудник (по имени, фамилии или @упоминанию), подставь его числовой responsibleId из списка выше; иначе null.',
    '5. Если понятен проект/отдел из списка выше, подставь числовой groupId; иначе null.',
    '6. Если указан срок («до пятницы», «к 15.12», «завтра»), переведи в формат YYYY-MM-DD относительно сегодняшней даты; иначе null.',
    '7. Верни СТРОГО валидный JSON без пояснений вида: {"tasks":[{"title":"...","description":"...","responsibleId":123|null,"groupId":7|null,"deadline":"YYYY-MM-DD"|null}]}',
  ].join('\n');
}

function parseBothubTasks(
  rawContent: string,
  validEmpIds: Set<number>,
  validGroupIds: Set<number>,
  defaultGroupId: number | null,
): TaskDraft[] {
  const parsed = JSON.parse(extractJsonObject(rawContent));
  let arr: unknown[];
  if (Array.isArray(parsed?.tasks)) {
    arr = parsed.tasks;
  } else if (typeof parsed?.title === 'string') {
    // Совместимость с форматом одиночной задачи { title, description }
    arr = [parsed];
  } else {
    throw new Error('Ответ Bothub не содержит массив tasks');
  }

  const out: TaskDraft[] = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 200) : '';
    if (!title) continue;
    const description = typeof obj.description === 'string' ? obj.description.trim() : '';

    const rawResp = Number(obj.responsibleId);
    const responsibleId = Number.isInteger(rawResp) && validEmpIds.has(rawResp) ? rawResp : null;

    const rawGroup = Number(obj.groupId);
    const groupId = Number.isInteger(rawGroup) && validGroupIds.has(rawGroup) ? rawGroup : defaultGroupId;

    const rawDl = typeof obj.deadline === 'string' ? obj.deadline.trim() : '';
    const deadline = rawDl && isYmd(rawDl) ? rawDl : null;

    out.push({ title, description, responsibleId, groupId, deadline });
    if (out.length >= 25) break;
  }
  if (!out.length) throw new Error('Bothub вернул пустой список задач');
  return out;
}

/**
 * Нарезка заметки/конспекта через Bothub (до 3 попыток, как в ботах) с безопасным fallback на manual.
 */
export async function sliceNoteWithBothub(
  rawText: string,
  employees: SlicerEmployee[],
  departments: SlicerDepartment[],
  opts: { defaultGroupId?: number | null; today?: string; config?: BothubConfig } = {},
): Promise<SliceResult> {
  const cfg = opts.config || getBothubConfig();
  const defaultGroupId = opts.defaultGroupId ?? null;
  const sanitized = sanitizePromptText(rawText);
  if (!sanitized) return { mode: 'manual', tasks: [] };

  if (!cfg.token) {
    return {
      mode: 'manual',
      fallbackReason: 'BOTHUB_TOKEN не задан в .env — использована нарезка по строкам',
      tasks: sliceNoteManual(rawText, employees, departments, defaultGroupId),
    };
  }

  const today = opts.today || todayYmd();
  const validEmpIds = new Set(employees.map((e) => e.id));
  const validGroupIds = new Set(departments.map((d) => d.group_id));
  const systemPrompt = buildSystemPrompt(employees, departments, today);

  const maxAttempts = 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(`${cfg.url}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: cfg.model,
          response_format: { type: 'json_object' },
          max_tokens: cfg.maxTokens,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: sanitized },
          ],
        }),
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText);
        throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
      }
      const data: any = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        throw new Error('Пустой ответ от Bothub');
      }
      const tasks = parseBothubTasks(content, validEmpIds, validGroupIds, defaultGroupId);
      return { mode: 'ai', tasks };
    } catch (e) {
      lastError = e;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }

  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  return {
    mode: 'manual',
    fallbackReason: `Bothub недоступен (${reason}) — использована нарезка по строкам`,
    tasks: sliceNoteManual(rawText, employees, departments, defaultGroupId),
  };
}
