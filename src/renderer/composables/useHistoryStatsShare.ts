import { nextTick, ref, type Ref } from 'vue';
import {
  prepareStatsClone,
  rasterizeStatsStage,
  waitForStatsImages,
} from '@/utils/historyStatsShare';

/** 分享编排的显式依赖：便于在 smoke 中注入替身，避免加载整页业务仓库。 */
export interface HistoryStatsShareOptions {
  /** 统计内容组件实例引用，导出时经 $el 取真实根节点。 */
  historyStatsRef: Ref<{ $el?: Element } | null>;
  toastStore: {
    unavailable: (target?: string) => void;
    actionCompleted: (action?: string) => void;
    actionFailed: (action?: string) => void;
  };
  /** 仅用于导出背景选择，不依赖主题 store 的实现。 */
  themeStore: { isDark: boolean };
  getSharerName: () => string;
  formatTimestamp?: (date?: Date) => string;
  rasterizeStatsStage?: typeof rasterizeStatsStage;
  waitForStatsImages?: typeof waitForStatsImages;
  prepareStatsClone?: typeof prepareStatsClone;
  /** 测试可注入分享桥接；默认读取 preload 暴露的 window.electron.share。 */
  getShareBridge?: () => Window['electron']['share'];
}

const STAGE_PADDING = 16;
const FALLBACK_STAGE_MIN_WIDTH = 760;
const FALLBACK_STAGE_MAX_WIDTH = 1180;

export const formatHistoryShareTimestamp = (date = new Date()) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}`;
};

const waitForAnimationFrame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

const waitForPaint = async () => {
  await waitForAnimationFrame();
  await waitForAnimationFrame();
};

/**
 * 导出舞台宽度按统计根节点的真实渲染宽度重建：
 * 统计组件的窄屏/紧凑/并排断点都由容器宽度驱动，若舞台另取固定区间，
 * 克隆节点保留的布局类名会与实际宽度不匹配，导致导出与页面布局不一致。
 */
const resolveStageWidth = (statsRootEl: HTMLElement) => {
  const measured = statsRootEl.getBoundingClientRect().width;
  if (Number.isFinite(measured) && measured >= 1) return Math.max(1, Math.round(measured));
  return Math.round(
    Math.min(FALLBACK_STAGE_MAX_WIDTH, Math.max(FALLBACK_STAGE_MIN_WIDTH, window.innerWidth - 32)),
  );
};

const createStatsCaptureStage = (
  shareText: { title: string; updatedAt: string },
  statsRootEl: HTMLElement,
  themeStore: { isDark: boolean },
  prepareClone: typeof prepareStatsClone,
) => {
  const rootWidth = resolveStageWidth(statsRootEl);
  const stage = document.createElement('div');
  stage.className = 'history-share-capture-stage';
  Object.assign(stage.style, {
    position: 'fixed',
    // 高清导出只借助离屏节点布局，不覆盖当前页面，也不按视口高度缩小。
    left: '-100000px',
    top: '0',
    zIndex: '2147483647',
    boxSizing: 'border-box',
    width: `${rootWidth + STAGE_PADDING * 2}px`,
    padding: `${STAGE_PADDING}px`,
    // 导出背景独立于窗口透明度；主题底色即使带 alpha，也有实色底板承接。
    background: `linear-gradient(var(--surface-main-base), var(--surface-main-base)), ${themeStore.isDark ? '#18181b' : '#ffffff'}`,
    pointerEvents: 'none',
    transformOrigin: 'top left',
    visibility: 'visible',
  });

  const header = document.createElement('div');
  Object.assign(header.style, {
    display: 'flex',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    gap: '16px',
    marginBottom: '14px',
    padding: '2px 2px 0',
  });

  const title = document.createElement('div');
  title.textContent = shareText.title;
  Object.assign(title.style, {
    minWidth: '0',
    color: 'var(--color-text-main)',
    fontSize: '22px',
    fontWeight: '800',
    lineHeight: '1.2',
  });

  const updatedAt = document.createElement('div');
  updatedAt.textContent = `更新时间：${shareText.updatedAt}`;
  Object.assign(updatedAt.style, {
    flex: '0 0 auto',
    color: 'var(--color-text-secondary)',
    fontSize: '12px',
    fontWeight: '700',
    lineHeight: '1.4',
    opacity: '0.78',
    whiteSpace: 'nowrap',
  });

  header.append(title, updatedAt);
  stage.appendChild(header);

  const clone = statsRootEl.cloneNode(true) as HTMLElement;
  clone.classList.add('is-share-capture');
  prepareClone(clone);
  stage.appendChild(clone);
  document.body.appendChild(stage);
  return stage;
};

const captureStageToClipboard = async (
  stage: HTMLElement,
  getShareBridge: () => Window['electron']['share'],
) => {
  const capture = getShareBridge()?.captureRectToClipboard;
  if (!capture) return false;

  const margin = 16;
  const viewportWidth = Math.max(1, window.innerWidth || document.documentElement.clientWidth);
  const viewportHeight = Math.max(1, window.innerHeight || document.documentElement.clientHeight);
  if (viewportWidth <= margin * 2 || viewportHeight <= margin * 2) return false;
  const scale = Math.min(
    1,
    (viewportWidth - margin * 2) / Math.max(1, stage.offsetWidth),
    (viewportHeight - margin * 2) / Math.max(1, stage.offsetHeight),
  );

  stage.style.left = `${margin}px`;
  stage.style.top = `${margin}px`;
  stage.style.transform = `scale(${scale})`;
  stage.style.visibility = 'visible';
  await waitForPaint();

  const rect = stage.getBoundingClientRect();
  const x = Math.max(0, Math.ceil(rect.left));
  const y = Math.max(0, Math.ceil(rect.top));
  const width = Math.max(1, Math.min(viewportWidth - x, Math.floor(rect.right) - x));
  const height = Math.max(1, Math.min(viewportHeight - y, Math.floor(rect.bottom) - y));

  return capture({ x, y, width, height });
};

const copyStatsStageToClipboard = async (
  stage: HTMLElement,
  options: Required<Pick<HistoryStatsShareOptions, 'rasterizeStatsStage'>>,
  getShareBridge: () => Window['electron']['share'],
) => {
  const copyImage = getShareBridge()?.copyImageToClipboard;
  if (copyImage) {
    try {
      const raster = await options.rasterizeStatsStage(stage);
      // 写入交由主进程回读校验，避免系统剪贴板被占用时误报成功。
      if (await copyImage(raster.dataUrl)) return true;
    } catch (error) {
      console.warn('[history-share] 高清图片生成失败，回退为统计区域截图', error);
    }
  }
  return captureStageToClipboard(stage, getShareBridge);
};

/**
 * 创建“分享听歌统计”编排：取真实统计 DOM、重建离屏舞台、等待资源、
 * 优先生成高清 PNG，失败时回退为当前窗口区域截图。
 */
export const createHistoryStatsShare = (options: HistoryStatsShareOptions) => {
  const sharingStats = ref(false);
  const formatTimestamp = options.formatTimestamp ?? formatHistoryShareTimestamp;
  const prepareClone = options.prepareStatsClone ?? prepareStatsClone;
  const waitImages = options.waitForStatsImages ?? waitForStatsImages;
  const getShareBridge =
    options.getShareBridge ?? (() => window.electron?.share as Window['electron']['share']);
  const rasterize =
    options.rasterizeStatsStage ??
    (rasterizeStatsStage as NonNullable<HistoryStatsShareOptions['rasterizeStatsStage']>);

  const buildShareText = () => ({
    title: `${options.getSharerName()} 的听歌统计`,
    updatedAt: formatTimestamp(),
  });

  const handleShareStats = async () => {
    if (sharingStats.value) return;
    const share = getShareBridge();
    if (!share?.copyImageToClipboard && !share?.captureRectToClipboard) {
      options.toastStore.unavailable('听歌统计');
      return;
    }

    sharingStats.value = true;
    let stage: HTMLElement | null = null;
    try {
      await nextTick();
      const statsRootEl = options.historyStatsRef.value?.$el;
      if (!(statsRootEl instanceof HTMLElement)) {
        options.toastStore.actionFailed('复制听歌统计');
        return;
      }
      stage = createStatsCaptureStage(
        buildShareText(),
        statsRootEl,
        options.themeStore,
        prepareClone,
      );
      await waitImages(stage);
      await waitForPaint();
      const copied = await copyStatsStageToClipboard(
        stage,
        { rasterizeStatsStage: rasterize },
        getShareBridge,
      );
      if (copied) {
        options.toastStore.actionCompleted('听歌统计已复制');
      } else {
        options.toastStore.actionFailed('复制听歌统计');
      }
    } catch {
      options.toastStore.actionFailed('复制听歌统计');
    } finally {
      stage?.remove();
      sharingStats.value = false;
    }
  };

  return { sharingStats, handleShareStats };
};
