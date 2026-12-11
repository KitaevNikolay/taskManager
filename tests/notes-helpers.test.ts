import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checklistProgress,
  extractBitrixTaskUrls,
  htmlToPlainText,
  replaceBitrixTaskUrlWithMention,
  toggleCheckboxInHtml,
} from '../client/src/pages/notesHelpers.ts';

test('htmlToPlainText extracts readable text from TipTap template HTML for FTS5 indexing', () => {
  const html = '<h2>Что сделано</h2><ul><li><p>Задача 1</p></li><li><p>Задача 2</p></li></ul>';
  assert.equal(htmlToPlainText(html), 'Что сделано\nЗадача 1\nЗадача 2');
});

test('checklistProgress counts checked and total task items', () => {
  const html = '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>A</p></li><li data-type="taskItem" data-checked="false"><p>B</p></li><li data-type="taskItem" data-checked="true"><p>C</p></li></ul>';
  assert.deepEqual(checklistProgress(html), { done: 2, total: 3 });
  assert.deepEqual(checklistProgress('<p>Обычный текст</p>'), { done: 0, total: 0 });
});

test('toggleCheckboxInHtml flips only the targeted checkbox index', () => {
  const html = '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>A</p></li><li data-type="taskItem" data-checked="true"><p>B</p></li></ul>';
  const t0 = toggleCheckboxInHtml(html, 0);
  assert.deepEqual(checklistProgress(t0), { done: 2, total: 2 });
  const t1 = toggleCheckboxInHtml(t0, 1);
  assert.deepEqual(checklistProgress(t1), { done: 1, total: 2 });
});

test('extractBitrixTaskUrls and replaceBitrixTaskUrlWithMention convert raw B24 URLs into task chips', () => {
  const url = 'https://portal.keydisk.ru/company/personal/user/370/tasks/task/view/15837/';
  const html = `<p>В б24: <a href="${url}" target="_blank">${url}</a></p>`;
  const found = extractBitrixTaskUrls(html);
  assert.deepEqual(found, [{ url, taskId: 15837 }]);

  const replaced = replaceBitrixTaskUrlWithMention(html, url, 15837, 'Сбор топа пользователей');
  assert.ok(replaced.includes('data-type="mention"'));
  assert.ok(replaced.includes('data-id="15837"'));
  assert.ok(replaced.includes('#15837 Сбор топа пользователей'));
  assert.equal(extractBitrixTaskUrls(replaced).length, 0);
});
