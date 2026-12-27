import { defineStore } from 'pinia';
import { computed, effectScope, ref, watch } from 'vue';
import { useSettingStore } from './setting';
import {
  isFlacAudioUrl,
  isMp3AudioUrl,
  isXiaomiCompatibleAudioUrl,
  isXiaomiNoFlacHardware,
  xiaomiQualityCandidates,
  type XiaomiAuthStatus,
} from '../../shared/xiaomiCast';
import type { AudioQualityValue } from '../types';
import type { usePlayerStore } from './player';

export interface OutputTargetView {
  targetId: string;
  protocol: 'local' | 'dlna' | 'airplay' | 'xiaomi';
  displayName: string;
  location?: string;
  addresses?: string[];
  manufacturer?: string;
  manufacturerUrl?: string;
  modelName?: string;
  hardware?: string;
  modelDescription?: string;
  modelNumber?: string;
  modelUrl?: string;
  serialNumber?: string;
  udn?: string;
  upc?: string;
  presentationUrl?: string;
  note?: string;
  paired?: boolean;
  connection?: { connected?: boolean; available?: boolean; error?: string };
}

export interface OutputSessionView {
  protocol: 'local' | 'dlna' | 'airplay' | 'xiaomi';
  targetId?: string | null;
  displayName: string;
  state: string;
  actualFormat: string | null;
  volume?: number | null;
  capabilities?: {
    dsp?: boolean;
    relayed?: boolean;
    seek?: 'by-time' | 'by-relative' | 'none';
  };
}

interface OutputView {
  snapshot?: OutputSessionView | null;
  targets?: OutputTargetView[];
  diagnostics?: string;
  searching?: boolean;
  xiaomiAuth?: XiaomiAuthStatus | null;
}

function outputErrorMessage(error?: string): string {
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
      return error || '连接失败';
  }
}

export const useOutputStore = defineStore('output', () => {
  const settingStore = useSettingStore();
  const targets = ref<OutputTargetView[]>([]);
  const snapshot = ref<OutputSessionView | null>(null);
  const xiaomiAuth = ref<XiaomiAuthStatus | null>(null);
  const connectedXiaomiHardware = computed(() => {
    const current = snapshot.value;
    if (!current || current.protocol !== 'xiaomi' || !current.targetId) return '';
    const target = targets.value.find(
      (item) => item.protocol === 'xiaomi' && item.targetId === current.targetId,
    );
    return target?.hardware || target?.modelName || '';
  });
  const xiaomiNoFlacLocked = computed(() => isXiaomiNoFlacHardware(connectedXiaomiHardware.value));
  const diagnostics = ref('网络播放未开启');
  const remoteSearching = ref(false);
  const error = ref('');
  const busy = ref(false);
  const refreshing = ref(false);
  const connectingTargetId = ref<string | null>(null);
  const switchingLocal = ref(false);
  const browsing = ref(false);
  // 主进程按真实扫描生命周期上报，诊断文案在描述失败等场景下不是搜索态。
  const searching = computed(
    () => settingStore.networkPlaybackEnabled && (refreshing.value || remoteSearching.value),
  );
  const visibleTargets = computed(() => targets.value);
  let started = false;
  // 长期副作用宿主：与 store 单例同生命周期，永不 stop。
  // 避免 bind() 在 setup 阶段被调用时，watch 绑定到调用方组件 scope，
  // 组件卸载后同步静默失效（started 标记还会阻止重新注册）。
  const effects = effectScope(true);
  let browsingRequests = 0;
  let refreshFlight: Promise<void> | null = null;
  let discoveryRevision = 0;

  function apply(view: OutputView | null | undefined): void {
    if (!view) return;
    if (view.snapshot !== undefined) snapshot.value = view.snapshot;
    if (view.targets) targets.value = view.targets;
    if (typeof view.diagnostics === 'string') diagnostics.value = view.diagnostics;
    if (typeof view.searching === 'boolean') remoteSearching.value = view.searching;
    if (view.xiaomiAuth !== undefined) xiaomiAuth.value = view.xiaomiAuth;
  }

  function outputApi() {
    return window.electron?.output;
  }

  async function bind(): Promise<void> {
    if (started) return;
    const api = outputApi();
    if (!api) return;
    started = true;
    effects.run(() => {
      api.onEvent((event) => {
        if (event?.type === 'session-ended') {
          const payload =
            event.payload && typeof event.payload === 'object'
              ? (event.payload as { reason?: unknown; message?: unknown })
              : null;
          const message = typeof payload?.message === 'string' ? payload.message.trim() : '';
          error.value =
            message ||
            (payload?.reason === 'auth-expired'
              ? '小米登录已失效，请重新登录'
              : '设备已断开，已暂停并保留队列。不会自动改回本机播放');
        }
        if (event?.payload && typeof event.payload === 'object') apply(event.payload as OutputView);
      });
      watch(
        () => settingStore.networkPlaybackEnabled,
        (enabled) => {
          const revision = ++discoveryRevision;
          remoteSearching.value = false;
          void api
            .setEnabled(Boolean(enabled))
            .then((view) => {
              if (revision !== discoveryRevision) return;
              apply(view);
              if (enabled && browsing.value) {
                void (async () => {
                  await refreshFlight;
                  if (revision === discoveryRevision) await refresh();
                })();
              }
            })
            .catch((caught: unknown) => {
              if (revision !== discoveryRevision) return;
              diagnostics.value = caught instanceof Error ? caught.message : '网络播放开关未能同步';
            });
        },
        { immediate: true, flush: 'sync' },
      );
    });
  }

  async function refresh(): Promise<void> {
    if (!settingStore.networkPlaybackEnabled) return;
    if (refreshFlight) return refreshFlight;
    const api = outputApi();
    if (!api) return;
    refreshing.value = true;
    error.value = '';
    const revision = discoveryRevision;
    refreshFlight = (async () => {
      try {
        const nextTargets = await api.refresh();
        if (revision !== discoveryRevision) return;
        targets.value = nextTargets;
        const view = await api.getSession();
        if (revision === discoveryRevision) apply(view);
      } catch (caught) {
        if (revision !== discoveryRevision) return;
        error.value = caught instanceof Error ? caught.message : '刷新设备失败';
      } finally {
        refreshing.value = false;
        refreshFlight = null;
      }
    })();
    return refreshFlight;
  }

  async function setBrowsing(open: boolean): Promise<void> {
    browsingRequests = Math.max(0, browsingRequests + (open ? 1 : -1));
    const nextBrowsing = browsingRequests > 0;
    const changed = browsing.value !== nextBrowsing;
    browsing.value = nextBrowsing;
    const api = outputApi();
    if (!api) return;
    if (!changed) {
      if (open && nextBrowsing) await refresh();
      return;
    }
    try {
      await api.setBrowsing(nextBrowsing);
      if (nextBrowsing) await refresh();
    } catch (caught) {
      error.value = caught instanceof Error ? caught.message : '无法开始搜索';
    }
  }

  async function connect(targetId: string, pin?: string): Promise<{ ok: boolean; error?: string }> {
    const api = outputApi();
    if (!api) return { ok: false, error: '输出接口不可用' };
    if (!targetId.startsWith('local:')) {
      const { useListenTogetherStore } = await import('./listenTogether');
      if (useListenTogetherStore().joined) {
        error.value = '一起听进行中，已禁用网络投放';
        return { ok: false, error: error.value };
      }
    }
    busy.value = true;
    connectingTargetId.value = targetId;
    error.value = '';
    try {
      let initialMedia: { url: string; mime?: string; durationMs?: number } | undefined;
      let initialResolvedQuality: AudioQualityValue | undefined;
      let playerStore: ReturnType<typeof usePlayerStore> | null = null;
      const targetItem = targets.value.find((item) => item.targetId === targetId);
      const targetProtocol = targetItem?.protocol;
      if (targetProtocol === 'xiaomi') {
        // 小米封锁机型（L05B/L05C 等）仅支持 MP3；非封锁机型按偏好优先 FLAC，失败回退 MP3。
        // 交接前先用 /song/url 预解析，避免把本机 OGG/MKV 推给音箱。
        // 候选序列与切歌解析（resolver.ts）统一由 xiaomiQualityCandidates 生成。
        try {
          const { usePlayerStore: resolvePlayerStore } = await import('./player');
          const { getSongMp3Url } = await import('@/api/music');
          playerStore = resolvePlayerStore();
          const track = playerStore.currentTrackSnapshot;
          if (track?.hash && track.source !== 'cloud') {
            const preferredQuality =
              playerStore.currentAudioQualityOverride ?? settingStore.defaultAudioQuality;
            const lockedMp3 = isXiaomiNoFlacHardware(
              targetItem?.hardware || targetItem?.modelName || '',
            );
            const urlOptions = {
              albumId: track.albumId ?? undefined,
              albumAudioId:
                track.albumAudioId != null || track.mixSongId != null
                  ? Number(track.albumAudioId ?? track.mixSongId)
                  : undefined,
            };
            const durationMs =
              Number(track.duration) > 0 ? Number(track.duration) * 1000 : undefined;
            for (const candidate of xiaomiQualityCandidates(preferredQuality, lockedMp3)) {
              try {
                const res = await getSongMp3Url(track.hash, candidate.quality, urlOptions);
                const urls = extractMp3UrlsFromResponse(
                  res,
                  candidate.format === 'flac' ? isXiaomiCompatibleAudioUrl : isMp3AudioUrl,
                );
                if (!urls.length) continue;
                initialMedia = {
                  url: urls[0],
                  mime: isFlacAudioUrl(urls[0]) ? 'audio/flac' : 'audio/mpeg',
                  durationMs,
                };
                initialResolvedQuality =
                  candidate.format === 'flac'
                    ? isFlacAudioUrl(urls[0])
                      ? 'flac'
                      : '320'
                    : candidate.quality;
                break;
              } catch {
                // 尝试下一档音质候选。
              }
            }
          }
        } catch {
          // 预解析失败时主进程会按本机音源格式安全兜底。
        }
      }
      const result = await api.connect(targetId, pin, initialMedia);
      // 仅在交接成功后写入已解析音质，避免交接失败回滚本机播放时污染音质角标。
      if (result.ok && initialResolvedQuality && playerStore) {
        playerStore.currentResolvedAudioQuality = initialResolvedQuality;
      }
      if (!result.ok) error.value = outputErrorMessage(result.error);
      apply(await api.getSession());
      return result;
    } catch (caught) {
      error.value = caught instanceof Error ? caught.message : '连接失败';
      return { ok: false, error: error.value };
    } finally {
      busy.value = false;
      if (connectingTargetId.value === targetId) connectingTargetId.value = null;
    }
  }

  async function useLocal(): Promise<void> {
    const api = outputApi();
    if (!api) return;
    busy.value = true;
    switchingLocal.value = true;
    error.value = '';
    try {
      apply(await api.disconnect());
    } catch (caught) {
      error.value = caught instanceof Error ? caught.message : '切回本机失败';
    } finally {
      busy.value = false;
      switchingLocal.value = false;
    }
  }

  async function clearRecords(): Promise<void> {
    const api = outputApi();
    if (!api) return;
    apply(await api.clearRecords());
  }

  return {
    targets,
    visibleTargets,
    snapshot,
    xiaomiAuth,
    connectedXiaomiHardware,
    xiaomiNoFlacLocked,
    diagnostics,
    error,
    busy,
    refreshing,
    connectingTargetId,
    switchingLocal,
    searching,
    browsing,
    bind,
    refresh,
    setBrowsing,
    connect,
    useLocal,
    clearRecords,
  };
});

/** 从 /song/url 响应中取出符合谓词的音频候选直链（兼容 data 包裹与备份地址字段）。 */
function extractMp3UrlsFromResponse(payload: unknown, isMp3: (url: string) => boolean): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const body = payload as Record<string, unknown>;
  const nested =
    body.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : null;
  const primary = Array.isArray(body.url)
    ? body.url
    : Array.isArray(nested?.url)
      ? (nested?.url as unknown[])
      : [];
  const backupsRaw = body.backupUrl ?? body.backup_url ?? nested?.backupUrl ?? nested?.backup_url;
  const backups = Array.isArray(backupsRaw) ? backupsRaw : backupsRaw != null ? [backupsRaw] : [];
  const out: string[] = [];
  for (const item of [...primary, ...backups]) {
    if (typeof item === 'string' && isMp3(item) && !out.includes(item)) out.push(item);
  }
  return out;
}
