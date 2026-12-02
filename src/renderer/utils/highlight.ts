export interface HighlightedTextSegment {
  text: string;
  highlighted: boolean;
}

// 服务端 tag=em 用 <em> 标记命中的关键词；这里解析为纯文本片段供渲染，上游 HTML 不直接插入 DOM。
export const parseHighlightedText = (raw: string): HighlightedTextSegment[] => {
  const stripTags = (value: string) => value.replace(/<[^>]*>/g, '');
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
