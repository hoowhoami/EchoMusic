import { computed, ref, watch, type Ref } from 'vue';

export type AlbumLike = { listCreateListid?: unknown; id?: unknown };

export const albumCategoryKey = (album: AlbumLike) => String(album.listCreateListid ?? album.id);

interface UseFavoriteAlbumCategoriesOptions {
  albums: Ref<readonly AlbumLike[]>;
  fetchCategories: (ids: string[]) => Promise<Map<string, string>>;
}

/**
 * 收藏页专辑/有声类别回查状态机：
 * - loading 与首轮 settled 归属单一账号代次，换账号立即放开新代次请求且忽略旧代次回调
 * - 首轮落定后增量补查不改 settled，避免专辑/有声徽标在补查期间闪隐
 */
export function useFavoriteAlbumCategories({
  albums,
  fetchCategories,
}: UseFavoriteAlbumCategoriesOptions) {
  // 收藏列表接口不返回专辑类别，只能按专辑 ID 回查：只有明确的 '2' 才算有声，
  // '1'、'0'（混合）和查不到的都按音乐专辑
  const albumCategories = ref<Record<string, '1' | '2'>>({});
  const albumCategoriesLoading = ref(false);
  // 首轮类别回查是否已落定；后续增量补查期间保持 true
  const albumCategoriesSettled = ref(false);
  const albumsListLoaded = ref(false);
  let albumCategoriesGeneration = 0;

  // 只有明确的 '2' 才归有声：还没回查到、接口不可用、值为 '1' 或 '0'（混合）都按音乐专辑，
  // 宁可让有声留在专辑 tab，也不把普通专辑错塞进有声 tab
  const isAudiobookAlbum = (album: AlbumLike) =>
    albumCategories.value[albumCategoryKey(album)] === '2';

  const missingIds = () =>
    Array.from(
      new Set(
        albums.value
          .map((album) => albumCategoryKey(album))
          .filter((id) => id.length > 0 && albumCategories.value[id] === undefined),
      ),
    );

  const fetchMissingAlbumCategories = async () => {
    if (albumCategoriesLoading.value) return;
    const generation = albumCategoriesGeneration;
    albumCategoriesLoading.value = true;
    try {
      while (generation === albumCategoriesGeneration) {
        const ids = missingIds();
        if (!ids.length) {
          // 初始空占位列表不代表收藏列表已完成首轮加载，不提前把首轮标记置 true
          if (albums.value.length > 0 || albumsListLoaded.value) {
            albumCategoriesSettled.value = true;
          }
          return;
        }
        try {
          const categories = await fetchCategories(ids);
          if (generation !== albumCategoriesGeneration) return;
          const next = { ...albumCategories.value };
          for (const id of ids) next[id] = categories.get(id) === '2' ? '2' : '1';
          albumCategories.value = next;
        } catch {
          // 回查失败时未知类别按音乐专辑展示，首轮同样标记落定避免徽标永久隐藏；
          // 后续列表变化仍会触发缺失项补查
          if (generation === albumCategoriesGeneration) {
            albumCategoriesSettled.value = true;
          }
          return;
        }
        // 成功后继续循环补齐本次请求期间新增的缺失专辑，直至空 ids 分支收敛首轮标记
      }
    } finally {
      // 旧代次请求结束时不能关闭新代次请求的 loading 或改动新代次 settled
      if (generation === albumCategoriesGeneration) {
        albumCategoriesLoading.value = false;
      }
    }
  };

  const markAlbumsListLoaded = () => {
    albumsListLoaded.value = true;
    void fetchMissingAlbumCategories();
  };

  const resetAlbumCategories = () => {
    albumCategoriesGeneration += 1;
    albumCategories.value = {};
    albumCategoriesLoading.value = false;
    albumCategoriesSettled.value = false;
    albumsListLoaded.value = false;
  };

  // 收藏列表变化（首次加载、刷新、切换账号）时补齐尚未回查的类别
  watch(
    () => albums.value.map((album) => albumCategoryKey(album)).join(','),
    () => {
      void fetchMissingAlbumCategories();
    },
    { immediate: true },
  );

  // 专辑/有声徽标须等收藏列表拉取完成且首轮类别回查落定后再显示，防止先显 0 或归类跳变；
  // 首轮落定后的增量补查期间保持徽标可见，仅平滑更新归类与数字。
  const albumsBadgeLoaded = computed(() => albumsListLoaded.value && albumCategoriesSettled.value);

  return {
    albumCategories,
    albumCategoriesLoading,
    albumCategoriesSettled,
    albumsListLoaded,
    albumsBadgeLoaded,
    albumCategoryKey,
    isAudiobookAlbum,
    fetchMissingAlbumCategories,
    markAlbumsListLoaded,
    resetAlbumCategories,
  };
}
