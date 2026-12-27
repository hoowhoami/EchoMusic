import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const normalize = (source) => source.replace(/\r\n/g, '\n');

test('favorite tabs reserve a fixed minimum slot for every count badge', () => {
  const source = normalize(read('../src/renderer/views/Favorites.vue'));
  const tabsBlock = source.slice(source.indexOf('<TabsList'), source.indexOf('</TabsList>'));
  const slotCount = (tabsBlock.match(/class="count-slot"/g) ?? []).length;
  assert.equal(slotCount, 6, '收藏页六个页签计数都应包裹固定槽位');
  assert.ok(tabsBlock.includes(':count="classificationSongs.length"'));
});

test('plugin tabs keep an empty slot instead of a dash while loading', () => {
  const source = normalize(read('../src/renderer/views/PluginManagement.vue'));
  const tabBlock = source.slice(
    source.indexOf('class="plugin-view-tabs"'),
    source.indexOf('plugin-safe-mode-control'),
  );
  assert.ok(tabBlock.includes('class="count-slot"'));
  assert.ok(
    !tabBlock.includes("'-'") && !tabBlock.includes("'-'"),
    '加载中不应再显示 "-" 导致宽度变化',
  );
  assert.ok(tabBlock.includes(': undefined'));
});

test('count slot style enforces minimum width and badge uses tabular numbers', () => {
  const css = normalize(read('../src/renderer/theme/badges.css'));
  const rule = css.match(/\.count-slot\s*\{([^}]+)\}/);
  assert.ok(rule, '缺少 .count-slot 规则');
  assert.match(rule[1], /min-width:\s*30px/);
  assert.match(rule[1], /flex-shrink:\s*0/);
  assert.match(css, /\.ui-badge,[\s\S]*?font-variant-numeric:\s*tabular-nums/);
});

test('non-song favorite tab badges share loaded and non-zero visibility rules', async () => {
  const { transformSync } = await import('esbuild');
  const source = normalize(read('../src/renderer/views/Favorites.vue'));
  const match = source.match(/const tabBadgeCount =[\s\S]*?;\n/);
  assert.ok(match, '应定义统一的 tabBadgeCount 规则');
  const { code } = transformSync(match[0], { loader: 'ts' });
  const tabBadgeCount = new Function(`${code}; return tabBadgeCount;`)();

  assert.equal(tabBadgeCount(false, 0), undefined, '未加载时不显示 0');
  assert.equal(tabBadgeCount(false, 12), undefined, '未加载时不提前显示误导数量');
  assert.equal(tabBadgeCount(true, 0), undefined, '已加载但为 0 时不冒灰底 0 徽章');
  assert.equal(tabBadgeCount(true, 12), 12, '已加载且非零时显示真实数量');

  const tabsBlock = source.slice(source.indexOf('<TabsList'), source.indexOf('</TabsList>'));
  assert.ok(tabsBlock.includes(':count="classificationSongs.length"'), '歌曲页签原有计数口径不变');
  for (const call of [
    'tabBadgeCount(followedLoaded, followedSingers.length)',
    'tabBadgeCount(followedLoaded, followedUsers.length)',
    'tabBadgeCount(albumsBadgeLoaded, musicAlbums.length)',
    'tabBadgeCount(albumsBadgeLoaded, audiobookAlbums.length)',
    'tabBadgeCount(videosLoaded, videosTotal)',
  ]) {
    assert.ok(tabsBlock.includes(call), `缺少统一页签计数绑定：${call}`);
  }
  assert.ok(!tabsBlock.includes(':count="musicAlbums.length"'));
  assert.ok(!tabsBlock.includes(':count="audiobookAlbums.length"'));

  // 专辑/有声的首轮落定与增量补查行为由 useFavoriteAlbumCategories 行为测试覆盖，
  // 这里仅核对组件绑定到统一徽标就绪状态
  assert.ok(source.includes('albumsBadgeLoaded,'), '专辑与有声徽标应共用 albumsBadgeLoaded');
});
