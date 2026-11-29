import { onWallpaperFrameModeChange, readWallpaperFrameMode } from './frameContract';
import type { WallpaperFrameMode } from './frameContract';

/**
 * 插件壁纸的帧率门控。
 *
 * 插件自绘的画面（3D 皮肤那类）跑在自己那份文档里，宿主进不去；能做的只有把
 * 当前设定 postMessage 过去，由插件那头自己按 fps 排帧、frozen 时停画。
 * 插件没接这件东西时，宿主连「它到底停没停」都不知道 —— 所以这里还要认 ack：
 * 收到 ack 才认为这块壁纸受控，收不到就告诉主进程，由主进程把窗口收起来让
 * Chromium 停帧（隐藏窗口不出帧，插件也就跑不动了）。
 */
export const PLUGIN_FRAME_CHANNEL = 'echomusic:wallpaper-frame';
export const PLUGIN_FRAME_ACK = 'echomusic:wallpaper-frame-ack';
/** 发出设定后等这么久还没 ack，就认定这个插件不接契约。 */
const ACK_WAIT_MS = 3000;
/** 插件可能随时重载（切皮肤、重进壁纸页），定期补发一次比监听 load 更省心。 */
const REPOST_MS = 2000;

export interface PluginFrameGateOptions {
  /** 壁纸里的插件是否受控；变化时才回调。 */
  onSupportChange?: (supported: boolean) => void;
  /** 发出设定后等多久算「这个插件不接契约」，默认 3 秒；测试里可以调小。 */
  ackWaitMs?: number;
  /** 补发设定的间隔，默认 2 秒。 */
  repostMs?: number;
}

const postMode = (frame: HTMLIFrameElement, mode: WallpaperFrameMode): void => {
  try {
    frame.contentWindow?.postMessage(
      { channel: PLUGIN_FRAME_CHANNEL, fps: mode.fps, frozen: mode.frozen },
      '*',
    );
  } catch {
    // 窗口正在销毁：下一轮再发。
  }
};

/**
 * 页面里的插件画面帧：插件自己把 iframe 插进壁纸页，宿主要发的就是这些帧。
 * 不能按「跨源」来筛——开发时宿主是 http://、插件是 file:// 才算跨源；打包后宿主页面
 * 也是 file://，与插件帧同源，筛完一个都不剩，插件就永远收不到帧率与冻结信号。
 */
export const pluginFrames = (root: Document): HTMLIFrameElement[] =>
  Array.from(root.querySelectorAll('iframe'));

export const startPluginFrameGate = (options: PluginFrameGateOptions = {}): (() => void) => {
  // 认到过 ack 的插件窗口。插件页重载后 contentWindow 会换一个新对象，这里自然
  // 失效，于是又要重新等 ack —— 重载后掉了门控的插件不会被当成受控。
  const acked = new WeakSet<Window>();
  let reported: boolean | null = null;
  let ackTimer: ReturnType<typeof setTimeout> | null = null;

  const report = (value: boolean): void => {
    if (reported === value) return;
    reported = value;
    options.onSupportChange?.(value);
  };

  const clearAckTimer = (): void => {
    if (ackTimer !== null) clearTimeout(ackTimer);
    ackTimer = null;
  };

  // 只要有一个帧回过话就算受控。插件会在壁纸页里插别的 iframe（内嵌视频、统计帧之类），
  // 它们不会回 ack；要求每帧都回话会把这种壁纸误判成不受控，主进程就把它收起来了。
  const anyAcked = (frames: HTMLIFrameElement[]): boolean =>
    frames.some((frame) => {
      const win = frame.contentWindow;
      return win !== null && acked.has(win);
    });

  const sync = (): void => {
    const frames = pluginFrames(document);
    if (!frames.length) {
      // 没插件在画：把状态清掉，下次装上新插件重新判定。
      clearAckTimer();
      reported = null;
      return;
    }
    const mode = readWallpaperFrameMode();
    for (const frame of frames) postMode(frame, mode);
    if (anyAcked(frames)) {
      clearAckTimer();
      report(true);
      return;
    }
    // 还有插件没回话：给它一个反应时间，等不到就报「不受控」。
    if (ackTimer === null) {
      ackTimer = setTimeout(() => {
        ackTimer = null;
        report(false);
      }, ackWaitMs);
    }
  };

  const onMessage = (event: MessageEvent): void => {
    const data = event.data as { channel?: unknown } | null;
    if (!data || data.channel !== PLUGIN_FRAME_ACK) return;
    // 只认页面里那些插件帧发来的 ack。
    const frames = pluginFrames(document);
    const fromPlugin = frames.some((frame) => frame.contentWindow === event.source);
    if (!fromPlugin || !event.source) return;
    acked.add(event.source as Window);
    if (!anyAcked(frames)) return;
    clearAckTimer();
    report(true);
  };

  const ackWaitMs = options.ackWaitMs ?? ACK_WAIT_MS;
  const unsubscribeMode = onWallpaperFrameModeChange(() => sync());
  const timer = setInterval(sync, options.repostMs ?? REPOST_MS);
  window.addEventListener('message', onMessage);
  document.addEventListener('load', sync, true);
  sync();

  return () => {
    clearAckTimer();
    clearInterval(timer);
    unsubscribeMode();
    window.removeEventListener('message', onMessage);
    document.removeEventListener('load', sync, true);
  };
};
