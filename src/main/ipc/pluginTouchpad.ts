import { app, BrowserWindow, type WebContents } from 'electron';
import { ipcRegistry } from './registry';
import { normalizePluginId } from '../plugins/common';
import { getNativeTouchpad, type NativeTouchpadMonitor } from '../native/platform';
import log from '../logger';
import type {
  TouchpadFrame,
  TouchpadSetPausedPayload,
  TouchpadStatus,
  TouchpadSubscribePayload,
  TouchpadSubscribeResult,
  TouchpadUnsubscribePayload,
} from '../../shared/touchpad';

/**
 * 插件原生触控板输入的主进程侧。
 *
 * 原生监听是进程级单例（Raw Input 每个顶层集合只能有一个接收窗口），这里按订阅引用计数：
 * 有活跃（未暂停）订阅时才启动，最后一个活跃订阅离开立即停止，不为看不见的界面读设备。
 * 帧只投递给「所属窗口正处于焦点」的订阅；窗口失焦时补发一帧空触点让插件结束手势。
 */

type Subscription = {
  id: string;
  pluginId: string;
  webContents: WebContents;
  paused: boolean;
  /** 上一帧是否投递过非空触点：失焦/暂停时据此补发一次空帧。 */
  touching: boolean;
};

type Authorize = (pluginId: string) => void;
type OnRevoked = (listener: (pluginIds: string[]) => void) => unknown;

const FRAME_CHANNEL = 'plugins:touchpad:frame';
const MAX_SUBSCRIPTIONS = 32;

const subscriptions = new Map<string, Subscription>();
const trackedOwners = new WeakSet<WebContents>();
let monitor: NativeTouchpadMonitor | null = null;
let monitorError = '';

const keyOf = (webContents: WebContents, subscriptionId: string) =>
  `${webContents.id}:${subscriptionId}`;

const emptyFrame = (frame?: TouchpadFrame): TouchpadFrame => ({
  device: frame?.device ?? '',
  contacts: [],
  widthMm: frame?.widthMm,
  heightMm: frame?.heightMm,
});

const send = (subscription: Subscription, frame: TouchpadFrame) => {
  try {
    subscription.webContents.send(FRAME_CHANNEL, subscription.id, frame);
  } catch (error) {
    log.debug('[PluginTouchpad] 投递触点帧失败:', error);
  }
};

/** 结束进行中的手势：只在上一帧还有触点时补发空帧。 */
const releaseTouch = (subscription: Subscription, frame?: TouchpadFrame) => {
  if (!subscription.touching) return;
  subscription.touching = false;
  if (!subscription.webContents.isDestroyed()) send(subscription, emptyFrame(frame));
};

const isOwnerFocused = (webContents: WebContents) => {
  const owner = BrowserWindow.fromWebContents(webContents);
  return !!owner && !owner.isDestroyed() && owner.isFocused();
};

const dispatchFrame = (frame: TouchpadFrame) => {
  // 原生回调可能在最后一个订阅离开后仍有在途帧。
  if (!monitor) return;
  for (const [key, subscription] of subscriptions) {
    if (subscription.webContents.isDestroyed()) {
      subscriptions.delete(key);
      continue;
    }
    if (subscription.paused) continue;
    if (!isOwnerFocused(subscription.webContents)) {
      releaseTouch(subscription, frame);
      continue;
    }
    // 设备抬手时以 tip:false 的触点收尾、之后停报，不能用触点数判断是否仍在触摸。
    subscription.touching = frame.contacts.some((contact) => contact.tip);
    send(subscription, frame);
  }
};

const countActive = () => {
  let count = 0;
  for (const subscription of subscriptions.values()) {
    if (!subscription.paused && !subscription.webContents.isDestroyed()) count += 1;
  }
  return count;
};

const stopMonitor = () => {
  if (!monitor) return;
  try {
    monitor.stop();
  } catch (error) {
    log.warn('[PluginTouchpad] 停止原生监听失败:', error);
  }
  monitor = null;
  log.info('[PluginTouchpad] 原生监听已停止');
};

/** 按活跃订阅数启停原生监听；启动失败时返回原因。 */
const syncMonitor = (): string => {
  if (countActive() === 0) {
    stopMonitor();
    return '';
  }
  if (monitor) return '';
  const native = getNativeTouchpad();
  if (!native) return '当前平台或原生模块不支持触控板原始输入';
  try {
    monitor = new native.TouchpadMonitor(dispatchFrame);
    monitorError = '';
    log.info('[PluginTouchpad] 原生监听已启动', { subscribers: subscriptions.size });
    return '';
  } catch (error) {
    monitorError = error instanceof Error ? error.message : String(error);
    log.warn('[PluginTouchpad] 启动原生监听失败:', error);
    return monitorError;
  }
};

const removeWhere = (predicate: (subscription: Subscription) => boolean) => {
  let changed = false;
  for (const [key, subscription] of subscriptions) {
    if (!predicate(subscription)) continue;
    releaseTouch(subscription);
    subscriptions.delete(key);
    changed = true;
  }
  if (changed) syncMonitor();
  return changed;
};

const trackOwner = (owner: WebContents) => {
  if (trackedOwners.has(owner)) return;
  trackedOwners.add(owner);
  const ownerId = owner.id;
  const close = () => removeWhere((subscription) => subscription.webContents.id === ownerId);
  owner.once('destroyed', close);
  owner.on('render-process-gone', close);
  owner.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) close();
  });
};

const getStatus = (): TouchpadStatus => {
  const native = getNativeTouchpad();
  if (!native) {
    return {
      supported: false,
      present: false,
      reason: '当前平台或原生模块不支持触控板原始输入',
    };
  }
  let present = false;
  try {
    present = native.hasPrecisionTouchpad() === true;
  } catch (error) {
    log.warn('[PluginTouchpad] 检测触控板失败:', error);
  }
  return {
    supported: true,
    present,
    reason: present ? monitorError || undefined : '未检测到精确式触控板',
  };
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

app.once('before-quit', () => {
  subscriptions.clear();
  stopMonitor();
});

export const registerPluginTouchpadHandlers = (authorize: Authorize, onRevoked: OnRevoked) => {
  // 插件被禁用、卸载、进入安全模式或清单失效时，立即撤销其全部订阅。
  onRevoked((pluginIds) => {
    const ids = new Set(pluginIds.map(normalizePluginId));
    removeWhere((subscription) => ids.has(subscription.pluginId));
  });

  ipcRegistry.registerHandler('plugins:touchpad:status', (_event, pluginId: string) => {
    try {
      authorize(normalizePluginId(pluginId));
    } catch (error) {
      return { supported: false, present: false, reason: errorMessage(error) };
    }
    return getStatus();
  });

  ipcRegistry.registerHandler(
    'plugins:touchpad:subscribe',
    (event, payload: TouchpadSubscribePayload): TouchpadSubscribeResult => {
      const pluginId = normalizePluginId(payload?.pluginId);
      const subscriptionId = String(payload?.subscriptionId || '').trim();
      if (!subscriptionId || subscriptionId.length > 256) {
        return { ok: false, error: '触控板订阅 id 无效' };
      }
      try {
        authorize(pluginId);
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
      const key = keyOf(event.sender, subscriptionId);
      if (!subscriptions.has(key) && subscriptions.size >= MAX_SUBSCRIPTIONS) {
        return { ok: false, error: `触控板订阅不能超过 ${MAX_SUBSCRIPTIONS} 个` };
      }
      trackOwner(event.sender);
      subscriptions.set(key, {
        id: subscriptionId,
        pluginId,
        webContents: event.sender,
        paused: false,
        touching: false,
      });
      const error = syncMonitor();
      if (error) {
        subscriptions.delete(key);
        syncMonitor();
        return { ok: false, error };
      }
      log.info('[PluginTouchpad] 订阅已添加', {
        pluginId,
        subscribers: subscriptions.size,
        webContentsId: event.sender.id,
      });
      return { ok: true };
    },
  );

  ipcRegistry.registerHandler(
    'plugins:touchpad:unsubscribe',
    (event, payload: TouchpadUnsubscribePayload) => {
      const subscriptionId = String(payload?.subscriptionId || '').trim();
      if (!subscriptionId) return false;
      const key = keyOf(event.sender, subscriptionId);
      const removed = subscriptions.delete(key);
      if (removed) syncMonitor();
      return removed;
    },
  );

  ipcRegistry.registerHandler(
    'plugins:touchpad:set-paused',
    (event, payload: TouchpadSetPausedPayload) => {
      const subscriptionId = String(payload?.subscriptionId || '').trim();
      const subscription = subscriptionId
        ? subscriptions.get(keyOf(event.sender, subscriptionId))
        : undefined;
      if (!subscription) return false;
      const paused = payload?.paused === true;
      if (subscription.paused === paused) return true;
      if (paused) releaseTouch(subscription);
      subscription.paused = paused;
      // 恢复时原生监听可能启动失败（例如设备被占用），失败原因已记录在日志与状态里。
      syncMonitor();
      return true;
    },
  );
};

/** 测试与诊断用：当前订阅数与原生监听是否在运行。 */
export const getPluginTouchpadDiagnostics = () => ({
  subscribers: subscriptions.size,
  active: countActive(),
  running: monitor !== null,
});
