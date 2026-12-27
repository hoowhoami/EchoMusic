/**
 * 小米音箱云端投放的共享契约与纯函数。
 *
 * 注意：本文件会被 `node --experimental-strip-types` 直接导入，只允许 `import type`，
 * 不得新增运行时相对依赖，也不得 import electron / 原生模块。
 */

export type XiaomiAuthMode = 'qr' | 'passToken';

export interface XiaomiDeviceInfo {
  deviceId: string;
  miotDid: string;
  name: string;
  hardware: string;
  model: string;
  /** 音箱物理 MAC（MiNA device_list 的 mac 字段），用于判断音箱是否处于当前内网。 */
  mac?: string | null;
}

/** 渲染层可见的登录状态：不包含 serviceToken / passToken / ssecurity。 */
export interface XiaomiAuthStatus {
  available: boolean;
  loggedIn: boolean;
  userId: string | null;
  authMode: XiaomiAuthMode | null;
  hasPassToken: boolean;
  obtainedAt: number | null;
  lockRemainingSec: number;
  persistentStorage: boolean;
  lastError: string | null;
}

export interface XiaomiQrStartResult {
  ok: boolean;
  sessionId?: string;
  qrDataUrl?: string;
  qrImageUrl?: string;
  error?: string;
}

export type XiaomiQrPollState = 'waiting' | 'expired' | 'failed' | 'confirmed';

export interface XiaomiQrPollView {
  state: XiaomiQrPollState;
  message: string;
  authStatus: XiaomiAuthStatus;
}

export interface XiaomiLoginViewResult {
  ok: boolean;
  error?: string;
  lockRemainingSec?: number;
  authStatus: XiaomiAuthStatus;
}

export type XiaomiDeliveryMode = 'auto' | 'direct' | 'relay';

/** 隐藏的「更多选项」开发者偏好。 */
export interface XiaomiCastPrefs {
  /** 强制使用 player_play_url（兼容模式），忽略机型 music 白名单。 */
  forceUrlApi: boolean;
  /** 播放时点亮音箱「正在播放」灯 / 封面（audio_type=MUSIC / type=1）。 */
  lightUp: boolean;
  /** 音源投递方式：自动（内网优先局域网中转，不在内网才转公网直链）/ 公网直链 / 局域网中转。 */
  deliveryMode: XiaomiDeliveryMode;
}

export const DEFAULT_XIAOMI_CAST_PREFS: XiaomiCastPrefs = {
  forceUrlApi: false,
  lightUp: false,
  deliveryMode: 'auto',
};

export const XIAOMI_LOGIN_WINDOW_MS = 300_000;
export const XIAOMI_LOGIN_MAX_FAILURES = 5;

/** 与 Rust 侧 LoginGuard 同口径：窗口内失败 >= 5 次时返回距解锁的秒数。 */
export function remainingLoginLockSeconds(failTimes: number[], nowMs: number): number {
  const windowStart = nowMs - XIAOMI_LOGIN_WINDOW_MS;
  const recent = failTimes
    .filter((t) => Number.isFinite(t) && t > windowStart)
    .sort((a, b) => a - b);
  if (recent.length < XIAOMI_LOGIN_MAX_FAILURES) return 0;
  return Math.max(0, Math.ceil((recent[0] + XIAOMI_LOGIN_WINDOW_MS - nowMs) / 1000));
}

/** 裁剪窗口外的历史失败记录，限制持久化体积。 */
export function pruneLoginFailTimes(failTimes: number[], nowMs: number): number[] {
  const windowStart = nowMs - XIAOMI_LOGIN_WINDOW_MS;
  return failTimes.filter((t) => Number.isFinite(t) && t > windowStart);
}

function readCookieValue(raw: string, key: string): string {
  const re = new RegExp(`(?:^|[;\\s])${key}=([^;\\s]+)`);
  const match = re.exec(raw);
  return match?.[1] ? match[1].trim().replace(/^["']|["']$/g, '') : '';
}

export type ParsedPassTokenInput =
  { ok: true; userId: string; passToken: string } | { ok: false; error: string };

/**
 * 开发者 passToken 输入解析：
 * - 支持分别填写 userId 与 passToken；
 * - 也支持直接把浏览器 Cookie 串（含 `userId=...; passToken=...`）粘贴到 passToken 框。
 */
export function parsePassTokenInput(input: {
  userId?: string;
  passToken: string;
}): ParsedPassTokenInput {
  const rawToken = String(input?.passToken ?? '').trim();
  const explicitUid = String(input?.userId ?? '').trim();
  if (!rawToken) return { ok: false, error: '请输入 passToken' };

  const isCookiePaste = /(?:^|[;\s])passToken=/.test(rawToken);
  const passToken = isCookiePaste ? readCookieValue(rawToken, 'passToken') : rawToken;
  const cookieUid = isCookiePaste ? readCookieValue(rawToken, 'userId') : '';
  const userId = explicitUid || cookieUid;

  if (!passToken) return { ok: false, error: '未能从 Cookie 中解析出 passToken' };
  if (/[\x00-\x1f\x7f;]/.test(passToken)) {
    return { ok: false, error: 'passToken 不能包含分号、换行或控制字符，请检查后重试' };
  }
  if (!userId)
    return { ok: false, error: '请同时填写小米 userId，或直接粘贴包含 userId 的 Cookie' };
  if (!/^\d+$/.test(userId)) return { ok: false, error: '小米 userId 格式不正确（应为数字）' };
  return { ok: true, userId, passToken };
}

/** 按 CB 比例把跳转秒数换算成源文件字节偏移；无法估算或偏移越界时返回 null。 */
export function computeByteOffsetForSeek(
  positionSec: number,
  durationSec: number | null | undefined,
  totalBytes: number | null | undefined,
): { offsetBytes: number; streamOffsetSec: number } | null {
  if (
    !Number.isFinite(positionSec) ||
    durationSec == null ||
    !Number.isFinite(durationSec) ||
    durationSec <= 1 ||
    totalBytes == null ||
    !Number.isFinite(totalBytes) ||
    totalBytes <= 0
  ) {
    return null;
  }
  const clampedSec = Math.max(0, Math.min(positionSec, Math.max(0, durationSec - 0.5)));
  let offsetBytes = Math.floor((clampedSec / durationSec) * totalBytes);
  if (offsetBytes < 0) offsetBytes = 0;
  if (offsetBytes >= totalBytes) offsetBytes = Math.max(0, totalBytes - 1);
  return { offsetBytes, streamOffsetSec: clampedSec };
}

export function isM3u8Url(url: string, mime?: string | null): boolean {
  if (mime?.toLowerCase().includes('mpegurl')) return true;
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.m3u8');
  } catch {
    return /\.m3u8(\?|$)/i.test(url);
  }
}

/** 判断 URL 是否为 MP3 文件（按路径扩展名，忽略 query 参数）。 */
export function isMp3AudioUrl(url: string): boolean {
  if (typeof url !== 'string' || !url.trim()) return false;
  const raw = url.trim();
  const pathPart = (() => {
    try {
      return raw.includes('://') ? new URL(raw).pathname : raw.split(/[?#]/)[0];
    } catch {
      return raw.split(/[?#]/)[0];
    }
  })();
  return pathPart.toLowerCase().endsWith('.mp3');
}

/** 判断 URL 是否为 FLAC 文件（按路径扩展名，忽略 query 参数）。 */
export function isFlacAudioUrl(url: string): boolean {
  if (typeof url !== 'string' || !url.trim()) return false;
  const raw = url.trim();
  const pathPart = (() => {
    try {
      return raw.includes('://') ? new URL(raw).pathname : raw.split(/[?#]/)[0];
    } catch {
      return raw.split(/[?#]/)[0];
    }
  })();
  return pathPart.toLowerCase().endsWith('.flac');
}

/**
 * 小米音箱可投放的音频容器：MP3 或 FLAC（排除概念版聚合接口常见的 OGG 与分轨 MKV）。
 * 具体某台设备能否吃 FLAC 还需结合 isXiaomiNoFlacHardware 判断。
 */
export function isXiaomiCompatibleAudioUrl(url: string): boolean {
  return isMp3AudioUrl(url) || isFlacAudioUrl(url);
}

/** 小米音箱 MP3 音质候选：优先贴合原偏好，FLAC/蝰蛇等映射到 320，兜底 128。 */
export function xiaomiMp3QualityCandidates(preferred?: string | null): Array<'128' | '320'> {
  return preferred === '128' ? ['128', '320'] : ['320', '128'];
}

export interface XiaomiDeliveryChoice {
  kind: 'direct' | 'relay';
  /** kind 为 direct 时推给音箱的原始公网 URL。 */
  url?: string;
  /** 决策原因（供日志与诊断展示）。 */
  reason: string;
}

const CREDENTIAL_HEADERS = new Set([
  'authorization',
  'cookie',
  'x-auth-token',
  'x-api-key',
  'proxy-authorization',
]);

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || h.startsWith('127.');
}

/**
 * 决定音源推「公网原始 URL」还是「本机局域网中转 URL」给音箱。
 * - 公网直链：音箱直接从互联网拉流，异地（非局域网）与同局域网都能播；
 * - 局域网中转：本地文件、回环地址、需自定义鉴权头的源，或用户强制中转时使用，
 *   只有与电脑同一局域网的音箱才能访问 192.168.x.x 中转地址。
 */
export function chooseXiaomiDeliveryMode(input: {
  url: string;
  headers?: Record<string, string> | null;
  mode?: XiaomiDeliveryMode;
  /** 音箱是否在本机局域网内：auto 下 true 优先局域网中转，false/未提供转公网直链。 */
  speakerOnLan?: boolean;
}): XiaomiDeliveryChoice {
  const mode = input.mode ?? 'auto';
  const rawUrl = String(input.url ?? '').trim();

  let parsed: URL | null = null;
  try {
    parsed = new URL(rawUrl);
  } catch {
    parsed = null;
  }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return { kind: 'relay', reason: '非 http(s) 本地/文件源需局域网中转' };
  }
  if (isLoopbackHostname(parsed.hostname)) {
    return { kind: 'relay', reason: '回环地址仅本机可访问，需局域网中转' };
  }

  const hasCredentials = Object.entries(input.headers ?? {}).some(
    ([key, value]) => CREDENTIAL_HEADERS.has(key.toLowerCase()) && String(value).trim() !== '',
  );
  if (hasCredentials) {
    return { kind: 'relay', reason: '音源需鉴权请求头，音箱直拉无法携带，需局域网中转' };
  }
  if (mode === 'relay') {
    return { kind: 'relay', reason: '已设置强制局域网中转' };
  }
  if (mode === 'direct') {
    return { kind: 'direct', url: rawUrl, reason: '已设置公网直链（异地模式）' };
  }
  if (input.speakerOnLan === true) {
    return {
      kind: 'relay',
      reason: '检测到音箱处于同一局域网，自动优先局域网中转',
    };
  }
  return {
    kind: 'direct',
    url: rawUrl,
    reason:
      input.speakerOnLan === false
        ? '音箱不在当前局域网，自动转公网直链'
        : '未确认音箱在局域网内，自动转公网直链',
  };
}

/** 已知不支持 FLAC 编码的小爱音箱硬件型号（精确匹配，大小写不敏感）。 */
export const XIAOMI_NO_FLAC_HARDWARE_MODELS = ['L05B', 'L05C', 'LX05', 'LX06', 'L16A'] as const;

/** 高于「高品质(320)」的音质档位（无损及 Hi-Res / 蝰蛇等）。 */
const ABOVE_HIGH_QUALITY_VALUES = [
  'flac',
  'high',
  'viper_clear',
  'viper_tape',
  'viper_atmos',
] as const;

export const XIAOMI_UNSUPPORTED_QUALITY_TEXT = '当前设备不支持该音质';
export const XIAOMI_NO_FLAC_MAX_QUALITY = '320';

export function isXiaomiNoFlacHardware(hardware?: string | null): boolean {
  if (typeof hardware !== 'string') return false;
  const hw = hardware.trim().toUpperCase();
  return (XIAOMI_NO_FLAC_HARDWARE_MODELS as readonly string[]).includes(hw);
}

export function isXiaomiQualityAboveHigh(quality: string): boolean {
  return (ABOVE_HIGH_QUALITY_VALUES as readonly string[]).includes(quality);
}

export interface XiaomiQualityCandidate {
  /** 传给取址接口的 quality 参数。 */
  quality: 'flac' | '320' | '128';
  /** flac：先尝试 FLAC 容器（若上游实际回 MP3 也接受并标记为 320）；mp3：严格只要 MP3。 */
  format: 'flac' | 'mp3';
}

/**
 * 小米音箱统一音质候选序列（交接预解析 output.ts 与正常切歌 resolver.ts 共用同一口径）：
 * - 封锁机型（lockedMp3=true）：仅允许 MP3，按偏好映射 320/128；
 * - 非封锁机型且偏好高于 320（flac / high / viper_*）：优先尝试 FLAC，未命中再回退 320/128 MP3；
 * - 非封锁机型其余偏好（如 320 / 128）：保持原偏好对应的 MP3 候选，不强行抬升码率。
 */
export function xiaomiQualityCandidates(
  preferred?: string | null,
  lockedMp3 = false,
): XiaomiQualityCandidate[] {
  const mp3List = xiaomiMp3QualityCandidates(preferred).map((quality): XiaomiQualityCandidate => ({
    quality,
    format: 'mp3',
  }));
  if (!lockedMp3 && preferred && isXiaomiQualityAboveHigh(preferred)) {
    return [{ quality: 'flac', format: 'flac' }, ...mp3List];
  }
  return mp3List;
}
