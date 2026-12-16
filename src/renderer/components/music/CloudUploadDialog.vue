<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useVModel } from '@vueuse/core';
import { Icon } from '@iconify/vue';
import Dialog from '@/components/ui/Dialog.vue';
import Button from '@/components/ui/Button.vue';
import Scrollbar from '@/components/ui/Scrollbar.vue';
import Checkbox from '@/components/ui/Checkbox.vue';
import {
  iconCheckMark,
  iconCloudUpload,
  iconFolderOpen,
  iconLoader2,
  iconSearch,
  iconUpload,
  iconX,
} from '@/icons';
import { useUserStore } from '@/stores/user';
import { useSettingStore } from '@/stores/setting';
import { useToastStore } from '@/stores/toast';
import { useCloudUploadStore, type CloudUploadItem } from '@/stores/cloudUpload';

interface Props {
  open?: boolean;
}
const props = withDefaults(defineProps<Props>(), { open: false });
const emit = defineEmits<{ (e: 'update:open', value: boolean): void }>();
const open = useVModel(props, 'open', emit, { defaultValue: false });

const userStore = useUserStore();
const settingStore = useSettingStore();
const toastStore = useToastStore();
const cloudUploadStore = useCloudUploadStore();

let disposed = false;
const picking = ref(false);
/** 后台上传确认弹窗 */
const showBackgroundConfirm = ref(false);
const backgroundDraft = ref(false);

const requestLeave = () => {
  if (cloudUploadStore.busy && !settingStore.cloudUploadBackgroundConfirmDismissed) {
    showBackgroundConfirm.value = true;
    return;
  }
  forceClose();
};

const forceClose = () => {
  open.value = false;
};

// 关闭请求先经过业务确认（上传中且未静音时弹后台上传确认），不能先发出 false 再回弹 true
const dialogOpen = computed({
  get: () => open.value,
  set: (value: boolean) => {
    if (value) {
      open.value = true;
      return;
    }
    requestLeave();
  },
});

const confirmBackgroundUpload = () => {
  settingStore.cloudUploadBackgroundConfirmDismissed = backgroundDraft.value;
  showBackgroundConfirm.value = false;
  forceClose();
};

const cancelBackgroundUpload = () => {
  showBackgroundConfirm.value = false;
};

// 对齐弹窗 onClosed：真正关闭后调用 service.dismiss()
watch(
  open,
  (value) => {
    if (value) return;
    showBackgroundConfirm.value = false;
    cloudUploadStore.dismiss();
  },
  { flush: 'sync' },
);

// 账号失效（Next accountInvalidated）：关闭后台确认框与主弹窗
watch(
  () => cloudUploadStore.accountInvalidatedRevision,
  () => {
    showBackgroundConfirm.value = false;
    forceClose();
  },
  { flush: 'sync' },
);

const pickAndStart = async (mode: 'file' | 'folder' | 'manual') => {
  if (disposed || picking.value || cloudUploadStore.busy || !userStore.isLoggedIn) return;
  picking.value = true;
  try {
    const result =
      mode === 'folder'
        ? await window.electron.cloud.pickUploadFiles('folder', false)
        : await window.electron.cloud.pickUploadFiles('file', mode === 'file');
    if (disposed) return;
    if (!result || result.canceled || !Array.isArray(result.paths) || result.paths.length === 0) {
      return;
    }
    if (mode === 'folder') cloudUploadStore.selectFolder(result.paths[0]);
    else cloudUploadStore.selectFiles(result.paths, mode === 'manual');
  } catch (error) {
    if (!disposed) {
      toastStore.danger(`选择文件失败：${(error as Error)?.message || String(error)}`);
    }
  } finally {
    if (!disposed) picking.value = false;
  }
};

// ===== 手动匹配表单 =====
const manualTitle = ref('');
const manualArtist = ref('');
const manualAlbum = ref('');
const querySignature = ref('');

const manualEditable = computed(() => !cloudUploadStore.searching && !cloudUploadStore.paused);
const manualShowResults = computed(
  () =>
    querySignature.value.length > 0 &&
    querySignature.value === `${manualTitle.value}\n${manualArtist.value}` &&
    !cloudUploadStore.searching,
);

watch(
  () => cloudUploadStore.step,
  (value) => {
    querySignature.value = '';
    if (value === 'manual') {
      const file = cloudUploadStore.manualFile;
      manualTitle.value = file?.title ?? '';
      manualArtist.value = file?.artist ?? '';
      manualAlbum.value = file?.album ?? '';
    } else {
      manualTitle.value = '';
      manualArtist.value = '';
      manualAlbum.value = '';
    }
  },
  { immediate: true },
);

const handleManualInput = () => {
  querySignature.value = '';
};

const handleManualSearch = () => {
  querySignature.value = `${manualTitle.value}\n${manualArtist.value}`;
  cloudUploadStore.searchManual(manualTitle.value, manualArtist.value);
};

const formatDurationMs = (value: unknown) => {
  const duration = Number(value ?? 0);
  if (!Number.isFinite(duration) || duration <= 0) return '--:--';
  const minutes = Math.floor(duration / 60000);
  const seconds = String(Math.floor(duration / 1000) % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
};

// ===== 进度列表 =====
const rowStateLabel = (item: CloudUploadItem) => {
  if (item.state === 'success') {
    const uploadLabel = item.instant ? '秒传成功' : '成功';
    const linkLabel = cloudUploadStore.isFileMatched(item) ? '已关联曲库' : '云端自动匹配';
    return `${uploadLabel} · ${linkLabel}`;
  }
  if (item.state === 'failed') return '失败';
  if (item.state === 'matching') return '匹配中';
  if (item.state === 'uploading') return '上传中';
  if (item.state === 'cancelled') return '已取消';
  return '等待中';
};

onBeforeUnmount(() => {
  disposed = true;
});
</script>

<template>
  <Dialog
    v-model:open="dialogOpen"
    title="上传到云盘"
    content-class="cloud-upload-dialog"
    flush-body
    no-scroll
    showClose
  >
    <template #title>
      <span class="flex items-center gap-2">
        <Icon :icon="iconCloudUpload" width="18" height="18" class="text-primary-text" />
        上传到云盘
      </span>
    </template>

    <!-- 选择上传方式 -->
    <template v-if="cloudUploadStore.step === 'pick'">
      <div class="cloud-upload-pick-body">
        <button class="cloud-upload-option" :disabled="picking" @click="pickAndStart('file')">
          <div class="cloud-upload-option-icon">
            <Icon :icon="iconUpload" width="20" height="20" />
          </div>
          <div class="min-w-0 flex-1 text-left">
            <div class="text-[13px] font-semibold text-text-main">上传歌曲</div>
            <div class="text-[11px] text-text-secondary">
              上传时自动匹配歌曲信息，支持多选，单文件不超过 100MB
            </div>
          </div>
        </button>
        <button class="cloud-upload-option" :disabled="picking" @click="pickAndStart('folder')">
          <div class="cloud-upload-option-icon">
            <Icon :icon="iconFolderOpen" width="20" height="20" />
          </div>
          <div class="min-w-0 flex-1 text-left">
            <div class="text-[13px] font-semibold text-text-main">上传文件夹</div>
            <div class="text-[11px] text-text-secondary">
              收集文件夹内所有音频文件后自动匹配上传
            </div>
          </div>
        </button>
        <button class="cloud-upload-option" :disabled="picking" @click="pickAndStart('manual')">
          <div class="cloud-upload-option-icon">
            <Icon :icon="iconSearch" width="20" height="20" />
          </div>
          <div class="min-w-0 flex-1 text-left">
            <div class="text-[13px] font-semibold text-text-main">匹配上传</div>
            <div class="text-[11px] text-text-secondary">
              上传时手动匹配歌曲信息，单文件不超过 100MB
            </div>
          </div>
        </button>
      </div>
    </template>

    <!-- 手动匹配：搜索表单 -->
    <template v-else-if="cloudUploadStore.step === 'manual'">
      <div class="cloud-manual-search">
        <div class="cloud-manual-file-info">
          <span class="text-[12px] text-text-secondary truncate">
            {{ cloudUploadStore.manualFile.name }}（{{
              ((cloudUploadStore.manualFile.size ?? 0) / 1048576).toFixed(1)
            }}
            MB）
          </span>
        </div>
        <div class="cloud-manual-form">
          <input
            v-model="manualTitle"
            class="cloud-manual-input"
            placeholder="歌名（必填）"
            :disabled="!manualEditable"
            @input="handleManualInput"
            @keydown.enter="handleManualSearch"
          />
          <input
            v-model="manualArtist"
            class="cloud-manual-input"
            placeholder="歌手"
            :disabled="!manualEditable"
            @input="handleManualInput"
            @keydown.enter="handleManualSearch"
          />
          <input
            v-model="manualAlbum"
            class="cloud-manual-input"
            placeholder="专辑（可选）"
            :disabled="!manualEditable"
            @keydown.enter="handleManualSearch"
          />
        </div>
        <Button
          variant="primary"
          size="default"
          class="self-end"
          :disabled="!manualTitle.trim() || cloudUploadStore.searching || cloudUploadStore.paused"
          @click="handleManualSearch"
        >
          <Icon
            v-if="cloudUploadStore.searching && !cloudUploadStore.paused"
            :icon="iconLoader2"
            width="14"
            height="14"
            class="animate-spin mr-1"
          />
          <Icon v-else :icon="iconSearch" width="14" height="14" class="mr-1" />
          搜索
        </Button>
        <div v-if="manualShowResults" class="cloud-manual-results">
          <div class="text-[12px] font-semibold text-text-main mb-2">
            {{
              cloudUploadStore.candidates.length > 0 ? '搜索结果（点击选择）' : '没有找到匹配歌曲'
            }}
          </div>
          <Scrollbar
            v-if="cloudUploadStore.candidates.length > 0"
            class="cloud-manual-result-list"
            :scrollbar-inset="3"
            :content-props="{ class: 'cloud-manual-result-list-content' }"
          >
            <div
              v-for="(item, idx) in cloudUploadStore.candidates"
              :key="idx"
              class="cloud-manual-result-row"
              @click="cloudUploadStore.uploadMatch(idx)"
            >
              <div class="min-w-0 flex-1">
                <div class="text-[13px] font-medium text-text-main truncate">
                  {{ item.title }}
                </div>
                <div class="text-[11px] text-text-secondary truncate">
                  {{ [item.artist, item.album_title].filter(Boolean).join(' · ') }}
                </div>
              </div>
              <span class="text-[11px] text-text-secondary shrink-0">
                {{ formatDurationMs(item.duration_ms) }}
              </span>
            </div>
          </Scrollbar>
        </div>
      </div>
    </template>

    <!-- 扫描 / 匹配 / 上传进度列表 -->
    <div v-if="cloudUploadStore.step === 'progress'" class="cloud-upload-progress-body">
      <div class="cloud-upload-progress-title text-[12px] font-semibold text-text-main">
        <span>{{ cloudUploadStore.statusLabel }}</span>
      </div>
      <Scrollbar
        class="cloud-upload-list"
        :scrollbar-inset="3"
        :content-props="{ class: 'cloud-upload-list-content' }"
      >
        <div class="flex flex-col">
          <div
            v-for="item in cloudUploadStore.files"
            :key="item.path"
            class="cloud-upload-row"
            :class="'status-' + item.state"
          >
            <Icon
              v-if="item.state === 'uploading' || item.state === 'matching'"
              :icon="iconLoader2"
              width="14"
              height="14"
              class="cloud-upload-spinner text-primary-text"
            />
            <Icon
              v-else-if="item.state === 'success'"
              :icon="iconCheckMark"
              width="14"
              height="14"
              class="text-[#10b981]"
            />
            <Icon
              v-else-if="item.state === 'failed'"
              :icon="iconX"
              width="14"
              height="14"
              class="text-[#ef4444]"
            />
            <div class="min-w-0 flex-1">
              <div class="text-[13px] font-medium text-text-main truncate">
                {{ item.title }}
              </div>
              <div v-if="item.error" class="text-[11px] text-[#ef4444]/80 truncate">
                {{ item.error }}
              </div>
              <div v-else class="text-[11px] text-text-secondary truncate">
                {{ [item.artist, item.name].filter(Boolean).join(' · ') }}
              </div>
            </div>
            <span class="text-[11px] text-text-secondary shrink-0">
              {{ rowStateLabel(item) }}
            </span>
          </div>
        </div>
      </Scrollbar>
    </div>

    <!-- 错误 / 暂停提示：所有步骤可见 -->
    <div
      v-if="cloudUploadStore.errorMessage"
      class="cloud-upload-error text-[12px] text-[#ef4444] mt-2"
    >
      {{ cloudUploadStore.errorMessage }}
    </div>

    <template #footer>
      <div class="cloud-upload-footer-content">
        <div v-if="cloudUploadStore.step === 'progress'" class="cloud-upload-footer-progress">
          <div class="cloud-upload-progress-track">
            <div
              class="cloud-upload-progress-value"
              :style="{ width: `${cloudUploadStore.progress * 100}%` }"
            ></div>
          </div>
          <span class="text-[11px] font-semibold text-text-secondary shrink-0">
            {{ cloudUploadStore.completedCount }} / {{ cloudUploadStore.total }}
          </span>
        </div>
        <div v-else class="flex-1"></div>
        <div class="flex items-center gap-2 shrink-0">
          <Button
            v-if="cloudUploadStore.step === 'manual' && !cloudUploadStore.paused"
            variant="secondary"
            size="default"
            :disabled="cloudUploadStore.searching"
            @click="cloudUploadStore.reset()"
          >
            返回
          </Button>
          <Button
            v-if="
              cloudUploadStore.step === 'pick' ||
              (cloudUploadStore.step === 'manual' && !cloudUploadStore.paused)
            "
            variant="secondary"
            size="default"
            @click="forceClose"
          >
            取消
          </Button>
          <Button
            v-if="cloudUploadStore.busy"
            variant="secondary"
            size="default"
            @click="cloudUploadStore.stop()"
          >
            取消上传
          </Button>
          <Button
            v-if="cloudUploadStore.paused"
            variant="primary"
            size="default"
            :disabled="!cloudUploadStore.canResume"
            @click="cloudUploadStore.resume()"
          >
            继续
          </Button>
          <Button
            v-if="cloudUploadStore.busy && !cloudUploadStore.paused"
            variant="primary"
            size="default"
            @click="requestLeave"
          >
            后台运行
          </Button>
          <Button
            v-if="cloudUploadStore.step === 'progress' && !cloudUploadStore.busy"
            variant="primary"
            size="default"
            @click="forceClose"
          >
            完成
          </Button>
        </div>
      </div>
    </template>
  </Dialog>

  <!-- 后台上传确认弹窗 -->
  <Dialog
    v-model:open="showBackgroundConfirm"
    content-class="cloud-upload-background-confirm-dialog"
    :close-on-escape="false"
    :close-on-interact-outside="false"
  >
    <template #title>
      <div class="flex items-center gap-2">
        <Icon :icon="iconCloudUpload" width="18" height="18" class="text-primary-text" />
        <span>上传将在后台继续</span>
      </div>
    </template>
    <div class="flex flex-col gap-4 py-1">
      <p class="text-[13px] text-text-secondary leading-relaxed">
        关闭此弹窗不会中断上传，你可以在标题栏「当前任务」面板中查看进度。
      </p>
      <label class="flex items-center gap-2 cursor-pointer select-none">
        <Checkbox
          :model-value="backgroundDraft"
          aria-label="以后不再提醒"
          @update:model-value="backgroundDraft = $event === true"
        />
        <span class="text-[12px] text-text-secondary">以后不再提醒</span>
      </label>
    </div>
    <template #footer>
      <Button variant="secondary" size="default" type="button" @click="cancelBackgroundUpload">
        留在本页
      </Button>
      <Button variant="primary" size="default" @click="confirmBackgroundUpload">我知道了</Button>
    </template>
  </Dialog>
</template>

<style scoped>
@reference "@/style.css";

.cloud-upload-option {
  @apply flex items-center gap-3 p-3.5 rounded-card border transition-all active:scale-[0.98] select-none;
  border-color: var(--border-subtle);
  background: var(--control-muted-bg);
}

.cloud-upload-pick-body {
  @apply flex flex-col gap-3;
  padding-right: 22px;
}

.cloud-upload-option:hover {
  border-color: color-mix(in srgb, var(--color-primary) 40%, var(--border-subtle));
  background: color-mix(in srgb, var(--color-primary) 5%, var(--control-muted-bg));
}

.cloud-upload-option:disabled {
  opacity: 0.5;
  pointer-events: none;
}

.cloud-upload-option-icon {
  @apply flex items-center justify-center w-10 h-10 rounded-control shrink-0;
  background: color-mix(in srgb, var(--color-primary) 12%, transparent);
  color: var(--color-primary-text);
}

.cloud-upload-progress-body {
  @apply flex min-h-0 flex-col gap-3;
}

.cloud-upload-progress-title {
  margin-right: 22px;
}

.cloud-upload-progress-track {
  width: 100%;
  height: 6px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--control-track-bg);
}

.cloud-upload-progress-value {
  height: 100%;
  border-radius: inherit;
  background: var(--color-primary);
  transition: width 0.3s ease;
}

.cloud-upload-list {
  height: clamp(180px, calc(100vh - 340px), 320px);
  min-height: 0;
}

:global(.cloud-upload-list-content) {
  padding-right: 22px;
}

.cloud-upload-footer-content {
  @apply flex w-full items-center justify-between gap-4;
}

.cloud-upload-footer-progress {
  @apply flex min-w-0 flex-1 items-center gap-3;
  max-width: 280px;
}

.cloud-upload-row {
  @apply flex items-center gap-2.5 px-2 py-2 rounded-control;
}

.cloud-upload-row:hover {
  background: var(--control-hover-bg);
}

.cloud-upload-spinner {
  animation: cloud-upload-spin 0.9s linear infinite;
}

@keyframes cloud-upload-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

:global(.dialog-content.cloud-upload-dialog) {
  width: 460px;
  max-width: calc(100vw - 32px);
  max-height: min(560px, calc(100vh - 64px));
}

:global(.dialog-content.cloud-upload-dialog) .dialog-body {
  @apply flex flex-col min-h-0 overflow-hidden;
}

.cloud-manual-search {
  @apply flex flex-col gap-3 min-h-0 flex-1;
  padding-right: 22px;
}

.cloud-manual-file-info {
  @apply px-2 py-1.5 rounded-control;
  background: var(--control-muted-bg);
}

.cloud-manual-form {
  @apply flex flex-col gap-2;
}

.cloud-manual-input {
  @apply w-full px-3 py-2 text-[13px] rounded-control outline-none transition-colors;
  background: var(--control-muted-bg);
  border: 1px solid var(--border-subtle);
  color: var(--color-text-main);
}

.cloud-manual-input::placeholder {
  color: var(--color-text-secondary);
  opacity: 1;
}

.cloud-manual-input:focus {
  border-color: var(--color-primary);
}

.cloud-manual-input:disabled {
  opacity: 0.6;
}

.cloud-manual-results {
  @apply flex flex-col min-h-0 flex-1;
}

.cloud-manual-result-list {
  height: clamp(100px, calc(100vh - 500px), 180px);
  min-height: 0;
}

:global(.cloud-manual-result-list-content) {
  padding-right: 22px;
  padding-bottom: 20px;
}

.cloud-manual-result-row {
  @apply flex items-center gap-2.5 px-2 py-2 rounded-control cursor-pointer transition-colors;
}

.cloud-manual-result-row:hover {
  background: var(--control-hover-bg);
}

.cloud-upload-error {
  margin-right: 22px;
  line-height: 1.5;
}

:global(.dialog-content.cloud-upload-background-confirm-dialog) {
  width: 400px;
  max-width: calc(100vw - 48px);
}
</style>
