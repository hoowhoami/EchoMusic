import { classifyFavorites } from '@/utils/favoriteClassificationRules';
import type { Song } from '@/models/song';
import type { ClassificationDefinitionData } from '@/api/favoriteClassifications';
import type { ClassificationFactEntry } from '@/utils/favoriteClassificationRules';

/** 分类仅接收精简快照，不读账号凭证、不做网络请求。 */
self.onmessage = (
  event: MessageEvent<{
    id: number;
    source: Song[];
    definition: ClassificationDefinitionData;
    facts: Map<string, ClassificationFactEntry>;
    selectedKey: string;
    nowSeconds: number;
  }>,
) => {
  const { id, source, definition, facts, selectedKey, nowSeconds } = event.data;
  try {
    const result = classifyFavorites(source, definition, facts, selectedKey, nowSeconds);
    self.postMessage({ id, result });
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : '智能分类整理失败' });
  }
};
