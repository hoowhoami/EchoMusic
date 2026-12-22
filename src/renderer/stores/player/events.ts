import type { Song } from '@/models/song';
import type { AbLoopSnapshot } from '../../../shared/abLoop';

/** 播放生命周期事件名 */
export type PlayerEventName =
  | 'trackchange'
  | 'play'
  | 'pause'
  | 'ended'
  | 'seek'
  | 'error'
  | 'timeupdate'
  | 'favoritechange'
  | 'abloopchange';

/** 播放事件统一负载，携带当前播放状态快照，订阅方无需再单独查询 */
export interface PlayerEventPayload {
  /** 事件名 */
  event: PlayerEventName;
  /** 当前曲目快照（可能为空） */
  track: Song | null;
  /** 当前曲目 id（可能为空） */
  trackId: string | null;
  /** 当前播放进度（秒） */
  currentTime: number;
  /** 当前曲目时长（秒） */
  duration: number;
  /** 是否正在播放 */
  isPlaying: boolean;
  /** error 事件的错误码，仅 error 事件存在 */
  error?: string;
  /** 收藏值，仅 favoritechange 事件提供 */
  favorite?: boolean;
  /** 当前曲目是否支持收藏（插件自定义曲目无注册提供方时为 false） */
  favoriteAvailable?: boolean;
  /** 收藏值是否已读取确认；false 表示未知，不应显示为已确认未收藏 */
  favoriteKnown?: boolean;
  /** 是否正在读取收藏状态 */
  favoriteLoading?: boolean;
  /** 是否正在读取或保存（覆盖 favoriteLoading） */
  favoriteBusy?: boolean;
  /** 最近一次收藏读取/保存失败原因 */
  favoriteError?: string;
  /** AB 循环快照，仅 abloopchange 事件提供 */
  abLoop?: AbLoopSnapshot;
}

export type PlayerEventHandler = (payload: PlayerEventPayload) => void;

export interface PlayerEventBus {
  /** 订阅事件，返回退订函数 */
  on: (event: PlayerEventName, handler: PlayerEventHandler) => () => void;
  /** 派发事件 */
  emit: (event: PlayerEventName, payload: PlayerEventPayload) => void;
}

/**
 * 创建播放生命周期事件总线。
 * 随 player store 单例创建，从 App 启动到退出全程存活，不依赖任何视图挂载或插件加载。
 */
export const createPlayerEventBus = (): PlayerEventBus => {
  const handlers = new Map<PlayerEventName, Set<PlayerEventHandler>>();

  const on = (event: PlayerEventName, handler: PlayerEventHandler): (() => void) => {
    let set = handlers.get(event);
    if (!set) {
      set = new Set();
      handlers.set(event, set);
    }
    set.add(handler);
    return () => {
      handlers.get(event)?.delete(handler);
    };
  };

  const emit = (event: PlayerEventName, payload: PlayerEventPayload) => {
    const set = handlers.get(event);
    if (!set || set.size === 0) return;
    // 复制一份，避免回调内退订导致迭代异常；单个 handler 抛错不影响其它订阅方
    for (const handler of Array.from(set)) {
      try {
        handler(payload);
      } catch (error) {
        console.error(`[player-events] 事件 "${event}" 的处理器执行异常`, error);
      }
    }
  };

  return { on, emit };
};
