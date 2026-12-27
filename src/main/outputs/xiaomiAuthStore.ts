/**
 * 小米音箱凭据与登录偏好的本地持久化。
 *
 * - serviceToken / passToken / ssecurity 一律经 Electron safeStorage 加密后才写入 KV；
 *   系统不支持加密时只在内存持有本次会话，不回落到明文落盘。
 * - 纯依赖注入实现，不直接 import electron，便于单测与静态检查。
 */

import {
  DEFAULT_XIAOMI_CAST_PREFS,
  pruneLoginFailTimes,
  type XiaomiAuthMode,
  type XiaomiCastPrefs,
} from '../../shared/xiaomiCast';

export interface StoredXiaomiCredentials {
  userId: string;
  serviceToken: string;
  ssecurity: string;
  passToken: string;
  cUserId: string;
  deviceId: string;
  obtainedAtMs: number;
}

export interface XiaomiAuthStoreDeps {
  kvGet(key: string): unknown;
  kvSet(key: string, value: unknown): void;
  kvDelete(key: string): void;
  isEncryptionAvailable(): boolean;
  encrypt(plain: string): string | null;
  decrypt(base64: string): string | null;
}

const CREDENTIALS_KEY = 'xiaomi-cast:credentials-v1';
const AUTH_MODE_KEY = 'xiaomi-cast:auth-mode';
const FAIL_TIMES_KEY = 'xiaomi-cast:login-fail-times';
const PREFS_KEY = 'xiaomi-cast:prefs';

export class XiaomiAuthStore {
  constructor(private readonly deps: XiaomiAuthStoreDeps) {}

  canPersist(): boolean {
    try {
      return this.deps.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  saveCredentials(credentials: StoredXiaomiCredentials): boolean {
    if (!this.canPersist()) return false;
    const encrypted = this.deps.encrypt(JSON.stringify(credentials));
    if (!encrypted) return false;
    this.deps.kvSet(CREDENTIALS_KEY, encrypted);
    return true;
  }

  loadCredentials(): StoredXiaomiCredentials | null {
    const raw = this.deps.kvGet(CREDENTIALS_KEY);
    if (typeof raw !== 'string' || !raw || !this.canPersist()) return null;
    try {
      const plain = this.deps.decrypt(raw);
      if (!plain) return null;
      const parsed = JSON.parse(plain) as Partial<StoredXiaomiCredentials>;
      if (typeof parsed.userId !== 'string' || typeof parsed.serviceToken !== 'string') return null;
      if (!parsed.userId || !parsed.serviceToken) return null;
      return {
        userId: parsed.userId,
        serviceToken: parsed.serviceToken,
        ssecurity: typeof parsed.ssecurity === 'string' ? parsed.ssecurity : '',
        passToken: typeof parsed.passToken === 'string' ? parsed.passToken : '',
        cUserId: typeof parsed.cUserId === 'string' ? parsed.cUserId : '',
        deviceId: typeof parsed.deviceId === 'string' ? parsed.deviceId : '',
        obtainedAtMs: typeof parsed.obtainedAtMs === 'number' ? parsed.obtainedAtMs : Date.now(),
      };
    } catch {
      return null;
    }
  }

  clearCredentials(): void {
    this.deps.kvDelete(CREDENTIALS_KEY);
    this.deps.kvDelete(AUTH_MODE_KEY);
  }

  getAuthMode(): XiaomiAuthMode | null {
    const value = this.deps.kvGet(AUTH_MODE_KEY);
    return value === 'qr' || value === 'passToken' ? value : null;
  }

  setAuthMode(mode: XiaomiAuthMode): void {
    this.deps.kvSet(AUTH_MODE_KEY, mode);
  }

  getFailTimes(nowMs: number): number[] {
    const raw = this.deps.kvGet(FAIL_TIMES_KEY);
    const list = Array.isArray(raw) ? raw.filter((v): v is number => typeof v === 'number') : [];
    return pruneLoginFailTimes(list, nowMs);
  }

  recordFailure(nowMs: number): number[] {
    const next = [...this.getFailTimes(nowMs), nowMs];
    this.deps.kvSet(FAIL_TIMES_KEY, next);
    return next;
  }

  clearFailures(): void {
    this.deps.kvDelete(FAIL_TIMES_KEY);
  }

  getPrefs(): XiaomiCastPrefs {
    const raw = this.deps.kvGet(PREFS_KEY);
    const obj = raw && typeof raw === 'object' ? (raw as Partial<XiaomiCastPrefs>) : {};
    return {
      forceUrlApi:
        typeof obj.forceUrlApi === 'boolean'
          ? obj.forceUrlApi
          : DEFAULT_XIAOMI_CAST_PREFS.forceUrlApi,
      lightUp: typeof obj.lightUp === 'boolean' ? obj.lightUp : DEFAULT_XIAOMI_CAST_PREFS.lightUp,
      deliveryMode:
        obj.deliveryMode === 'direct' || obj.deliveryMode === 'relay' ? obj.deliveryMode : 'auto',
    };
  }

  savePrefs(prefs: XiaomiCastPrefs): void {
    this.deps.kvSet(PREFS_KEY, {
      forceUrlApi: Boolean(prefs.forceUrlApi),
      lightUp: Boolean(prefs.lightUp),
      deliveryMode:
        prefs.deliveryMode === 'direct' || prefs.deliveryMode === 'relay'
          ? prefs.deliveryMode
          : 'auto',
    });
  }
}
