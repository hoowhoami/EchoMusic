import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatLyricCopyText, type LyricCopyLine } from '../src/renderer/utils/lyricCopy.ts';

const lines: LyricCopyLine[] = [
  { text: ' 第一行 ', translated: ' line one ', romanized: ' dai ichi ' },
  { text: '第二行', translated: 'line two' },
  { text: '   ' },
  { text: '第三行', romanized: 'dai san' },
  { text: '第四行' },
];

test('copy text keeps only primary lines in none mode and trims/filters blanks', () => {
  assert.equal(formatLyricCopyText(lines, 'none'), '第一行\n第二行\n第三行\n第四行');
});

test('copy text appends translation with romanization fallback when translation is missing', () => {
  assert.equal(
    formatLyricCopyText(lines, 'translation'),
    '第一行\nline one\n第二行\nline two\n第三行\ndai san\n第四行',
  );
});

test('copy text appends romanization with translation fallback when romanization is missing', () => {
  assert.equal(
    formatLyricCopyText(lines, 'romanization'),
    '第一行\ndai ichi\n第二行\nline two\n第三行\ndai san\n第四行',
  );
});

test('copy text keeps primary/translation/romanization order in both mode', () => {
  assert.equal(
    formatLyricCopyText(lines, 'both'),
    '第一行\nline one\ndai ichi\n第二行\nline two\n第三行\ndai san\n第四行',
  );
});

test('copy text respects the given line subset order', () => {
  assert.equal(formatLyricCopyText([lines[3], lines[0]], 'none'), '第三行\n第一行');
});

test('copy text returns an empty string when nothing is copyable', () => {
  assert.equal(formatLyricCopyText([], 'both'), '');
  assert.equal(formatLyricCopyText([{ text: '  ' }], 'translation'), '');
});
