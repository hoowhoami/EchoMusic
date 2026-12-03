export interface HighlightedTextSegment {
  text: string;
  highlighted: boolean;
}

/** 剥离上游文本中的所有标签；服务端 <em> 标记只用于界面高亮，不进入纯文本字段。 */
export const stripTags = (value: string): string => value.replace(/<[^>]*>/g, '');

/** 判断文本是否带服务端命中标记（<em> 可能带属性，大小写不敏感）。 */
export const hasEmphasisMark = (value: string): boolean => /<em(?:\s[^>]*)?>/i.test(value);

// 服务端 tag=em 用 <em> 标记命中的关键词；这里解析为纯文本片段供渲染，上游 HTML 不直接插入 DOM。
export const parseHighlightedText = (raw: string): HighlightedTextSegment[] => {
  const segments: HighlightedTextSegment[] = [];
  const pattern = /<em(?:\s[^>]*)?>([\s\S]*?)<\/em>/gi;
  let lastIndex = 0;
  for (let match = pattern.exec(raw); match; match = pattern.exec(raw)) {
    const plain = stripTags(raw.slice(lastIndex, match.index));
    if (plain) segments.push({ text: plain, highlighted: false });
    const marked = stripTags(match[1] ?? '');
    if (marked) segments.push({ text: marked, highlighted: true });
    lastIndex = match.index + match[0].length;
  }
  const rest = stripTags(raw.slice(lastIndex));
  if (rest) segments.push({ text: rest, highlighted: false });
  return segments;
};
