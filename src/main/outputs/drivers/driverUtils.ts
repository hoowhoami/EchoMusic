/**
 * 输出协议驱动共用的纯函数工具（从原 outputHost.ts 集中迁移，保持实现逐字不变）。
 */
import { networkInterfaces } from 'node:os';
import type { AirplayTarget, DlnaTarget, XiaomiTarget } from './types';

export const OFFLINE_LIMIT = 3;
export const VOLUME_GUARD_MS = 1000;
export const DLNA_POLL_LOG_INTERVAL_MS = 30_000;
/** DLNA 轮询间隔：与 EchoMusicNext 一致取 1 秒，配合曲尾 2.5 秒窗口稳定捕获自然结束。 */
export const DLNA_POLL_INTERVAL_MS = 1_000;

export function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) return 0;
  return Math.max(0, Math.min(100, Math.round(volume)));
}

export function normalizeAddress(value: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/^::ffff:/, '')
      .split('%')[0] ?? ''
  );
}

export function normalizeMac(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^0-9a-f]/g, '');
}

export function hasDlnaTargetChanged(previous: DlnaTarget, next: DlnaTarget): boolean {
  return (
    previous.location !== next.location ||
    previous.displayName !== next.displayName ||
    previous.server !== next.server ||
    previous.manufacturer !== next.manufacturer ||
    previous.manufacturerUrl !== next.manufacturerUrl ||
    previous.modelName !== next.modelName ||
    previous.modelDescription !== next.modelDescription ||
    previous.modelNumber !== next.modelNumber ||
    previous.modelUrl !== next.modelUrl ||
    previous.serialNumber !== next.serialNumber ||
    previous.udn !== next.udn ||
    previous.upc !== next.upc ||
    previous.presentationUrl !== next.presentationUrl ||
    previous.st !== next.st ||
    previous.interface !== next.interface
  );
}

export function formatDlnaTarget(target: DlnaTarget): string {
  const parts = [`${target.displayName}`, `id=${target.targetId}`, `location=${target.location}`];
  if (target.manufacturer) parts.push(`manufacturer=${target.manufacturer}`);
  if (target.manufacturerUrl) parts.push(`manufacturerUrl=${target.manufacturerUrl}`);
  if (target.modelName) parts.push(`model=${target.modelName}`);
  if (target.modelDescription) parts.push(`modelDescription=${target.modelDescription}`);
  if (target.modelNumber) parts.push(`modelNumber=${target.modelNumber}`);
  if (target.modelUrl) parts.push(`modelUrl=${target.modelUrl}`);
  if (target.serialNumber) parts.push(`serial=${target.serialNumber}`);
  if (target.udn) parts.push(`udn=${target.udn}`);
  if (target.upc) parts.push(`upc=${target.upc}`);
  if (target.presentationUrl) parts.push(`presentationUrl=${target.presentationUrl}`);
  if (target.server) parts.push(`server=${target.server}`);
  if (target.st) parts.push(`st=${target.st}`);
  if (target.interface) parts.push(`from=${target.interface}`);
  return parts.join(', ');
}

export function hostLabelFromLocation(location: string): string {
  try {
    // 只要主机名：端口对识别设备没有帮助，却会在窄面板里挤掉设备名。
    return new URL(location).hostname;
  } catch {
    return '';
  }
}

export function describeUrlForLog(value: string): string {
  try {
    const parsed = new URL(value);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    const queryIndex = value.indexOf('?');
    return queryIndex >= 0 ? value.slice(0, queryIndex) : value;
  }
}

export function compactJoin(parts: Array<string | undefined | null>): string {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const part of parts) {
    // 设备常把型号同时填进 modelName 和 modelNumber，去重后才不会显示成
    // `S12 · S12` 这种在窄面板里毫无信息量的重复。
    const value = String(part ?? '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    kept.push(value);
  }
  return kept.join(' · ');
}

export function dlnaTargetNote(target: DlnaTarget): string | undefined {
  const model = compactJoin([
    target.manufacturer,
    target.modelName,
    target.modelNumber,
    target.serialNumber,
  ]);
  const host = hostLabelFromLocation(target.location) || target.interface;
  return compactJoin([model, host]) || undefined;
}

export function primaryNetworkAddress(addresses?: string[]): string | undefined {
  const normalized = (addresses ?? []).map(normalizeAddress).filter(Boolean);
  return (
    normalized.find((address) => /^\d+\.\d+\.\d+\.\d+$/.test(address) && address !== '127.0.0.1') ??
    normalized.find((address) => address !== '::1' && address !== '127.0.0.1') ??
    normalized[0]
  );
}

export function airplayTargetNote(target: AirplayTarget): string | undefined {
  return (
    compactJoin([
      target.supportsRaop && target.supportsAirplay2 === false ? 'AirPlay 1' : undefined,
      target.needsPin ? '需要 PIN' : undefined,
      target.model,
      primaryNetworkAddress(target.addresses),
    ]) || undefined
  );
}

export function formatAirplayTarget(target: AirplayTarget): string {
  const parts = [`${target.displayName}`, `id=${target.targetId}`];
  if (target.model) parts.push(`model=${target.model}`);
  if (target.addresses?.length) parts.push(`addresses=${target.addresses.join('/')}`);
  if (target.needsPin) parts.push('pin=required');
  if (target.supportsAirplay2 === false) parts.push('airplay2=unsupported');
  if (target.supportsRaop) parts.push('raop=supported');
  return parts.join(', ');
}

export function xiaomiTargetNote(target: XiaomiTarget): string | undefined {
  return compactJoin([target.hardware, target.model, '小米云投放']) || undefined;
}

export function airplayConnectErrorMessage(error?: string): string {
  switch (error) {
    case 'pin-required':
      return '请输入 AirPlay 密码或设备屏幕上显示的验证码';
    case 'pin-invalid':
      return 'AirPlay 密码或验证码不正确，请重新输入';
    case 'airplay-permission-required':
      return '设备拒绝了 AirPlay 连接，请在接收设备上允许 EchoMusic 后重试';
    case 'airplay-mfi-required':
      return '该 AirPlay 设备需要 Apple MFi 硬件认证，EchoMusic 当前无法连接';
    default:
      return error || 'AirPlay 连接失败';
  }
}

export function dlnaConnectErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/\b(401|403)\b|unauthorized|forbidden/i.test(message)) {
    return '设备要求授权，请在设备端允许当前网络后重试';
  }
  return error instanceof Error ? error.message : fallback;
}

export function readLocalNetworkIdentity(): { addresses: string[]; macs: string[] } {
  const addresses = new Set<string>();
  const macs = new Set<string>();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.address) addresses.add(normalizeAddress(entry.address));
      const mac = normalizeMac(entry.mac || '');
      if (mac && mac !== '000000000000') macs.add(mac);
    }
  }
  return { addresses: [...addresses], macs: [...macs] };
}

export function pickDlnaDisplayName(
  entry: { name?: string | null; server?: string | null },
  previousName?: string | null,
): string {
  const explicit = cleanDisplayName(entry.name);
  if (explicit) return explicit;
  const previous = cleanDisplayName(previousName);
  if (previous && !looksLikeSsdpServer(previous)) return previous;
  const server = cleanDisplayName(entry.server);
  if (server?.toLowerCase().includes('smartshare')) return 'SmartShare';
  return 'DLNA 设备';
}

function cleanDisplayName(value?: string | null): string {
  return String(value ?? '').trim();
}

function looksLikeSsdpServer(value: string): boolean {
  return /\bUPnP\/\d/i.test(value) || /^[A-Za-z]+\/[\d.]/.test(value);
}

export function defaultSchedule(fn: () => void, ms: number): { cancel(): void } {
  const timer = setInterval(fn, ms);
  return { cancel: () => clearInterval(timer) };
}
