/**
 * 小米音箱原生桥与账号会话运行时：
 * - 加载 `echo-xiaomi-cast.node` 并接入原生日志桥；
 * - 管理扫码 / passToken 登录、登录限速、加密凭据持久化与自动续期后的回写；
 * - 作为 `XiaomiControlLike` 注入 `OutputHost`（提供设备列表、播放/暂停/音量/状态控制）。
 *
 * 渲染层永远拿不到 serviceToken / passToken 原文。
 */
import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import log from '../logger';
import { getKvStorage } from '../storage/kv';
import { registerNativeLogHandler, type NativeLogCapableAddon } from '../native/logging';
import {
  parsePassTokenInput,
  remainingLoginLockSeconds,
  type XiaomiAuthMode,
  type XiaomiAuthStatus,
  type XiaomiCastPrefs,
  type XiaomiDeviceInfo,
  type XiaomiLoginViewResult,
  type XiaomiQrPollState,
  type XiaomiQrPollView,
  type XiaomiQrStartResult,
} from '../../shared/xiaomiCast';
import type { XiaomiControlLike, XiaomiPlayStatusSample } from '../mediaTransport/xiaomiAdapter';
import { XiaomiAuthStore, type StoredXiaomiCredentials } from './xiaomiAuthStore';

interface NativeCredentials {
  userId: string;
  serviceToken: string;
  ssecurity: string;
  passToken: string;
  cUserId: string;
  deviceId: string;
  obtainedAtMs: number;
}

export interface XiaomiNativeAddon extends NativeLogCapableAddon {
  startQrLogin(): Promise<{
    sessionId: string;
    qrImageUrl: string;
    loginUrl: string;
  }>;
  pollQrLogin(
    sessionId: string,
  ): Promise<{ state: string; message: string; credentials?: NativeCredentials }>;
  cancelQrLogin(sessionId: string): Promise<void>;
  loginWithPassToken(
    userId: string,
    passToken: string,
  ): Promise<{
    ok: boolean;
    error?: string;
    credentials?: NativeCredentials;
    lockRemainingSec: number;
  }>;
  setSessionCredentials(credentials: NativeCredentials): void;
  getSessionCredentials(): NativeCredentials | null;
  credentialsVersion(): number;
  hasSessionCredentials(): boolean;
  clearSession(): Promise<void>;
  listDevices(): Promise<XiaomiDeviceInfo[]>;
  /** 可选：旧版未重建二进制可能无此导出，运行时按 typeof 检查后调用。 */
  getLanArpEntries?(): Array<{ ip: string; mac: string }>;
  playUrl(
    deviceId: string,
    url: string,
    options: { hardware?: string; lightUp?: boolean; forceUrlApi?: boolean },
  ): Promise<{ ok: boolean; method: string; error?: string }>;
  pause(deviceId: string): Promise<{ ok: boolean; outcome: string; positionSec: number }>;
  resume(deviceId: string): Promise<void>;
  stop(deviceId: string): Promise<void>;
  stopFast(deviceId: string): Promise<void>;
  setVolume(deviceId: string, volume: number): Promise<void>;
  getPlayStatus(deviceId: string): Promise<{
    status: number;
    volume?: number;
    positionSec: number;
    durationSec: number;
    positionReported: boolean;
  }>;
}

export function loadXiaomiNative(): XiaomiNativeAddon | null {
  const name = 'echo-xiaomi-cast';
  const moduleDir = typeof __dirname === 'string' ? __dirname : process.cwd();
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'native', `${name}.node`)]
    : [
        path.join(moduleDir, `../../native/${name}/${name}.node`),
        path.join(process.cwd(), `native/${name}/${name}.node`),
      ];
  const candidate = candidates.find((item) => fs.existsSync(item));
  if (!candidate) return null;
  try {
    const nativeRequire = createRequire(path.join(process.cwd(), 'package.json'));
    const addon = nativeRequire(candidate) as XiaomiNativeAddon;
    if (typeof addon.playUrl !== 'function' || typeof addon.startQrLogin !== 'function')
      return null;
    registerNativeLogHandler(addon, 'XiaomiCastNative');
    return addon;
  } catch (error) {
    log.warn(
      `[XiaomiCast] 未能加载 ${name}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

interface QrCodeLib {
  toDataURL(text: string, options?: { width?: number; margin?: number }): Promise<string>;
}

function safeHttpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export function loadQrCodeLib(): QrCodeLib | null {
  const nativeRequire = createRequire(path.join(process.cwd(), 'package.json'));
  const moduleDir = typeof __dirname === 'string' ? __dirname : process.cwd();
  const candidates = [
    'qrcode',
    path.join(process.cwd(), 'server/node_modules/qrcode'),
    path.join(moduleDir, '../../server/node_modules/qrcode'),
    ...(process.resourcesPath
      ? [path.join(process.resourcesPath, 'server/node_modules/qrcode')]
      : []),
  ];
  for (const candidate of candidates) {
    try {
      const lib = nativeRequire(candidate) as QrCodeLib;
      if (typeof lib?.toDataURL === 'function') return lib;
    } catch {
      // 尝试下一个候选路径。
    }
  }
  return null;
}

export interface XiaomiRuntimeDeps {
  native: XiaomiNativeAddon | null;
  store: XiaomiAuthStore;
  now?: () => number;
  onAuthChanged?: () => void;
}

export class XiaomiRuntime implements XiaomiControlLike {
  private readonly native: XiaomiNativeAddon | null;
  private readonly store: XiaomiAuthStore;
  private readonly now: () => number;
  private onAuthChanged?: () => void;
  private readonly lastErrorRef: { value: string | null } = { value: null };
  private loggedIn = false;
  private userId: string | null = null;
  private authMode: XiaomiAuthMode | null = null;
  private obtainedAt: number | null = null;
  private persistentStorage = false;
  private lastCredVersion = 0;
  private nativeLockUntilMs = 0;

  constructor(deps: XiaomiRuntimeDeps) {
    this.native = deps.native;
    this.store = deps.store;
    this.now = deps.now ?? (() => Date.now());
    this.onAuthChanged = deps.onAuthChanged;
    this.restoreFromStore();
  }

  private restoreFromStore(): void {
    if (!this.native) return;
    try {
      this.persistentStorage = this.store.canPersist();
      const stored = this.store.loadCredentials();
      if (stored) {
        this.native.setSessionCredentials(stored);
        this.loggedIn = true;
        this.userId = stored.userId;
        this.authMode = this.store.getAuthMode() ?? 'passToken';
        this.obtainedAt = stored.obtainedAtMs;
      }
      this.lastCredVersion = this.native.credentialsVersion();
    } catch (error) {
      log.warn(
        `[XiaomiCast] 恢复登录态失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  setAuthChangeListener(listener: (() => void) | undefined): void {
    this.onAuthChanged = listener;
  }

  get available(): boolean {
    return this.native !== null;
  }

  authStatus(): XiaomiAuthStatus {
    const now = this.now();
    const localLock = remainingLoginLockSeconds(this.store.getFailTimes(now), now);
    const nativeLock = Math.max(0, Math.ceil((this.nativeLockUntilMs - now) / 1000));
    return {
      available: this.native !== null,
      loggedIn: this.native !== null && this.loggedIn,
      userId: this.userId,
      authMode: this.authMode,
      hasPassToken: this.checkHasPassToken(),
      obtainedAt: this.obtainedAt,
      lockRemainingSec: Math.max(localLock, nativeLock),
      persistentStorage: this.persistentStorage,
      lastError: this.lastErrorRef.value,
    };
  }

  private checkHasPassToken(): boolean {
    if (!this.native || !this.loggedIn) return false;
    try {
      return Boolean(this.native.getSessionCredentials?.()?.passToken?.trim());
    } catch {
      return false;
    }
  }

  private maskUserId(userId: string): string {
    if (userId.length <= 4) return '***';
    return `${userId.slice(0, 2)}***${userId.slice(-2)}`;
  }

  private persistCredentials(credentials: StoredXiaomiCredentials, mode: XiaomiAuthMode): void {
    this.persistentStorage = this.store.saveCredentials(credentials);
    this.store.setAuthMode(mode);
    this.store.clearFailures();
    this.loggedIn = true;
    this.userId = credentials.userId;
    this.authMode = mode;
    this.obtainedAt = credentials.obtainedAtMs;
    this.lastErrorRef.value = null;
    if (this.native) this.lastCredVersion = this.native.credentialsVersion();
  }

  private syncCredentialsIfChanged(): void {
    // 已登出/已判定失效后不得再把原生会话里的旧凭据写回存储。
    if (!this.native || !this.loggedIn) return;
    try {
      const version = this.native.credentialsVersion();
      if (version === this.lastCredVersion) return;
      this.lastCredVersion = version;
      const credentials = this.native.getSessionCredentials();
      if (credentials) {
        this.persistentStorage = this.store.saveCredentials(credentials);
        this.userId = credentials.userId;
        this.obtainedAt = credentials.obtainedAtMs;
      }
    } catch (error) {
      log.warn(`[XiaomiCast] 回写续期凭据失败: ${String(error)}`);
    }
  }

  async startQrLogin(): Promise<XiaomiQrStartResult> {
    if (!this.native) return { ok: false, error: '小米音箱原生模块尚未构建（echo-xiaomi-cast）' };
    try {
      const started = await this.native.startQrLogin();
      let qrDataUrl: string | undefined;
      const qrLib = loadQrCodeLib();
      if (qrLib && started.loginUrl) {
        try {
          qrDataUrl = await qrLib.toDataURL(started.loginUrl, { width: 360, margin: 2 });
        } catch {
          // 退回小米服务端二维码图片 URL。
        }
      }
      this.lastErrorRef.value = null;
      return {
        ok: true,
        sessionId: started.sessionId,
        qrDataUrl: qrDataUrl ?? safeHttpUrl(started.qrImageUrl),
        qrImageUrl: safeHttpUrl(started.qrImageUrl),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`[XiaomiCast] 获取扫码二维码失败: ${message}`);
      this.lastErrorRef.value = message;
      return { ok: false, error: message };
    }
  }

  async pollQrLogin(sessionId: string): Promise<XiaomiQrPollView> {
    if (!this.native) {
      return {
        state: 'failed',
        message: '小米音箱原生模块不可用',
        authStatus: this.authStatus(),
      };
    }
    try {
      const result = await this.native.pollQrLogin(String(sessionId ?? ''));
      const state: XiaomiQrPollState = (
        ['waiting', 'expired', 'failed', 'confirmed'].includes(result.state)
          ? result.state
          : 'failed'
      ) as XiaomiQrPollState;
      if (state === 'confirmed' && result.credentials) {
        this.persistCredentials(result.credentials, 'qr');
        log.info(`[XiaomiCast] 扫码登录成功，userId=${this.maskUserId(result.credentials.userId)}`);
        this.onAuthChanged?.();
      } else if (state === 'expired') {
        this.lastErrorRef.value = null;
        log.info(`[XiaomiCast] 小米二维码已过期: ${result.message}`);
      } else if (state === 'failed' && !result.message.includes('已取消')) {
        log.warn(`[XiaomiCast] 扫码登录失败: ${result.message}`);
        this.lastErrorRef.value = result.message;
      }
      return { state, message: result.message, authStatus: this.authStatus() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastErrorRef.value = message;
      return { state: 'failed', message, authStatus: this.authStatus() };
    }
  }

  async cancelQrLogin(sessionId: string): Promise<void> {
    if (!this.native || !sessionId) return;
    try {
      await this.native.cancelQrLogin(sessionId);
    } catch {
      // 取消失败无需打扰用户，原生侧会话会按过期自动回收。
    }
  }

  async loginWithPassToken(input: {
    userId?: string;
    passToken: string;
  }): Promise<XiaomiLoginViewResult> {
    if (!this.native) {
      return {
        ok: false,
        error: '小米音箱原生模块尚未构建（echo-xiaomi-cast）',
        authStatus: this.authStatus(),
      };
    }
    const statusBefore = this.authStatus();
    if (statusBefore.lockRemainingSec > 0) {
      const message = `登录失败次数过多，请 ${statusBefore.lockRemainingSec} 秒后重试`;
      return {
        ok: false,
        error: message,
        lockRemainingSec: statusBefore.lockRemainingSec,
        authStatus: statusBefore,
      };
    }
    const parsed = parsePassTokenInput(input);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error, authStatus: this.authStatus() };
    }
    try {
      const result = await this.native.loginWithPassToken(parsed.userId, parsed.passToken);
      if (result.lockRemainingSec > 0) {
        this.nativeLockUntilMs = this.now() + result.lockRemainingSec * 1000;
      }
      if (result.ok && result.credentials) {
        this.persistCredentials(result.credentials, 'passToken');
        this.nativeLockUntilMs = 0;
        this.onAuthChanged?.();
        return { ok: true, authStatus: this.authStatus() };
      }
      this.store.recordFailure(this.now());
      log.warn(`[XiaomiCast] passToken 登录失败: ${result.error || '未知原因'}`);
      this.lastErrorRef.value = result.error || 'passToken 登录失败';
      const after = this.authStatus();
      return {
        ok: false,
        error: result.error || 'passToken 登录失败',
        lockRemainingSec: after.lockRemainingSec,
        authStatus: after,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastErrorRef.value = message;
      return { ok: false, error: message, authStatus: this.authStatus() };
    }
  }

  async logout(): Promise<XiaomiAuthStatus> {
    if (this.native) {
      try {
        await this.native.clearSession();
      } catch {
        // 清理本地状态优先。
      }
    }
    this.store.clearCredentials();
    this.store.clearFailures();
    this.loggedIn = false;
    this.userId = null;
    this.authMode = null;
    this.obtainedAt = null;
    this.nativeLockUntilMs = 0;
    this.lastErrorRef.value = null;
    this.onAuthChanged?.();
    return this.authStatus();
  }

  getPrefs(): XiaomiCastPrefs {
    return this.store.getPrefs();
  }

  setPrefs(partial: Partial<XiaomiCastPrefs>): XiaomiCastPrefs {
    const next = { ...this.store.getPrefs() };
    if (typeof partial?.forceUrlApi === 'boolean') next.forceUrlApi = partial.forceUrlApi;
    if (typeof partial?.lightUp === 'boolean') next.lightUp = partial.lightUp;
    if (
      partial?.deliveryMode === 'auto' ||
      partial?.deliveryMode === 'direct' ||
      partial?.deliveryMode === 'relay'
    ) {
      next.deliveryMode = partial.deliveryMode;
    }
    this.store.savePrefs(next);
    return next;
  }

  private handleControlError(error: unknown): never {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith('AUTH_EXPIRED:')) {
      // 换号窗口内旧账号的在途请求失败也会带 AUTH_EXPIRED 前缀：若原生当前会话已属于另一个账号，
      // 绝不能清掉新账号凭据或把新账号登出。
      let nativeCredentials: NativeCredentials | null = null;
      try {
        nativeCredentials = this.native?.getSessionCredentials?.() ?? null;
      } catch {
        nativeCredentials = null;
      }
      const accountSwitched =
        message.includes('登录账号已切换') ||
        (nativeCredentials?.userId != null &&
          this.userId != null &&
          nativeCredentials.userId !== this.userId);
      if (accountSwitched) {
        if (nativeCredentials) {
          this.loggedIn = true;
          this.userId = nativeCredentials.userId;
          this.obtainedAt = nativeCredentials.obtainedAtMs;
          if (this.native) this.lastCredVersion = this.native.credentialsVersion();
        }
        throw new Error('登录账号已切换，本次旧会话请求已取消');
      }
      this.loggedIn = false;
      this.lastErrorRef.value = '小米登录态已失效，请重新扫码登录';
      // 同步清除已落盘的加密凭据，避免重启应用后又恢复过期 token；原生会话尽力异步清理。
      this.store.clearCredentials();
      try {
        void this.native?.clearSession?.().catch(() => undefined);
      } catch {
        // 原生会话清理失败不阻塞本地失效状态收敛。
      }
      this.onAuthChanged?.();
      throw new Error(this.lastErrorRef.value);
    }
    throw error instanceof Error ? error : new Error(message);
  }

  /** 统一控制调用包装：成功/失败都在 finally 回写原生自动续期产生的新凭据，并统一处理鉴权失效。 */
  private async withControlCall<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      return this.handleControlError(error);
    } finally {
      this.syncCredentialsIfChanged();
    }
  }

  async listDevices(): Promise<XiaomiDeviceInfo[]> {
    const native = this.native;
    if (!native || !this.loggedIn) return [];
    return this.withControlCall(() => native.listDevices());
  }

  getLanArpEntries(): Array<{ ip: string; mac: string }> {
    const native = this.native;
    if (!native || typeof native.getLanArpEntries !== 'function') return [];
    try {
      return native.getLanArpEntries() ?? [];
    } catch {
      return [];
    }
  }

  async playUrl(
    deviceId: string,
    url: string,
    options?: { hardware?: string },
  ): Promise<{ ok: boolean; method?: string; error?: string }> {
    const native = this.native;
    if (!native) return { ok: false, method: '', error: '小米音箱模块未加载' };
    const prefs = this.store.getPrefs();
    return this.withControlCall(async () => {
      const result = await native.playUrl(deviceId, url, {
        hardware: options?.hardware,
        lightUp: prefs.lightUp,
        forceUrlApi: prefs.forceUrlApi,
      });
      // 原生 play_url 把失败放在返回对象的 error 字段而非 reject：同样要识别 AUTH_EXPIRED 并走失效登出。
      if (
        !result.ok &&
        typeof result.error === 'string' &&
        result.error.startsWith('AUTH_EXPIRED:')
      ) {
        // 直接抛出原始 AUTH_EXPIRED 错误，由 withControlCall 外层统一进入一次 handleControlError。
        throw new Error(result.error);
      }
      return result;
    });
  }

  async pause(
    deviceId: string,
  ): Promise<{ ok: boolean; outcome: 'paused' | 'stopped'; positionSec?: number }> {
    const native = this.native;
    if (!native) return { ok: false, outcome: 'stopped' };
    return this.withControlCall(async () => {
      const result = await native.pause(deviceId);
      return {
        ok: result.ok,
        outcome: result.outcome === 'paused' ? 'paused' : 'stopped',
        positionSec: result.positionSec,
      };
    });
  }

  async resume(deviceId: string): Promise<void> {
    const native = this.native;
    if (!native) throw new Error('小米音箱模块未加载');
    await this.withControlCall(() => native.resume(deviceId));
  }

  async stop(deviceId: string): Promise<void> {
    const native = this.native;
    if (!native) return;
    await this.withControlCall(() => native.stop(deviceId));
  }

  async stopFast(deviceId: string): Promise<void> {
    const native = this.native;
    if (!native) return;
    try {
      await native.stopFast(deviceId);
    } catch {
      // 曲末快速停止尽力而为。
    } finally {
      this.syncCredentialsIfChanged();
    }
  }

  async setVolume(deviceId: string, volume: number): Promise<void> {
    const native = this.native;
    if (!native) throw new Error('小米音箱模块未加载');
    await this.withControlCall(() => native.setVolume(deviceId, volume));
  }

  async getPlayStatus(deviceId: string): Promise<XiaomiPlayStatusSample> {
    const native = this.native;
    if (!native) throw new Error('小米音箱模块未加载');
    return this.withControlCall(async () => {
      const status = await native.getPlayStatus(deviceId);
      return {
        status: status.status,
        volume: status.volume ?? null,
        positionSec: status.positionSec,
        durationSec: status.durationSec,
        positionReported: status.positionReported,
      };
    });
  }
}

let runtimeSingleton: XiaomiRuntime | null = null;

export function getXiaomiRuntime(): XiaomiRuntime {
  if (!runtimeSingleton) {
    const kv = getKvStorage();
    const store = new XiaomiAuthStore({
      kvGet: (key) => kv.get(key),
      kvSet: (key, value) => kv.set(key, value),
      kvDelete: (key) => kv.delete(key),
      isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
      encrypt: (plain) =>
        safeStorage.isEncryptionAvailable()
          ? safeStorage.encryptString(plain).toString('base64')
          : null,
      decrypt: (base64) => safeStorage.decryptString(Buffer.from(base64, 'base64')),
    });
    runtimeSingleton = new XiaomiRuntime({
      native: loadXiaomiNative(),
      store,
    });
  }
  return runtimeSingleton;
}

export type { StoredXiaomiCredentials };
