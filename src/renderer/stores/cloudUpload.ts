// 云盘上传状态机（对齐 EchoMusicNext CloudUploadService 的行为）：
// 扫描 → 自动/手动匹配（统一 2 秒查询限流 + 结果缓存）→ 五阶段上传（auth / initiate /
// part / complete / add）。支持暂停/继续、验证挑战挂起、可取消的在途请求与任务中心联动。
import { computed, ref, shallowRef } from 'vue';
import { defineStore } from 'pinia';
import router from '@/router';
import { iconCloudUpload } from '@/icons';
import { useUserStore } from '@/stores/user';
import { useToastStore } from '@/stores/toast';
import { useAuthStore } from '@/stores/auth';
import { captureUserSession } from '@/utils/userSession';
import { watchUserSession } from '@/utils/watchUserSession';
import { requestKugouVerification } from '@/utils/kugouVerification';
import { BUILTIN_PLUGIN_ID, createTaskOwner, registerTask } from '@/plugins/taskPanel';
import type { PluginTaskHandle, TaskAction } from '@/plugins/taskPanel';
import {
  bestUploadMatch,
  buildUploadKeywords,
  clampRetryAfter,
  cloudApiErrorMessage,
  cloudNumber,
  cloudText,
  joinUploadArtists,
  type CloudApiFailureLike,
} from '@/utils/cloudUploadMatching';
import {
  cancelCloudRequest,
  createCloudRequestId,
  matchCloudUploadHash,
  requestCloudUploadStage,
  requestCloudUploadVerificationApi,
  searchCloudUploadSongs,
  type CloudUploadRawResult,
} from '@/api/cloudUpload';
import type { CloudUploadScanFile, CloudUploadScanResult } from '../../shared/cloud';

const TASK_ID = 'echo:cloud-upload';
const taskOwner = createTaskOwner(BUILTIN_PLUGIN_ID);

const LOOKUP_INTERVAL_MS = 2000;
const CACHE_MAX_ENTRIES = 512;
const CACHE_MAX_COST = 8 * 1024 * 1024;
const PART_SIZE = 1024 * 1024;

export type CloudUploadStep = 'pick' | 'manual' | 'progress';
export type CloudUploadPhase =
  'idle' | 'scanning' | 'matching' | 'uploading' | 'paused' | 'stopped' | 'done';
export type CloudUploadLookupKind = 'automatic' | 'manual' | 'hash' | null;
export type CloudUploadStage = 'auth' | 'initiate' | 'part' | 'complete' | 'add';
export type CloudUploadFileState =
  'pending' | 'matching' | 'uploading' | 'success' | 'failed' | 'cancelled';

export interface CloudUploadCandidate {
  id?: string;
  hash?: string;
  title?: string;
  artist?: string;
  artists?: Array<{ id?: number | null; name?: string }>;
  album_title?: string;
  duration_ms?: number | null;
  audio_id?: number | null;
  [key: string]: unknown;
}

export interface CloudUploadItem {
  path: string;
  name: string;
  title: string;
  artist: string;
  album: string;
  ext: string;
  size: number;
  modified: number;
  duration: number;
  hash: string;
  state: CloudUploadFileState;
  error: string;
  match: CloudUploadCandidate | null;
  standardHash: string;
  hashChecked: boolean;
  instant: boolean;
  sent: number;
}

export interface CloudUploadManualFile {
  title: string;
  artist: string;
  album: string;
  name: string;
  size: number;
}

interface ActiveRequest {
  id: string;
  token: number;
}

interface TransferInfo {
  host: string;
  authorization: string;
  uploadId: string;
}

interface CacheEntry {
  value: unknown;
  cost: number;
}

let scanSequence = 0;
let requestSequence = 0;

const cloneValue = <T>(value: T): T => {
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
};

// 捕获同步抛出的 IPC 调用异常，统一转为 Promise 拒绝路径
const safeInvoke = <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
};

export const useCloudUploadStore = defineStore('cloudUpload', () => {
  const userStore = useUserStore();
  const toastStore = useToastStore();
  const authStore = useAuthStore();

  // ===== 响应式状态 =====
  const step = ref<CloudUploadStep>('pick');
  const phase = ref<CloudUploadPhase>('idle');
  const files = ref<CloudUploadItem[]>([]);
  const candidates = ref<CloudUploadCandidate[]>([]);
  const errorMessage = ref('');
  const lookupKind = ref<CloudUploadLookupKind>(null);
  const activeRequest = shallowRef<ActiveRequest | null>(null);
  const resumeReady = ref(true);
  const accountInvalidatedRevision = ref(0);
  // 每次 notify 递增，用于让依赖非响应式游标（index / resumePhase 等）的计算属性失效
  const stateRevision = ref(0);

  // 供 Cloud.vue / 任务面板复用
  const changedRevision = ref(0);
  const openRequested = ref(0);
  const openHandled = ref(0);
  const openRequestMode = ref<'start' | 'detail'>('start');

  // ===== 非响应式运行时状态 =====
  let run = 0;
  let scanJobId = '';
  let scanInFlight = false;
  let index = 0;
  let keywordIndex = 0;
  let lookupKey = '';
  let lookupTimer: ReturnType<typeof setTimeout> | null = null;
  let lookupTimerActive = false;
  let cooldownTimer: ReturnType<typeof setTimeout> | null = null;
  let lastLookup = -LOOKUP_INTERVAL_MS;
  let resumeAt = 0;
  let resumePhase: CloudUploadPhase = 'idle';
  let partIndex = 0;
  let partReading = false;
  let partRun = 0;
  let statChecking = false;
  let stage: CloudUploadStage = 'auth';
  let authorization = '';
  let storedHash = '';
  let transfer: TransferInfo | null = null;
  let verificationController: AbortController | null = null;
  let task: PluginTaskHandle | null = null;
  let taskFinished = false;
  const lookupCache = new Map<string, CacheEntry>();
  let lookupCacheCost = 0;

  // ===== 计算属性 =====
  const busy = computed(() => {
    const value = phase.value;
    return (
      value === 'scanning' || value === 'matching' || value === 'uploading' || value === 'paused'
    );
  });
  const paused = computed(() => phase.value === 'paused');
  const searching = computed(() => lookupKind.value === 'manual');
  const canResume = computed(() => {
    void stateRevision.value;
    return paused.value && !activeRequest.value && resumeReady.value && Date.now() >= resumeAt;
  });
  const total = computed(() => files.value.length);
  const succeededCount = computed(
    () => files.value.filter((item) => item.state === 'success').length,
  );
  const failedCount = computed(() => files.value.filter((item) => item.state === 'failed').length);
  const instantCount = computed(
    () => files.value.filter((item) => item.state === 'success' && item.instant).length,
  );
  const completedCount = computed(() => succeededCount.value + failedCount.value);

  const progress = computed(() => {
    void stateRevision.value;
    const list = files.value;
    if (!list.length) return 0;
    if (phase.value === 'matching' || (phase.value === 'paused' && resumePhase === 'matching')) {
      return (0.2 * index) / list.length;
    }
    let fraction = completedCount.value;
    const current = list[index];
    if (current && current.state === 'uploading' && current.size > 0) {
      fraction += current.sent / current.size;
    }
    return Math.min(1, Math.max(0, 0.2 + (0.8 * fraction) / list.length));
  });

  const statusLabel = computed(() => {
    void stateRevision.value;
    switch (phase.value) {
      case 'scanning':
        return '正在读取音频文件...';
      case 'paused':
        return '上传已暂停';
      case 'matching':
        return `正在匹配歌曲信息 ${index}/${total.value}`;
      case 'uploading':
        return `正在上传 ${completedCount.value}/${total.value}`;
      case 'stopped':
        return '上传已取消';
      case 'done':
        return `上传完成，成功 ${succeededCount.value}，失败 ${failedCount.value}，秒传 ${instantCount.value}`;
      default:
        return '上传音乐';
    }
  });

  const manualFile = computed<CloudUploadManualFile>(() => {
    const first = files.value[0];
    if (!first) return { title: '', artist: '', album: '', name: '', size: 0 };
    return {
      title: first.title,
      artist: first.artist,
      album: first.album,
      name: first.name,
      size: first.size,
    };
  });

  const isFileMatched = (item: CloudUploadItem): boolean =>
    cloudNumber(item.match?.audio_id) > 0 || cloudNumber(item.match?.id) > 0;

  // ===== 提示与任务中心 =====
  const emitNotice = (message: string, warning: boolean, success = false) => {
    if (!message) return;
    if (warning) toastStore.warning(message);
    else if (success) toastStore.success(message);
    else toastStore.info(message);
  };

  const buildTaskActions = (): TaskAction[] => {
    const actions: TaskAction[] = [
      {
        id: 'view',
        label: busy.value ? '查看进度' : '查看结果',
        variant: 'ghost',
        closePanel: true,
        onClick: () => {
          void openDetailFromTask();
        },
      },
    ];
    if (paused.value) {
      actions.push({
        id: 'resume',
        label: '继续上传',
        variant: 'ghost',
        disabled: !canResume.value,
        onClick: () => resume(),
      });
    }
    if (busy.value) {
      actions.push({
        id: 'stop',
        label: '取消上传',
        variant: 'ghost',
        onClick: () => stop(),
      });
    }
    return actions;
  };

  const publishTask = () => {
    if (!task || !task.active) return;
    const patch = {
      progress: {
        label: statusLabel.value,
        ...(total.value > 0
          ? {
              done: completedCount.value,
              total: total.value,
              percent: progress.value * 100,
            }
          : {}),
      },
      error: errorMessage.value || undefined,
      actions: buildTaskActions(),
    };
    if (!busy.value && step.value === 'progress' && !taskFinished) {
      taskFinished = true;
      const terminal =
        phase.value === 'stopped' ? 'aborted' : failedCount.value > 0 ? 'error' : 'completed';
      task.finish(terminal, patch);
    } else {
      task.update(patch);
    }
  };

  const notify = () => {
    stateRevision.value += 1;
    publishTask();
  };

  const registerUploadTask = () => {
    if (task && task.active) task.dismiss();
    task = registerTask(taskOwner, {
      id: TASK_ID,
      name: '云盘上传',
      icon: iconCloudUpload,
      status: 'running',
      retention: 'action-required',
      progress: { label: statusLabel.value, percent: progress.value * 100 },
      actions: buildTaskActions(),
    });
    taskFinished = false;
  };

  const removeTask = () => {
    if (task) {
      task.dismiss();
      task = null;
    }
    taskFinished = false;
  };

  const openDetailFromTask = async () => {
    if (!userStore.isLoggedIn) return;
    if (router.currentRoute.value.name !== 'cloud') {
      try {
        await router.push({ name: 'cloud' });
      } catch {
        // 导航失败仍尝试请求页面打开弹窗
      }
    }
    requestOpen('detail');
  };

  // ===== 查询缓存与节流 =====
  const kindCode = (kind: Exclude<CloudUploadLookupKind, null>): number =>
    kind === 'hash' ? 3 : kind === 'manual' ? 2 : 1;

  const putCache = (key: string, value: unknown) => {
    let cost = 0;
    try {
      cost = (JSON.stringify(value) ?? '').length * 2;
    } catch {
      cost = 0;
    }
    const existing = lookupCache.get(key);
    if (existing) {
      lookupCacheCost -= existing.cost;
      lookupCache.delete(key);
    }
    lookupCache.set(key, { value: cloneValue(value), cost });
    lookupCacheCost += cost;
    while (lookupCache.size > CACHE_MAX_ENTRIES || lookupCacheCost > CACHE_MAX_COST) {
      const oldest = lookupCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const entry = lookupCache.get(oldest);
      if (entry) lookupCacheCost -= entry.cost;
      lookupCache.delete(oldest);
    }
  };

  const clearLookupTimer = () => {
    if (lookupTimer !== null) clearTimeout(lookupTimer);
    lookupTimer = null;
    lookupTimerActive = false;
  };

  const startLookupTimer = (delay: number) => {
    clearLookupTimer();
    lookupTimerActive = true;
    lookupTimer = setTimeout(
      () => {
        lookupTimer = null;
        lookupTimerActive = false;
        dispatchLookup();
      },
      Math.max(0, delay),
    );
  };

  const clearCooldownTimer = () => {
    if (cooldownTimer !== null) clearTimeout(cooldownTimer);
    cooldownTimer = null;
  };

  const scheduleCooldown = () => {
    clearCooldownTimer();
    const remaining = resumeAt - Date.now();
    if (remaining <= 0) {
      const changed = !resumeReady.value;
      resumeReady.value = true;
      if (changed) notify();
      return;
    }
    resumeReady.value = false;
    cooldownTimer = setTimeout(() => {
      cooldownTimer = null;
      scheduleCooldown();
    }, remaining);
  };

  // ===== 请求生命周期 =====
  const beginRequest = (): ActiveRequest | null => {
    if (!userStore.isLoggedIn) return null;
    const entry: ActiveRequest = { id: createCloudRequestId(), token: ++requestSequence };
    activeRequest.value = entry;
    return entry;
  };

  const finishActiveRequest = () => {
    activeRequest.value = null;
  };

  const isCurrentRequest = (request: ActiveRequest): boolean =>
    activeRequest.value !== null && activeRequest.value.token === request.token;

  const maybeNotifyAuthExpired = (error: CloudApiFailureLike) => {
    if (error?.kind !== 'authentication') return;
    try {
      authStore.showSessionExpiredDialog();
    } catch {
      // 登录过期弹窗失败不影响上传状态机
    }
  };

  const settleVerification = (request: ActiveRequest, verified: boolean) => {
    if (!isCurrentRequest(request)) return;
    verificationController = null;
    finishActiveRequest();
    if (verified) {
      handleReject({ kind: 'verification_complete', message: '安全验证已完成，请确认后继续上传' });
    } else {
      handleReject({ kind: 'cancelled', message: '' });
    }
  };

  const suspendForVerification = (request: ActiveRequest, eventId: string) => {
    pause('请完成账号安全验证，再确认继续上传', 60);
    if (!isCurrentRequest(request)) return;
    const controller = new AbortController();
    verificationController = controller;
    requestKugouVerification({ eventId }, requestCloudUploadVerificationApi, {
      signal: controller.signal,
    }).then(
      () => settleVerification(request, true),
      () => settleVerification(request, false),
    );
  };

  const onRequestResult = (request: ActiveRequest, result: CloudUploadRawResult) => {
    if (!isCurrentRequest(request)) return;
    if (result.ok === false && result.error?.kind === 'challenge') {
      const eventId = cloudText(result.error.challenge?.event_id).trim();
      if (eventId) {
        suspendForVerification(request, eventId);
        return;
      }
    }
    finishActiveRequest();
    if (!result.ok) {
      maybeNotifyAuthExpired(result.error);
      handleReject(result.error);
      return;
    }
    handleAccept(result.body);
  };

  const handleAccept = (payload: unknown) => {
    if (lookupKind.value !== null) {
      const kind = lookupKind.value;
      putCache(`${kindCode(kind)}:${lookupKey}`, payload);
      applyLookup(kind, payload);
      return;
    }
    handleStageAccept(payload);
  };

  const pause = (message: string, seconds: number) => {
    if (phase.value !== 'paused') resumePhase = phase.value;
    phase.value = 'paused';
    errorMessage.value = message;
    const now = Date.now();
    resumeAt = Math.max(resumeAt, now + Math.trunc(seconds) * 1000);
    if (resumeAt > now) scheduleCooldown();
    else {
      clearCooldownTimer();
      resumeReady.value = true;
    }
    notify();
  };

  const handleReject = (error: CloudApiFailureLike) => {
    const kind = cloudText(error?.kind);
    const code = typeof error?.code === 'number' ? error.code : null;
    const initialMessage = cloudApiErrorMessage(error, '上传请求失败');
    if (lookupKind.value === null && index < files.value.length) {
      const current = files.value[index];
      if (kind === 'verification_complete') {
        current.state = 'pending';
        current.error = '';
      } else {
        current.state = 'failed';
        current.error = initialMessage;
        index += 1;
      }
      authorization = '';
      transfer = null;
    }
    if (kind === 'file' || kind === 'input') {
      errorMessage.value = initialMessage;
      notify();
      setTimeout(() => uploadNext(), 0);
      return;
    }
    let message = initialMessage;
    const risk =
      kind === 'challenge' ||
      code === 403 ||
      code === 429 ||
      kind === 'business' ||
      kind === 'authentication';
    if (kind === 'challenge') {
      message = '需要账号安全验证，上传已暂停；处理后再继续';
    } else if (code === 429) {
      message = '请求过于频繁，上传已暂停，请稍后继续';
    } else if (kind === 'transport' && lookupKind.value === null) {
      message += '；当前文件未重试，请先刷新云盘核对';
    }
    const retryAfter = clampRetryAfter(error?.retry_after_seconds);
    pause(message, Math.max(risk ? 60 : 0, retryAfter));
  };

  // ===== 查询流程 =====
  const dispatchLookup = () => {
    if (paused.value || activeRequest.value || lookupKind.value === null) return;
    const now = Date.now();
    const remaining = Math.max(LOOKUP_INTERVAL_MS - (now - lastLookup), resumeAt - now);
    if (remaining > 0) {
      startLookupTimer(remaining);
      return;
    }
    errorMessage.value = '';
    lastLookup = Date.now();
    const kind = lookupKind.value;
    const key = lookupKey;
    const request = beginRequest();
    if (!request) {
      pause('网络暂不可用，请稍后继续', 0);
      return;
    }
    notify();
    const pending =
      kind === 'hash'
        ? matchCloudUploadHash(key, request.id)
        : searchCloudUploadSongs(key, kind === 'manual' ? 30 : 3, request.id);
    pending.then((result) => onRequestResult(request, result));
  };

  const startLookup = (kind: Exclude<CloudUploadLookupKind, null>, key: string) => {
    lookupKind.value = kind;
    lookupKey = key;
    const cached = lookupCache.get(`${kindCode(kind)}:${key}`);
    if (cached) {
      const currentRun = run;
      setTimeout(() => {
        if (currentRun === run && !paused.value) {
          applyLookup(kind, cloneValue(cached.value));
        }
      }, 0);
      return;
    }
    const now = Date.now();
    if (resumeAt > now) errorMessage.value = '查询冷却中，请稍后';
    const delay = Math.max(0, LOOKUP_INTERVAL_MS - (now - lastLookup), resumeAt - now);
    startLookupTimer(delay);
    notify();
  };

  const applyLookup = (kind: Exclude<CloudUploadLookupKind, null>, response: any) => {
    lookupKind.value = null;
    if (kind === 'manual') {
      const items = Array.isArray(response?.page?.items) ? response.page.items : [];
      candidates.value = items.map((item: CloudUploadCandidate) => ({
        ...item,
        artist: joinUploadArtists(item),
      }));
      notify();
      if (!candidates.value.length) {
        emitNotice('未找到匹配的歌曲，请修改搜索条件重试', true);
      }
      return;
    }
    if (index >= files.value.length) return;
    const current = files.value[index];
    if (kind === 'automatic') {
      const items = Array.isArray(response?.page?.items) ? response.page.items : [];
      current.match = bestUploadMatch(current, items);
      keywordIndex += 1;
      matchNext();
      return;
    }
    if (kind === 'hash') {
      current.hashChecked = true;
      current.standardHash = current.hash;
      const matches = Array.isArray(response?.matches) ? response.matches : [];
      for (const row of matches) {
        if (!row || typeof row !== 'object') continue;
        const hash = cloudText(row.audio_info?.hash);
        const audio = cloudNumber(row.audio_id);
        const album = cloudNumber(row.album_audio_id);
        if (!hash && audio <= 0 && album <= 0) continue;
        if (hash) current.standardHash = hash.toLowerCase();
        if (!current.artist) current.artist = cloudText(row.author_name);
        if (cloudNumber(current.match?.audio_id) <= 0 && audio > 0) {
          if (!current.match) current.match = {};
          current.match.audio_id = audio;
        }
        if (cloudNumber(current.match?.id) <= 0 && album > 0) {
          if (!current.match) current.match = {};
          current.match.id = String(album);
        }
        break;
      }
      uploadNext();
    }
  };

  // ===== 上传流程 =====
  const transferFields = () => ({
    transfer_host: transfer?.host || '',
    transfer_authorization: transfer?.authorization || '',
    transfer_upload_id: transfer?.uploadId || '',
  });

  const uploadStage = (nextStage: CloudUploadStage, query: Record<string, unknown>) => {
    stage = nextStage;
    const request = beginRequest();
    if (!request) {
      pause('网络暂不可用，当前文件未自动重试', 0);
      return;
    }
    notify();
    requestCloudUploadStage({ stage: nextStage, ...query }, request.id).then((result) =>
      onRequestResult(request, result),
    );
  };

  const finishFile = (success: boolean, error = '') => {
    if (index >= files.value.length) return;
    const current = files.value[index];
    current.state = success ? 'success' : 'failed';
    current.error = error;
    if (success) current.sent = current.size;
    authorization = '';
    transfer = null;
    storedHash = '';
    index += 1;
    notify();
    setTimeout(() => uploadNext(), 0);
  };

  const handleStageAccept = (payload: any) => {
    if (index >= files.value.length || phase.value !== 'uploading') return;
    const current = files.value[index];
    const data = payload && typeof payload === 'object' ? payload : {};
    const nextPart = () => {
      partIndex += 1;
      readUploadPart();
    };
    const add = () => {
      uploadStage('add', {
        file: {
          // add_files.name 是可下载文件名，需保留原始后缀；单独的 ext 不会补回歌名里去掉的后缀
          name: current.name,
          ext: current.ext,
          author_name: current.artist,
          hash: storedHash,
          hash_std: current.standardHash,
          audio_id: cloudNumber(current.match?.audio_id) || 0,
          album_audio_id: cloudNumber(current.match?.id) || 0,
          size: current.size,
          timelen: current.duration,
        },
      });
    };
    switch (stage) {
      case 'auth':
        authorization = cloudText(data.authorization);
        if (!authorization) {
          finishFile(false, '上传授权为空');
          return;
        }
        uploadStage('initiate', { hash: current.hash, ext: current.ext, authorization });
        break;
      case 'initiate': {
        const uploadId = cloudText(data.upload_id);
        if (!uploadId) {
          const bssHash = cloudText(data['x-bss-hash']);
          if (!bssHash) {
            finishFile(false, '上传服务未返回有效会话');
            return;
          }
          current.instant = true;
          current.sent = current.size;
          storedHash = cloudText(data['x-bss-filename']) || bssHash;
          add();
        } else {
          transfer = {
            host: cloudText(data.external_host),
            authorization,
            uploadId,
          };
          nextPart();
        }
        break;
      }
      case 'part':
        current.sent = Math.min(current.size, partIndex * PART_SIZE);
        if (current.sent < current.size) nextPart();
        else {
          uploadStage('complete', {
            hash: current.hash,
            ...transferFields(),
            parts: partIndex,
          });
        }
        break;
      case 'complete':
        storedHash = cloudText(data['x-bss-filename']) || current.hash;
        add();
        break;
      case 'add':
        finishFile(true);
        break;
    }
  };

  const readUploadPart = () => {
    if (partReading || index >= files.value.length) return;
    const current = files.value[index];
    const snapshot = { path: current.path, size: current.size, modified: current.modified };
    const partNumber = partIndex;
    partRun = run;
    partReading = true;
    const handleFinished = (result?: { ok: boolean; data?: string; error?: string }) => {
      partReading = false;
      if (partRun !== run) {
        if (phase.value === 'uploading') uploadNext();
        return;
      }
      if (phase.value !== 'uploading') return;
      if (!result || !result.ok) {
        finishFile(false, (result && result.error) || '读取上传分片失败');
        return;
      }
      if (!result.data) {
        finishFile(false, '读取上传分片失败');
        return;
      }
      const file = files.value[index];
      if (!file || !transfer) return;
      uploadStage('part', {
        hash: file.hash,
        ...transferFields(),
        part: partNumber,
        data: result.data,
      });
    };
    safeInvoke(() => window.electron.cloud.readUploadPart({ ...snapshot, part: partNumber })).then(
      (result) => handleFinished(result),
      () => handleFinished(undefined),
    );
  };

  const uploadNext = () => {
    if (phase.value !== 'uploading' || activeRequest.value || partReading || statChecking) return;
    while (
      index < files.value.length &&
      (files.value[index].state === 'failed' || files.value[index].state === 'success')
    ) {
      index += 1;
    }
    if (index >= files.value.length) {
      phase.value = 'done';
      lookupKind.value = null;
      notify();
      if (succeededCount.value > 0) markChanged();
      emitNotice(statusLabel.value, failedCount.value > 0, true);
      return;
    }
    const current = files.value[index];
    statChecking = true;
    const capturedRun = run;
    const currentIndex = index;
    const finishCheck = (ok: boolean) => {
      statChecking = false;
      if (capturedRun !== run || phase.value !== 'uploading' || index !== currentIndex) return;
      if (!ok) {
        finishFile(false, '文件已变化，请重新选择');
        return;
      }
      const file = files.value[index];
      if (!file) return;
      if (!file.hashChecked) {
        startLookup('hash', file.hash);
        return;
      }
      file.state = 'uploading';
      partIndex = 0;
      authorization = '';
      storedHash = '';
      transfer = null;
      uploadStage('auth', { hash: file.hash });
    };
    safeInvoke(() =>
      window.electron.cloud.checkUploadFile({
        path: current.path,
        size: current.size,
        modified: current.modified,
      }),
    ).then(
      (result) => finishCheck(Boolean(result && result.ok)),
      () => finishCheck(false),
    );
  };

  const matchNext = () => {
    if (phase.value !== 'matching') return;
    while (index < files.value.length && files.value[index].state === 'failed') index += 1;
    if (index >= files.value.length) {
      index = 0;
      phase.value = 'uploading';
      notify();
      uploadNext();
      return;
    }
    const current = files.value[index];
    current.state = 'matching';
    const keys = buildUploadKeywords(current);
    if (current.match || keywordIndex >= keys.length) {
      current.state = 'pending';
      index += 1;
      keywordIndex = 0;
      notify();
      setTimeout(() => matchNext(), 0);
      return;
    }
    startLookup('automatic', keys[keywordIndex]);
  };

  const searchManual = (title: string, artist: string) => {
    if (
      busy.value ||
      step.value !== 'manual' ||
      !files.value.length ||
      activeRequest.value ||
      lookupTimerActive ||
      lookupKind.value !== null
    ) {
      return;
    }
    const keyword = `${title || ''} ${artist || ''}`.replace(/\s+/g, ' ').trim();
    if (!String(title || '').trim() || !keyword) return;
    errorMessage.value = '';
    candidates.value = [];
    startLookup('manual', keyword);
  };

  const uploadMatch = (candidateIndex: number) => {
    if (busy.value || step.value !== 'manual' || searching.value || !files.value.length) return;
    if (
      !Number.isInteger(candidateIndex) ||
      candidateIndex < 0 ||
      candidateIndex >= candidates.value.length
    ) {
      return;
    }
    if (files.value[0].state === 'failed') return;
    const candidate = candidates.value[candidateIndex];
    if (!cloudText(candidate?.hash)) return;
    if (!task || !task.active) registerUploadTask();
    files.value[0].match = candidate;
    index = 0;
    phase.value = 'uploading';
    step.value = 'progress';
    notify();
    uploadNext();
  };

  const resume = () => {
    if (!canResume.value || !userStore.isLoggedIn) return;
    phase.value = resumePhase;
    errorMessage.value = '';
    notify();
    if (lookupKind.value !== null) startLookup(lookupKind.value, lookupKey);
    else if (phase.value === 'matching') matchNext();
    else uploadNext();
  };

  const cancelPending = () => {
    clearLookupTimer();
    clearCooldownTimer();
    if (phase.value === 'scanning' && scanJobId) {
      void window.electron.cloud.cancelUploadScan(scanJobId).catch(() => undefined);
    }
    if (activeRequest.value) {
      const requestId = activeRequest.value.id;
      activeRequest.value = null;
      cancelCloudRequest(requestId);
    }
    if (verificationController) {
      const controller = verificationController;
      verificationController = null;
      controller.abort();
    }
    lookupKind.value = null;
    authorization = '';
    transfer = null;
    storedHash = '';
  };

  const stop = () => {
    if (!busy.value && !searching.value) return;
    const uncertainAdd =
      stage === 'add' &&
      lookupKind.value === null &&
      (Boolean(activeRequest.value) || paused.value);
    run += 1;
    cancelPending();
    phase.value = 'stopped';
    errorMessage.value = '';
    for (const file of files.value) {
      if (file.state !== 'success' && file.state !== 'failed') file.state = 'cancelled';
    }
    notify();
    if (succeededCount.value > 0 || uncertainAdd) markChanged();
  };

  const reset = () => {
    if (busy.value || scanInFlight) return;
    run += 1;
    cancelPending();
    removeTask();
    files.value = [];
    candidates.value = [];
    index = 0;
    keywordIndex = 0;
    step.value = 'pick';
    phase.value = 'idle';
    errorMessage.value = '';
    notify();
  };

  const dismiss = () => {
    if (busy.value) return;
    if (searching.value) stop();
    reset();
  };

  // ===== 扫描 =====
  const applyScanResult = (result: CloudUploadScanResult, manualMode: boolean) => {
    if (result.truncated) emitNotice('文件数量超过扫描上限，已截断', true);
    files.value = (result.files || []).map((row: CloudUploadScanFile) => ({
      path: row.path,
      name: row.name,
      title: row.title,
      artist: row.artist,
      album: row.album,
      ext: row.ext,
      size: row.size,
      modified: row.modified,
      duration: row.duration,
      hash: row.hash,
      state: row.state === 'failed' ? 'failed' : 'pending',
      error: row.error || '',
      match: null,
      standardHash: '',
      hashChecked: false,
      instant: false,
      sent: 0,
    }));
    if (!files.value.length) {
      phase.value = 'done';
      step.value = 'pick';
      errorMessage.value = '没有可上传的音频文件';
      removeTask();
      notify();
      emitNotice(errorMessage.value, true);
      return;
    }
    if (manualMode && files.value[0].state === 'failed') {
      phase.value = 'done';
      step.value = 'progress';
      errorMessage.value = files.value[0].error;
      notify();
      emitNotice(errorMessage.value, true);
      return;
    }
    if (manualMode) {
      phase.value = 'idle';
      step.value = 'manual';
      removeTask();
      notify();
      return;
    }
    if (failedCount.value > 0) {
      emitNotice(`${failedCount.value} 个文件被跳过（超出大小限制或读取失败）`, true);
    }
    index = 0;
    phase.value = 'matching';
    notify();
    matchNext();
  };

  const startScan = (paths: string[], folder: boolean, manualMode: boolean) => {
    if (!userStore.isLoggedIn || busy.value || scanInFlight || paths.length === 0) return;
    // reset 自己会递增 run，这里不再重复递增
    reset();
    phase.value = 'scanning';
    step.value = 'progress';
    scanJobId = `cloud-scan-${Date.now().toString(36)}-${++scanSequence}`;
    scanInFlight = true;
    const sessionCurrent = captureUserSession(userStore);
    registerUploadTask();
    taskFinished = false;
    notify();
    const currentRun = run;
    safeInvoke(() =>
      window.electron.cloud.scanUploadFiles(paths, folder, manualMode, scanJobId),
    ).then(
      (result) => {
        scanInFlight = false;
        if (currentRun !== run || !sessionCurrent()) return;
        if (!result || result.canceled) return;
        applyScanResult(result, manualMode);
      },
      () => {
        scanInFlight = false;
        if (currentRun !== run || !sessionCurrent()) return;
        applyScanResult({ canceled: false, files: [], truncated: false }, manualMode);
      },
    );
  };

  const selectFiles = (paths: string[], manualMode = false) => {
    startScan(paths, false, manualMode);
  };

  const selectFolder = (folderPath: string) => {
    startScan([folderPath], true, false);
  };

  // ===== 会话切换 =====
  const resetSession = () => {
    run += 1;
    cancelPending();
    removeTask();
    lookupCache.clear();
    lookupCacheCost = 0;
    clearCooldownTimer();
    resumeAt = 0;
    resumeReady.value = true;
    files.value = [];
    candidates.value = [];
    index = 0;
    keywordIndex = 0;
    partIndex = 0;
    partReading = false;
    statChecking = false;
    step.value = 'pick';
    phase.value = 'idle';
    errorMessage.value = '';
    openHandled.value = openRequested.value;
    accountInvalidatedRevision.value += 1;
    notify();
  };

  watchUserSession(userStore, () => resetSession(), { flush: 'sync' });

  // ===== 对外兼容接口（Cloud.vue） =====
  const requestOpen = (mode: 'start' | 'detail' = 'detail') => {
    if (!userStore.isLoggedIn) return;
    if (mode === 'start' && !busy.value) reset();
    openRequestMode.value = mode;
    openRequested.value += 1;
  };

  const consumeOpenRequest = () => {
    if (openRequested.value <= openHandled.value) return false;
    openHandled.value = openRequested.value;
    return true;
  };

  const requestAbort = (...args: unknown[]) => {
    void args;
    stop();
  };

  const markChanged = () => {
    changedRevision.value += 1;
  };

  return {
    // 状态
    step,
    phase,
    files,
    candidates,
    errorMessage,
    lookupKind,
    activeRequest,
    accountInvalidatedRevision,
    // 计算属性
    busy,
    paused,
    searching,
    canResume,
    total,
    succeededCount,
    failedCount,
    instantCount,
    completedCount,
    progress,
    statusLabel,
    manualFile,
    // Cloud.vue 兼容字段
    changedRevision,
    openRequested,
    openHandled,
    openRequestMode,
    // 查询接口
    isFileMatched,
    // 动作
    selectFiles,
    selectFolder,
    searchManual,
    uploadMatch,
    resume,
    stop,
    reset,
    dismiss,
    requestOpen,
    consumeOpenRequest,
    requestAbort,
    markChanged,
  };
});
