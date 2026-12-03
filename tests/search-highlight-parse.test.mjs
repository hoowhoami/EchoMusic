import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const compile = (path, dependencies = {}) => {
  const module = { exports: {} };
  const code = transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('require', 'module', 'exports', code)(
    (name) => {
      assert.ok(name in dependencies, name);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
};

const { parseHighlightedText, stripTags, hasEmphasisMark } = compile(
  '../src/renderer/utils/highlight.ts',
);
const { withoutSearchHighlights } = compile('../src/shared/searchHighlight.ts');

test('parseHighlightedText splits plain and marked segments in order', () => {
  assert.deepEqual(parseHighlightedText('译名 : <em>寂静之声</em> 现场'), [
    { text: '译名 : ', highlighted: false },
    { text: '寂静之声', highlighted: true },
    { text: ' 现场', highlighted: false },
  ]);
});

test('parseHighlightedText accepts em tags with attributes and upper case', () => {
  assert.deepEqual(parseHighlightedText('<em class="hl">A</em><EM>B</EM>'), [
    { text: 'A', highlighted: true },
    { text: 'B', highlighted: true },
  ]);
});

test('parseHighlightedText strips unclosed and nested markers without leaking HTML', () => {
  assert.deepEqual(parseHighlightedText('A<em>B'), [{ text: 'AB', highlighted: false }]);
  assert.deepEqual(parseHighlightedText('<em>a<em>b</em>c</em>'), [
    { text: 'ab', highlighted: true },
    { text: 'c', highlighted: false },
  ]);
});

test('parseHighlightedText handles empty input and empty markers', () => {
  assert.deepEqual(parseHighlightedText(''), []);
  assert.deepEqual(parseHighlightedText('<em></em>'), []);
  // 结构标签会被直接剥除（当前展示口径：不插入任何上游 HTML）
  assert.deepEqual(parseHighlightedText('A<br>B'), [{ text: 'AB', highlighted: false }]);
});

test('stripTags and hasEmphasisMark share the same tag semantics', () => {
  assert.equal(stripTags('a<b>c</b>'), 'ac');
  assert.equal(hasEmphasisMark('<em class="x">词</em>'), true);
  assert.equal(hasEmphasisMark('<strong>词</strong>'), false);
});

test('withoutSearchHighlights drops query-level highlights and keeps the source object intact', () => {
  const source = { id: '1', title: 'A', auxiliary: '译名 : A', highlights: { album: 'X' } };
  const stripped = withoutSearchHighlights(source);

  assert.notEqual(stripped, source);
  assert.deepEqual(stripped, { id: '1', title: 'A', auxiliary: '译名 : A' });
  assert.deepEqual(source.highlights, { album: 'X' });

  // 没有查询态字段时保持原引用，避免无意义的对象复制
  const plain = { id: '2', title: 'B' };
  assert.equal(withoutSearchHighlights(plain), plain);
});
