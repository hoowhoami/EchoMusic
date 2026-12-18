export type LyricCopyMode = 'none' | 'translation' | 'romanization' | 'both';

export interface LyricCopyLine {
  text: string;
  translated?: string;
  romanized?: string;
}

export const getSecondaryText = (line: LyricCopyLine, mode: LyricCopyMode): string => {
  const romanized = line.romanized?.trim() ?? '';
  const translated = line.translated?.trim() ?? '';
  if (mode === 'both') {
    const parts = [translated, romanized].filter(Boolean);
    return parts.join(' / ');
  }
  if (mode === 'romanization') return romanized || translated;
  if (mode === 'translation') return translated || romanized;
  return '';
};

/**
 * 将歌词行按显示模式拼成可复制的纯文本。
 * 页面整首复制与歌词复制弹窗共用同一套规则，保证输出格式一致：
 * - none：仅原文；
 * - translation / romanization：原文一行 + 副文本一行（缺失时回退到另一种副文本）；
 * - both：原文、译文、音译各占一行，空项忽略。
 */
export const formatLyricCopyText = (lines: LyricCopyLine[], mode: LyricCopyMode): string => {
  return lines
    .map((line) => {
      const primary = line.text.trim();
      if (mode === 'none') return primary;
      if (mode === 'both') {
        const translated = line.translated?.trim() ?? '';
        const romanized = line.romanized?.trim() ?? '';
        const parts = [primary, translated, romanized].filter(Boolean);
        return parts.join('\n');
      }
      const secondary = getSecondaryText(line, mode);
      return secondary ? `${primary}\n${secondary}` : primary;
    })
    .filter(Boolean)
    .join('\n');
};
