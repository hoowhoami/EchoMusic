import {
  computed,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  ref,
  watch,
  type Ref,
} from 'vue';
import { watchUserSession } from '@/utils/watchUserSession';
import { captureUserSession } from '@/utils/userSession';
import {
  PERSONAL_FM_QUEUE_ID,
  getPersonalFmModePresentation,
  getPersonalFmSongPoolPresentation,
  resolveSongQueueKey,
  usePlaylistStore,
  type PersonalFmMode,
  type PersonalFmSongPoolId,
} from '@/stores/playlist';
import { usePlayerStore } from '@/stores/player';
import { useSettingStore } from '@/stores/setting';
import { useUserStore } from '@/stores/user';
import type { Song } from '@/models/song';

/**
 * 私人 FM 主视觉（海报 + 唱片轮转）的共享状态与交互逻辑，
 * 由 PersonalFm 页面与首页推荐卡片共用，避免两份实现的守卫与时序再次漂移。
 *
 * 生命周期契约：
 * - active：组件处于 KeepAlive 激活态（自身或祖先被缓存时为 false）。它决定操作作用域，
 *   失活即作废进行中的预览/起播流程，异步回调不再提交结果或改写忙碌态。
 * - visible：可选的视口可见性（传入 visibilityRoot 时由 IntersectionObserver 驱动）。
 *   只门控尺寸观察、轮转动画与懒加载预览等资源，不作废操作。
 * - 资源（尺寸观察、轮转启用帧、旋转结算定时器）仅在 已挂载 && active && visible 时运行；
 *   从关闭恢复为开启时统一重新调度，隐藏期间的切歌直接同步到当前播放态。
 */

export interface PersonalFmDisc {
  key: string;
  current: boolean;
  track: Song | null;
}

export interface UsePersonalFmHeroOptions {
  /** 传入时按该元素是否进入视口门控资源；不传则挂载后视为始终可见。 */
  visibilityRoot?: Ref<HTMLElement | null>;
}

type ReelLeaveDirection = 'destroy' | 'out';
interface ReelLeavePlan {
  left: number;
  top: number;
  direction: ReelLeaveDirection;
}

/**
 * 按数据（而非 DOM 卸载顺序）判定本次唱片列表变化的离场批次：
 * 旧当前位也离场（切歌把旧唱片挤出、换模式/曲池整批换歌）→ 全部离场唱片滚向销毁点；
 * 只有侧边位离场（宽度收缩）→ 向右滚出并淡出。
 */
export const resolveReelLeave = (
  previous: readonly Pick<PersonalFmDisc, 'key' | 'current'>[],
  next: readonly Pick<PersonalFmDisc, 'key'>[],
): { leaving: string[]; direction: ReelLeaveDirection } => {
  const nextKeys = new Set(next.map((disc) => disc.key));
  const leaving = previous.filter((disc) => !nextKeys.has(disc.key));
  return {
    leaving: leaving.map((disc) => disc.key),
    direction: leaving.some((disc) => disc.current) ? 'destroy' : 'out',
  };
};

/**
 * 从计算样式的 transform 矩阵解析当前旋转角，返回回正动画的起止角度。
 * atan2 落在 (-180, 180]，因此天然走最短路径回到 0°（例如 300° 视作 -60° 正向补回）；
 * 角度几乎为 0 或无法解析时返回 null（无需回正动画）。
 */
export const resolveSpinReturnAngles = (transform: string | null | undefined) => {
  if (!transform || transform === 'none') return null;
  const match = /matrix(?:3d)?\(([^)]+)\)/.exec(transform);
  if (!match) return null;
  const [a, b] = match[1].split(',').map((value) => Number(value.trim()));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const angle = (Math.atan2(b, a) * 180) / Math.PI;
  if (Math.abs(angle) < 0.5) return null;
  return [angle, 0] as const;
};

// 与 next 的 PersonalFmHero 保持一致：唱片行从海报内 160px 处开始，唱片 176px、间距 28px。
const PERSONAL_FM_DISC_START = 160;
const PERSONAL_FM_DISC_WIDTH = 176;
const PERSONAL_FM_DISC_GAP = 28;
export const PERSONAL_FM_DISC_MOTION_MS = 480;
const PERSONAL_FM_SPIN_SETTLE_BUFFER_MS = 32;
// 旧当前唱片补位结束后从停转角度缓动回正的时长。
const PERSONAL_FM_SPIN_RETURN_MS = 420;
// 销毁点：唱片向左滚到唱片行坐标 -128px 时完全被海报遮住（唱片 176px，海报遮到行内约 88px）。
const REEL_DESTROY_LEFT_PX = -128;
const REEL_LEAVE_OUT_PX = 180;
const PERSONAL_FM_SIDEBAR_EXPANDED_WIDTH = 230;
const PREVIEW_FAILURE_MESSAGE = '私人 FM 暂时无法加载';

const resolvePersonalFmSideCount = (width: number) =>
  Math.max(
    0,
    Math.min(
      3,
      Math.floor(
        (width - PERSONAL_FM_DISC_START - PERSONAL_FM_DISC_WIDTH) /
          (PERSONAL_FM_DISC_WIDTH + PERSONAL_FM_DISC_GAP),
      ),
    ),
  );

const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function usePersonalFmHero(options: UsePersonalFmHeroOptions = {}) {
  const playlistStore = usePlaylistStore();
  const playerStore = usePlayerStore();
  const settingStore = useSettingStore();
  const userStore = useUserStore();

  const personalFmLoading = ref(false);
  const personalFmPreloading = ref(false);
  const errorMessage = ref('');
  const personalFmVinylsRef = ref<HTMLElement | null>(null);
  const personalFmDiscRowRef = ref<HTMLElement | null>(null);
  // TransitionGroup 的 template ref 是组件实例，取出真实 DOM 供离场快照与回正动画查找唱片。
  const setPersonalFmDiscRowRef = (value: unknown) => {
    const element = value as { $el?: unknown } | HTMLElement | null;
    personalFmDiscRowRef.value = (
      element && '$el' in element ? element.$el : element
    ) as HTMLElement | null;
  };
  const personalFmVisibleSideCount = ref(3);
  // 首屏/数据恢复期禁用轮转动画；等数据渲染完成两帧后再启用。
  const fmReelAnimated = ref(false);

  let fmReelEnableFrame: number | null = null;
  let personalFmVinylsObserver: ResizeObserver | null = null;
  let intersectionObserver: IntersectionObserver | null = null;
  let personalFmPreviewPromise: Promise<Song | null> | null = null;
  let disposed = false;
  let mounted = false;
  let active = true;
  let visible = !options.visibilityRoot;
  let resourcesOn = false;
  let generation = 0;

  const isResourceActive = () => !disposed && mounted && active && visible;

  const captureScope = () => {
    const token = generation;
    const isSessionCurrent = captureUserSession(userStore);
    return () => !disposed && active && token === generation && isSessionCurrent();
  };
  const capturePlaybackScope = (isCurrent: () => boolean) => {
    const sequence = playerStore.playbackRequestSeq;
    const queueId = playlistStore.activeQueueId;
    return (allowFmActivation = false) =>
      isCurrent() &&
      sequence === playerStore.playbackRequestSeq &&
      (playlistStore.activeQueueId === queueId ||
        (allowFmActivation && playlistStore.activeQueueId === PERSONAL_FM_QUEUE_ID));
  };
  const invalidateOperations = () => {
    generation++;
    personalFmLoading.value = false;
    personalFmPreloading.value = false;
    personalFmPreviewPromise = null;
    errorMessage.value = '';
  };

  const personalFmModeOptions: Array<{ value: PersonalFmMode; label: string }> = [
    { value: 'normal', label: '红心' },
    { value: 'small', label: '小众' },
    { value: 'peak', label: '速览' },
    { value: 'radio', label: '电台' },
  ];
  const personalFmSongPoolOptions: Array<{ value: PersonalFmSongPoolId; label: string }> = [
    { value: 0, label: '口味' },
    { value: 1, label: '风格' },
    { value: 2, label: '探索' },
  ];

  const personalFmQueue = computed(
    () => playlistStore.playbackQueues.find((queue) => queue.id === PERSONAL_FM_QUEUE_ID) ?? null,
  );
  const isLoggedIn = computed(() => userStore.isLoggedIn);
  const personalFmCurrentTrack = computed(() => playlistStore.getPersonalFmPreviewTrack());
  const isPersonalFmActive = computed(() => playlistStore.activeQueueId === PERSONAL_FM_QUEUE_ID);
  const personalFmQueueCurrentTrackId = computed(() =>
    String(personalFmQueue.value?.currentTrackId ?? ''),
  );
  const isPersonalFmCurrentTrackActive = computed(() => {
    const queueTrackId = personalFmQueueCurrentTrackId.value;
    if (!queueTrackId) return false;
    return (
      playerStore.currentSourceQueueId === PERSONAL_FM_QUEUE_ID &&
      String(playerStore.currentTrackId ?? '') === queueTrackId
    );
  });
  const isPersonalFmPlaying = computed(
    () => isPersonalFmCurrentTrackActive.value && playerStore.isPlaying,
  );
  // 切歌请求一旦被播放器接受就立即展示目标曲目（对齐 next 的 presentation intent），
  // 不等 URL 解析/起播提交后才切换；播放失败时随 lastError 回退到已提交曲目。
  const personalFmIntentTrack = computed<Song | null>(() => {
    if (!isPersonalFmActive.value) return null;
    if (playerStore.currentSourceQueueId !== PERSONAL_FM_QUEUE_ID) return null;
    if (playerStore.lastError) return null;
    const targetId = String(playerStore.currentTrackId ?? '');
    if (!targetId || targetId === personalFmQueueCurrentTrackId.value) return null;
    const fromQueue = personalFmQueue.value?.songs.find((song) => String(song.id) === targetId);
    if (fromQueue) return fromQueue;
    const fromBuffer = (playlistStore.personalFmBuffer ?? []).find(
      (song) => String(song.id) === targetId,
    );
    if (fromBuffer) return fromBuffer;
    const preview = personalFmCurrentTrack.value;
    return preview && String(preview.id) === targetId ? preview : null;
  });
  const personalFmNowPlayingTrack = computed(() => {
    if (personalFmIntentTrack.value) return personalFmIntentTrack.value;
    const queue = personalFmQueue.value;
    const queueCurrentTrackId = personalFmQueueCurrentTrackId.value;
    if (queue && queueCurrentTrackId) {
      return (
        queue.songs.find((song) => String(song.id) === queueCurrentTrackId) ??
        personalFmCurrentTrack.value
      );
    }
    return personalFmCurrentTrack.value;
  });
  const personalFmCurrentDisc = computed(
    () => personalFmNowPlayingTrack.value ?? personalFmCurrentTrack.value,
  );
  const isPersonalFmInitialLoading = computed(
    () => (personalFmLoading.value || personalFmPreloading.value) && !personalFmCurrentDisc.value,
  );
  const personalFmSideTracks = computed(() => {
    const current = personalFmCurrentDisc.value;
    const seen = new Set<string>();
    if (current) seen.add(resolveSongQueueKey(current));
    const result: Song[] = [];
    const add = (track: Song | null | undefined) => {
      if (!track || result.length >= 3) return;
      const key = resolveSongQueueKey(track);
      if (seen.has(key)) return;
      seen.add(key);
      result.push(track);
    };
    for (const track of playlistStore.personalFmBuffer ?? []) add(track);
    if (!playlistStore.isPersonalFmSessionResetPending()) {
      const queue = personalFmQueue.value;
      if (queue) {
        for (let index = queue.songs.length - 1; index >= 0; index--) add(queue.songs[index]);
      }
    }
    return result;
  });
  const personalFmVisibleSideTracks = computed(() =>
    personalFmSideTracks.value.slice(0, personalFmVisibleSideCount.value),
  );
  const personalFmDiscs = computed<PersonalFmDisc[]>(() => {
    const discs: PersonalFmDisc[] = [];
    const current = personalFmCurrentDisc.value;
    if (current) {
      const currentKey = resolveSongQueueKey(current);
      discs.push({ key: currentKey, current: true, track: current });
      for (const track of personalFmVisibleSideTracks.value) {
        const key = resolveSongQueueKey(track);
        if (key === currentKey || discs.some((disc) => disc.key === key)) continue;
        discs.push({ key, current: false, track });
      }
    } else if (isPersonalFmInitialLoading.value) {
      const skeletonCount = Math.min(2, personalFmVisibleSideCount.value);
      for (let index = 0; index <= skeletonCount; index++) {
        discs.push({ key: `loading-${index}`, current: index === 0, track: null });
      }
    }
    return discs;
  });
  const hasRenderableDiscs = () =>
    !isPersonalFmInitialLoading.value && personalFmDiscs.value.some((disc) => disc.track);
  const personalFmDiscLabel = (disc: PersonalFmDisc) => {
    const track = disc.track;
    if (!track) return '';
    const title = track.title || track.name || '';
    if (disc.current) return `${isPersonalFmPlaying.value ? '暂停' : '播放'} ${title}`;
    return `播放 ${title} · ${track.artist}`;
  };

  const selectedPersonalFmMode = computed(() => playlistStore.personalFmMode);
  const selectedPersonalFmSongPoolId = computed(() => playlistStore.personalFmSongPoolId);
  const personalFmPresentation = computed(() =>
    getPersonalFmModePresentation(selectedPersonalFmMode.value),
  );
  const personalFmSongPoolPresentation = computed(() =>
    getPersonalFmSongPoolPresentation(selectedPersonalFmSongPoolId.value),
  );
  const selectedModeIndex = computed(() =>
    personalFmModeOptions.findIndex((option) => option.value === selectedPersonalFmMode.value),
  );
  const selectedSongPoolIndex = computed(() =>
    personalFmSongPoolOptions.findIndex(
      (option) => option.value === selectedPersonalFmSongPoolId.value,
    ),
  );

  // ---- 旋转状态机 ----
  // - 旧当前唱片在切歌加载期及补位滚动过程中保持 is-spinning，继续转着换位；
  // - 新当前唱片等补位滚动结束（+1~2 帧缓冲）后才开始旋转，不出现边滚边转；
  // - 旧唱片留作侧边位时从停转角度缓动回正（见下方回正 watch），不一帧跳回 0°；
  // - 同一首内播放/暂停仍立即同步（暂停瞬间回正，与 Next PersonalFmVinyl.updateSpin 一致）。
  const personalFmSpinKey = ref<string | null>(null);
  let personalFmSpinSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPersonalFmTrackKey: string | null = null;
  const personalFmCurrentKey = computed(() => {
    const track = personalFmCurrentDisc.value;
    return track ? resolveSongQueueKey(track) : null;
  });
  // 切歌加载中：播放器已指向新曲目、队列当前位尚未提交，isPersonalFmPlaying 会短暂为 false。
  const isPersonalFmTrackSwitchPending = computed(() => {
    if (!personalFmLoading.value && !playerStore.playbackIsLoading) return false;
    const queueTrackId = personalFmQueueCurrentTrackId.value;
    if (!queueTrackId) return Boolean(personalFmCurrentDisc.value);
    return String(playerStore.currentTrackId ?? '') !== queueTrackId;
  });
  const clearPersonalFmSpinSettle = () => {
    if (personalFmSpinSettleTimer !== null) {
      clearTimeout(personalFmSpinSettleTimer);
      personalFmSpinSettleTimer = null;
    }
  };
  const applySettledPersonalFmSpin = () => {
    const key = personalFmCurrentKey.value;
    personalFmSpinKey.value = key && isPersonalFmPlaying.value ? key : null;
  };
  watch(
    [personalFmCurrentKey, isPersonalFmPlaying, isPersonalFmTrackSwitchPending],
    ([currentKey, playing, switchPending]) => {
      const previousKey = lastPersonalFmTrackKey;
      lastPersonalFmTrackKey = currentKey;
      if (currentKey === previousKey) {
        if (personalFmSpinSettleTimer !== null) return;
        if (!currentKey) {
          personalFmSpinKey.value = null;
          return;
        }
        if (playing) {
          personalFmSpinKey.value = currentKey;
          return;
        }
        if (!switchPending) personalFmSpinKey.value = null;
        return;
      }
      clearPersonalFmSpinSettle();
      if (!currentKey) {
        personalFmSpinKey.value = null;
        return;
      }
      if (!previousKey) {
        personalFmSpinKey.value = playing ? currentKey : null;
        return;
      }
      // 隐藏（KeepAlive 缓存/离开视口/窗口隐藏）或减少动态效果时没有补位动画可等，直接同步。
      const shouldDeferSpin =
        isResourceActive() &&
        typeof document !== 'undefined' &&
        document.visibilityState !== 'hidden' &&
        !prefersReducedMotion();
      if (!shouldDeferSpin) {
        personalFmSpinKey.value = playing ? currentKey : null;
        return;
      }
      // 保留旧 spinKey 让它继续转着换位；新当前唱片等补位滚动结束再开始转。
      personalFmSpinSettleTimer = setTimeout(() => {
        personalFmSpinSettleTimer = null;
        if (isResourceActive()) applySettledPersonalFmSpin();
      }, PERSONAL_FM_DISC_MOTION_MS + PERSONAL_FM_SPIN_SETTLE_BUFFER_MS);
    },
    { flush: 'post', immediate: true },
  );

  // 旋转从旧唱片转交给新唱片时，旧唱片若仍留在唱片行里（小缓冲区下留作侧边位），
  // 移除 is-spinning 会让 CSS 动画的 forwards 角度一帧跳回 0°。pre 时机 DOM 仍带旧类名，
  // 先读出当前角度，渲染后再用 Web Animations 从该角度缓动回正。暂停（→ null）不走这里。
  const findSpinCore = (key: string) => {
    const row = personalFmDiscRowRef.value;
    if (!row || typeof row.querySelectorAll !== 'function') return null;
    for (const node of Array.from(row.querySelectorAll<HTMLElement>('[data-spin-key]'))) {
      if (node.dataset.spinKey === key) return node;
    }
    return null;
  };
  watch(
    personalFmSpinKey,
    (nextKey, previousKey) => {
      if (!previousKey || !nextKey || nextKey === previousKey) return;
      if (!isResourceActive() || prefersReducedMotion() || typeof getComputedStyle !== 'function')
        return;
      const core = findSpinCore(previousKey);
      if (!core || core.closest('.fm-disc-leave-active') || typeof core.animate !== 'function')
        return;
      const angles = resolveSpinReturnAngles(getComputedStyle(core).transform);
      if (!angles) return;
      void nextTick(() => {
        if (
          !core.isConnected ||
          core.classList.contains('is-spinning') ||
          core.closest('.fm-disc-leave-active')
        )
          return;
        core.animate(
          [
            { transform: `translateZ(0) rotate(${angles[0]}deg)` },
            { transform: 'translateZ(0) rotate(0deg)' },
          ],
          { duration: PERSONAL_FM_SPIN_RETURN_MS, easing: 'cubic-bezier(0.33, 1, 0.68, 1)' },
        );
      });
    },
    { flush: 'pre' },
  );

  // ---- 唱片行宽度 → 可见侧边唱片数 ----
  const updatePersonalFmVisibleSideCount = () => {
    const element = personalFmVinylsRef.value;
    if (!element) {
      personalFmVisibleSideCount.value = 3;
      return;
    }
    const width = Number(element.clientWidth) || 0;
    let count = resolvePersonalFmSideCount(width);
    // 窗口窄于侧边栏自动收起阈值时，侧边栏会自动收起临时让出 150px。
    // 用户偏好是展开侧栏时，对第 2 张及以上的侧边位按“侧边栏展开后的稳定宽度”评估，
    // 避免拖宽经过 900px 自动展开时第 3 张先进入又立刻退出；第 1 张侧边位仍按当前实际宽度。
    if (
      count > 1 &&
      !settingStore.sidebarCollapsed &&
      typeof window !== 'undefined' &&
      typeof element.closest === 'function'
    ) {
      const layoutRoot = element.closest('.main-layout');
      const sidebar =
        layoutRoot && typeof layoutRoot.querySelector === 'function'
          ? layoutRoot.querySelector('.sidebar-wrapper')
          : null;
      const renderedSidebarWidth =
        sidebar && typeof sidebar.getBoundingClientRect === 'function'
          ? sidebar.getBoundingClientRect().width
          : Number.NaN;
      if (Number.isFinite(renderedSidebarWidth) && renderedSidebarWidth > 0) {
        const horizontalChrome = window.innerWidth - renderedSidebarWidth - width;
        const stableWidth =
          window.innerWidth - PERSONAL_FM_SIDEBAR_EXPANDED_WIDTH - horizontalChrome;
        count = Math.min(count, Math.max(1, resolvePersonalFmSideCount(stableWidth)));
      }
    }
    personalFmVisibleSideCount.value = count;
  };
  const disconnectVinylsObserver = () => {
    personalFmVinylsObserver?.disconnect();
    personalFmVinylsObserver = null;
  };
  const bindVinylsObserver = () => {
    disconnectVinylsObserver();
    if (!isResourceActive()) return;
    updatePersonalFmVisibleSideCount();
    if (typeof ResizeObserver !== 'undefined' && personalFmVinylsRef.value) {
      const observer = new ResizeObserver(() => {
        if (isResourceActive() && personalFmVinylsObserver === observer)
          updatePersonalFmVisibleSideCount();
      });
      personalFmVinylsObserver = observer;
      observer.observe(personalFmVinylsRef.value);
    }
  };

  // ---- 离场动画 ----
  // pre 时机（DOM 仍是旧布局）按数据判定离场批次并快照离场唱片的真实位置；
  // leave 钩子在元素被 leave-active 设为 absolute 后把位置写回，再从原位播放动画。
  // 不依赖 Vue 按索引卸载的顺序或微任务时序。
  const reelLeavePlans = new WeakMap<Element, ReelLeavePlan>();
  watch(
    personalFmDiscs,
    (next, previous) => {
      if (!previous || !fmReelAnimated.value || !isResourceActive()) return;
      const { leaving, direction } = resolveReelLeave(previous, next);
      if (!leaving.length) return;
      const row = personalFmDiscRowRef.value;
      if (!row || typeof row.getBoundingClientRect !== 'function') return;
      const leavingKeys = new Set(leaving);
      const rowRect = row.getBoundingClientRect();
      for (const child of Array.from(row.children) as HTMLElement[]) {
        const key = child.dataset?.discKey;
        // 上一批仍在离场中的同 key 元素不重复登记。
        if (!key || !leavingKeys.has(key) || child.classList.contains('fm-disc-leave-active'))
          continue;
        const rect = child.getBoundingClientRect();
        reelLeavePlans.set(child, {
          left: rect.left - rowRect.left,
          top: rect.top - rowRect.top,
          direction,
        });
      }
    },
    { flush: 'pre' },
  );
  const onReelLeave = (el: Element, done: () => void) => {
    const node = el as HTMLElement;
    const plan = reelLeavePlans.get(el);
    reelLeavePlans.delete(el);
    if (
      !fmReelAnimated.value ||
      !isResourceActive() ||
      prefersReducedMotion() ||
      typeof node.animate !== 'function'
    ) {
      done();
      return;
    }
    if (plan) {
      node.style.left = `${plan.left}px`;
      node.style.top = `${plan.top}px`;
      node.style.margin = '0';
    }
    const direction =
      plan?.direction ?? (node.classList.contains('is-current') ? 'destroy' : 'out');
    const keyframes =
      direction === 'destroy'
        ? [
            { transform: 'translateX(0)', opacity: 1 },
            {
              // 所有离场唱片收敛到同一个行坐标销毁点（海报下方）。
              transform: `translateX(${REEL_DESTROY_LEFT_PX - (plan?.left ?? 0)}px)`,
              opacity: 1,
            },
          ]
        : [
            { transform: 'translateX(0)', opacity: 1 },
            { transform: `translateX(${REEL_LEAVE_OUT_PX}px)`, opacity: 0 },
          ];
    const animation = node.animate(keyframes, {
      duration: PERSONAL_FM_DISC_MOTION_MS,
      easing: 'ease-in-out',
      fill: 'forwards',
    });
    animation.onfinish = () => done();
    animation.oncancel = () => done();
  };

  const cancelReelAnimationSchedule = () => {
    if (fmReelEnableFrame !== null) {
      cancelAnimationFrame(fmReelEnableFrame);
      fmReelEnableFrame = null;
    }
  };
  // 等首屏/恢复数据完成渲染两帧后再启用轮转动画，慢网下首屏曲目替换不会被当成切歌。
  const scheduleReelAnimation = () => {
    if (!isResourceActive() || fmReelAnimated.value || fmReelEnableFrame !== null) return;
    if (typeof requestAnimationFrame !== 'function') {
      fmReelAnimated.value = true;
      return;
    }
    fmReelEnableFrame = requestAnimationFrame(() => {
      fmReelEnableFrame = requestAnimationFrame(() => {
        fmReelEnableFrame = null;
        if (isResourceActive()) fmReelAnimated.value = true;
      });
    });
  };

  // ---- 操作 ----
  // 展示列表与 store 短暂失步时（例如并发预览重置替换了 buffer），补进 FM 队列，
  // 避免 playPersonalFmTrack 的候选校验失败后静默丢掉这次点击。
  const ensurePersonalFmTrackPlayable = (track: Song) => {
    const key = resolveSongQueueKey(track);
    const queue = playlistStore.getQueueById(PERSONAL_FM_QUEUE_ID);
    const inQueue = queue?.songs.some((item) => resolveSongQueueKey(item) === key) ?? false;
    const inBuffer = (playlistStore.personalFmBuffer ?? []).some(
      (item) => resolveSongQueueKey(item) === key,
    );
    if (inQueue || inBuffer) return;
    playlistStore.activatePersonalFmTrack(track);
  };
  const playCurrentPersonalFm = async () => {
    await playerStore.playPersonalFmTrack();
  };
  const resumeCurrentPersonalFm = async () => {
    const targetTrack = personalFmCurrentDisc.value ?? personalFmCurrentTrack.value;
    if (!targetTrack) return false;
    await playerStore.playPersonalFmTrack(targetTrack);
    return true;
  };

  const handlePlayPersonalFm = async () => {
    if (disposed || !active || !isLoggedIn.value || personalFmLoading.value) return;
    const isCurrent = captureScope();
    const isPlaybackCurrent = capturePlaybackScope(isCurrent);
    const resetPending = playlistStore.isPersonalFmSessionResetPending();
    if (
      isPersonalFmCurrentTrackActive.value &&
      personalFmQueue.value?.songs.length &&
      !resetPending
    ) {
      await playerStore.togglePlay();
      return;
    }
    personalFmLoading.value = true;
    try {
      if (resetPending && personalFmPreviewPromise) {
        await personalFmPreviewPromise;
        if (!isPlaybackCurrent()) return;
      }
      const latestResetPending = playlistStore.isPersonalFmSessionResetPending();
      if (!latestResetPending) {
        const resumed = await resumeCurrentPersonalFm();
        if (resumed) return;
      }
      const ready = await playlistStore.startPersonalFm({
        fresh: true,
        mode: selectedPersonalFmMode.value,
        recreate: latestResetPending,
        retainBuffer: latestResetPending,
        isCurrent: () => isPlaybackCurrent(true),
      });
      if (!ready || !isPlaybackCurrent(true)) return;
      await playCurrentPersonalFm();
    } finally {
      if (isCurrent()) personalFmLoading.value = false;
    }
  };

  const handleSelectPersonalFmTrack = async (track: Song) => {
    if (disposed || !active || !isLoggedIn.value || personalFmLoading.value) return;
    const isCurrent = captureScope();
    const isPlaybackCurrent = capturePlaybackScope(isCurrent);
    const targetId = String(track.id ?? '');
    if (!targetId) return;
    if (isPersonalFmActive.value && String(playerStore.currentTrackId ?? '') === targetId) {
      if (!playerStore.isPlaying) await playerStore.togglePlay();
      return;
    }
    personalFmLoading.value = true;
    try {
      if (playlistStore.isPersonalFmSessionResetPending()) {
        const ready = await playlistStore.startPersonalFm({
          fresh: true,
          mode: selectedPersonalFmMode.value,
          recreate: true,
          // 保留预览 buffer：点击的唱片就在其中。清空 buffer 会重新拉一批歌并忽略点击目标，
          // 拉取期间还会因没有可展示曲目退化成骨架唱片（看起来就是三张黑色唱片且点不动）。
          retainBuffer: true,
          isCurrent: () => isPlaybackCurrent(true),
        });
        if (!ready || !isPlaybackCurrent(true)) return;
      }
      ensurePersonalFmTrackPlayable(track);
      await playerStore.playPersonalFmTrack(track);
    } finally {
      if (isCurrent()) personalFmLoading.value = false;
    }
  };

  const handlePersonalFmDiscClick = (disc: PersonalFmDisc) => {
    if (!disc.track) return;
    if (disc.current) void handlePlayPersonalFm();
    else void handleSelectPersonalFmTrack(disc.track);
  };

  // 换模式/换曲池共用：重置预览成功且原本在播 FM 时接着播放新会话。
  const switchPreview = async (
    request: { mode: PersonalFmMode; songPoolId: PersonalFmSongPoolId },
    action: 'login' | 'change_song_pool',
  ) => {
    const isCurrent = captureScope();
    const isPlaybackCurrent = capturePlaybackScope(isCurrent);
    const wasActive = isPersonalFmActive.value;
    errorMessage.value = '';
    personalFmLoading.value = true;
    try {
      const preview = await playlistStore.resetPersonalFmPreview({ ...request, action });
      if (!preview) {
        if (isCurrent()) errorMessage.value = PREVIEW_FAILURE_MESSAGE;
        return;
      }
      if (wasActive && isPersonalFmActive.value && isPlaybackCurrent()) {
        await playCurrentPersonalFm();
      }
    } finally {
      if (isCurrent()) personalFmLoading.value = false;
    }
  };
  const handleChangePersonalFmMode = async (mode: PersonalFmMode) => {
    if (
      disposed ||
      !active ||
      !isLoggedIn.value ||
      personalFmLoading.value ||
      mode === selectedPersonalFmMode.value
    )
      return;
    await switchPreview({ mode, songPoolId: selectedPersonalFmSongPoolId.value }, 'login');
  };
  const handleChangePersonalFmSongPool = async (songPoolId: PersonalFmSongPoolId) => {
    if (
      disposed ||
      !active ||
      !isLoggedIn.value ||
      personalFmLoading.value ||
      songPoolId === selectedPersonalFmSongPoolId.value
    )
      return;
    await switchPreview({ mode: selectedPersonalFmMode.value, songPoolId }, 'change_song_pool');
  };
  const selectSongPoolTab = (index: number) => {
    const option = personalFmSongPoolOptions[index];
    if (option) void handleChangePersonalFmSongPool(option.value);
  };
  const selectFmModeTab = (index: number) => {
    const option = personalFmModeOptions[index];
    if (option) void handleChangePersonalFmMode(option.value);
  };

  const handleDislikePersonalFm = async () => {
    const currentTrack = personalFmNowPlayingTrack.value ?? personalFmCurrentTrack.value;
    if (disposed || !active || !isLoggedIn.value || personalFmLoading.value || !currentTrack)
      return;
    const isCurrent = captureScope();
    errorMessage.value = '';
    personalFmLoading.value = true;
    try {
      if (!isPersonalFmActive.value || !playerStore.currentTrackId) {
        const preview = await playlistStore.resetPersonalFmPreview({
          mode: selectedPersonalFmMode.value,
          songPoolId: selectedPersonalFmSongPoolId.value,
          action: 'login',
        });
        if (!preview && isCurrent()) errorMessage.value = PREVIEW_FAILURE_MESSAGE;
        return;
      }
      await playerStore.dislikePersonalFm();
    } finally {
      if (isCurrent()) personalFmLoading.value = false;
    }
  };

  const preloadPersonalFmPreview = () => {
    if (disposed || !active || !isLoggedIn.value) return Promise.resolve(null);
    if (personalFmPreviewPromise) return personalFmPreviewPromise;
    const isCurrent = captureScope();
    personalFmPreloading.value = true;
    errorMessage.value = '';
    const request = playlistStore
      .resetPersonalFmPreview({
        mode: selectedPersonalFmMode.value,
        songPoolId: selectedPersonalFmSongPoolId.value,
        preserveQueue: true,
        action: 'login',
      })
      .then((preview) => {
        if (isCurrent() && !preview) errorMessage.value = PREVIEW_FAILURE_MESSAGE;
        return preview;
      })
      .finally(() => {
        if (isCurrent() && personalFmPreviewPromise === request) {
          personalFmPreloading.value = false;
          personalFmPreviewPromise = null;
        }
      });
    personalFmPreviewPromise = request;
    return request;
  };
  const ensurePreview = () => {
    if (
      disposed ||
      !active ||
      !isLoggedIn.value ||
      personalFmLoading.value ||
      personalFmPreloading.value
    )
      return;
    if (
      !personalFmCurrentTrack.value ||
      (playlistStore.isPersonalFmSessionResetPending() && !playlistStore.personalFmBuffer.length)
    ) {
      void preloadPersonalFmPreview();
    }
  };
  const retryPreview = () => {
    errorMessage.value = '';
    void preloadPersonalFmPreview();
  };

  // ---- 生命周期 ----
  // 资源开关只在状态真正翻转时执行一次；恢复时补齐所有可能在隐藏期间被取消的调度。
  const syncResources = () => {
    const next = isResourceActive();
    if (next === resourcesOn) return;
    resourcesOn = next;
    if (next) {
      ensurePreview();
      bindVinylsObserver();
      if (hasRenderableDiscs()) scheduleReelAnimation();
      // 隐藏期间的切歌/暂停没有动画可看，恢复时直接同步到当前播放态。
      lastPersonalFmTrackKey = personalFmCurrentKey.value;
      applySettledPersonalFmSpin();
    } else {
      cancelReelAnimationSchedule();
      clearPersonalFmSpinSettle();
      disconnectVinylsObserver();
    }
  };
  const setActive = (value: boolean) => {
    if (disposed || active === value) return;
    active = value;
    if (!value) invalidateOperations();
    syncResources();
  };
  const setVisible = (value: boolean) => {
    if (disposed || visible === value) return;
    visible = value;
    syncResources();
  };

  watchUserSession(userStore, invalidateOperations, { flush: 'sync' });
  watchUserSession(userStore, () => {
    if (isResourceActive() && isLoggedIn.value) void preloadPersonalFmPreview();
  });
  watch(personalFmVinylsRef, bindVinylsObserver);
  watch(
    () =>
      [isPersonalFmInitialLoading.value, personalFmDiscs.value.some((disc) => disc.track)] as const,
    ([loading, hasTrack]) => {
      if (!loading && hasTrack) scheduleReelAnimation();
    },
    { flush: 'post' },
  );

  onMounted(() => {
    mounted = true;
    const root = options.visibilityRoot?.value;
    if (options.visibilityRoot) {
      if (root && typeof IntersectionObserver !== 'undefined') {
        intersectionObserver = new IntersectionObserver((entries) => {
          const entry = entries[entries.length - 1];
          setVisible(entry?.isIntersecting ?? true);
        });
        intersectionObserver.observe(root);
      } else {
        visible = true;
      }
    }
    syncResources();
  });
  // 页面自身或祖先（首页卡片随首页）被 KeepAlive 缓存/恢复。
  onDeactivated(() => setActive(false));
  onActivated(() => setActive(true));
  onBeforeUnmount(() => {
    disposed = true;
    active = false;
    intersectionObserver?.disconnect();
    intersectionObserver = null;
    invalidateOperations();
    cancelReelAnimationSchedule();
    clearPersonalFmSpinSettle();
    disconnectVinylsObserver();
    resourcesOn = false;
  });

  return {
    // 状态
    personalFmLoading,
    personalFmPreloading,
    errorMessage,
    personalFmVinylsRef,
    personalFmDiscRowRef,
    setPersonalFmDiscRowRef,
    personalFmVisibleSideCount,
    fmReelAnimated,
    personalFmSpinKey,
    // 派生数据
    isLoggedIn,
    personalFmQueue,
    personalFmCurrentTrack,
    personalFmNowPlayingTrack,
    personalFmCurrentDisc,
    isPersonalFmActive,
    isPersonalFmPlaying,
    isPersonalFmInitialLoading,
    personalFmDiscs,
    personalFmDiscLabel,
    personalFmModeOptions,
    personalFmSongPoolOptions,
    selectedPersonalFmMode,
    selectedPersonalFmSongPoolId,
    selectedModeIndex,
    selectedSongPoolIndex,
    personalFmPresentation,
    personalFmSongPoolPresentation,
    // 交互
    onReelLeave,
    handlePlayPersonalFm,
    handleSelectPersonalFmTrack,
    handlePersonalFmDiscClick,
    handleChangePersonalFmMode,
    handleChangePersonalFmSongPool,
    handleDislikePersonalFm,
    selectSongPoolTab,
    selectFmModeTab,
    preloadPersonalFmPreview,
    retryPreview,
  };
}
