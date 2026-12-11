// Создание задачи в Битрикс24 и прикрепление файлов на Диск (пайплайн из digitalTaskBot / marketingTaskBot).
import { callJson, PORTAL_URL } from './bitrix.ts';
import { emit } from './bus.ts';
import { isYmd, mskIso } from './calendar.ts';
import { runRulesFor } from './alerts.ts';
import { refreshTask, syncState } from './sync.ts';

export interface TaskUploadFile {
  name: string;
  /** base64-содержимое файла (без префикса data:...;base64,) */
  content: string;
  type?: string;
}

export interface CreateBitrixTaskInput {
  userId: number;
  title: string;
  description?: string;
  responsibleId: number;
  groupId?: number | null;
  deadline?: string | null; // YYYY-MM-DD (будет поставлено на 18:00 МСК)
  files?: TaskUploadFile[];
}

export interface CreatedBitrixTask {
  taskId: number;
  title: string;
  url: string;
  responsibleId: number;
  groupId: number | null;
  warnings: string[];
}

export function getUploadFolderId(): number | null {
  const raw = (process.env.BITRIX_UPLOAD_FOLDER_ID || process.env.BITRIX24_FOLDER_TO_DOWNLOAND || '').trim();
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function stripDataUrlPrefix(b64: string): string {
  const idx = b64.indexOf(',');
  return b64.startsWith('data:') && idx !== -1 ? b64.slice(idx + 1) : b64;
}

async function uploadFileToDisk(folderId: number, file: TaskUploadFile): Promise<number> {
  const safeName = (file.name || 'attachment.bin').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120);
  const body = await callJson<{ result?: { ID?: number | string } }>('disk.folder.uploadfile', {
    id: folderId,
    data: { NAME: safeName },
    fileContent: [safeName, stripDataUrlPrefix(file.content)],
    generateUniqueName: true,
  });
  const fileId = Number(body?.result?.ID);
  if (!Number.isInteger(fileId) || fileId <= 0) {
    throw new Error(`Диск Б24 не вернул ID файла для «${safeName}»`);
  }
  return fileId;
}

/**
 * Создаёт задачу в Б24, прикрепляет файлы через Диск + UF_TASK_WEBDAV_FILES (обход бага REST v3),
 * затем подтягивает задачу в локальную SQLite и шлёт SSE-событие.
 */
export async function createBitrixTask(input: CreateBitrixTaskInput): Promise<CreatedBitrixTask> {
  const title = input.title.trim().slice(0, 250);
  if (!title) throw new Error('Укажите название задачи');

  const fields: Record<string, unknown> = {
    TITLE: title,
    DESCRIPTION: (input.description || '').trim(),
    RESPONSIBLE_ID: input.responsibleId,
  };
  if (input.groupId && input.groupId > 0) fields.GROUP_ID = input.groupId;
  if (input.deadline && isYmd(input.deadline)) {
    fields.DEADLINE = mskIso(input.deadline, '18:00:00');
  }
  if (syncState.selfUserId > 0) {
    fields.CREATED_BY = syncState.selfUserId;
  }

  const added = await callJson<{ result?: { task?: { id?: string | number }; item?: { id?: string | number }; id?: string | number } }>(
    'tasks.task.add',
    { fields },
  );
  const taskId = Number(added?.result?.task?.id ?? added?.result?.item?.id ?? added?.result?.id);
  if (!Number.isInteger(taskId) || taskId <= 0) {
    throw new Error('Битрикс24 не вернул ID созданной задачи');
  }

  const warnings: string[] = [];
  const files = (input.files || []).filter((f) => f && f.name && f.content);
  if (files.length > 0) {
    const folderId = getUploadFolderId();
    if (!folderId) {
      warnings.push('Вложения не загружены: не задан BITRIX_UPLOAD_FOLDER_ID в .env');
    } else {
      const uploadedIds: number[] = [];
      for (const file of files.slice(0, 10)) {
        try {
          uploadedIds.push(await uploadFileToDisk(folderId, file));
        } catch (e: any) {
          warnings.push(`Файл «${file.name}»: ${e?.message || e}`);
        }
      }
      if (uploadedIds.length > 0) {
        try {
          await callJson('tasks.task.update', {
            taskId,
            fields: {
              UF_TASK_WEBDAV_FILES: uploadedIds.map((id) => `n${id}`),
            },
          });
        } catch (e: any) {
          warnings.push(`Файлы загружены на Диск, но не прикреплены к задаче: ${e?.message || e}`);
        }
      }
    }
  }

  // Подтягиваем задачу в локальную БД (если не получится — задача в Б24 всё равно уже создана)
  try {
    await refreshTask(taskId);
    runRulesFor(input.userId);
    emit({ type: 'tasks', ids: [taskId] });
  } catch {
    // Синхронизация подтянет позже
  }

  const url = input.groupId && input.groupId > 0
    ? `${PORTAL_URL}/workgroups/group/${input.groupId}/tasks/task/view/${taskId}/`
    : `${PORTAL_URL}/company/personal/user/${input.responsibleId}/tasks/task/view/${taskId}/`;

  return {
    taskId,
    title,
    url,
    responsibleId: input.responsibleId,
    groupId: input.groupId && input.groupId > 0 ? input.groupId : null,
    warnings,
  };
}
