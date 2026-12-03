/**
 * 搜索关键词高亮属于一次查询的上下文，不是歌曲的固有属性。
 * 一旦随歌曲集合落库（播放历史、队列快照等），后续任意场景都会显示与当前搜索无关的陈旧高亮，
 * 因此所有持久化入口都应在写入前剥离该字段；读取历史数据时同样可以借此兼容旧数据。
 */
export function withoutSearchHighlights<T extends { highlights?: unknown }>(song: T): T {
  if (song.highlights === undefined) return song;
  const result = { ...song };
  delete result.highlights;
  return result;
}
