<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import Dialog from '@/components/ui/Dialog.vue';
import Button from '@/components/ui/Button.vue';
import type { NetworkIdentityPermissionState } from '../../../../shared/domainAffinity';

const props = defineProps<{
  permissionState: NetworkIdentityPermissionState | null;
}>();

const emit = defineEmits<{
  granted: [state: NetworkIdentityPermissionState];
  'update:permissionState': [state: NetworkIdentityPermissionState];
}>();

const open = defineModel<boolean>('open', { default: false });

const busy = ref(false);
const requestedOnce = ref(false);
const feedbackMessage = ref('');
const currentState = ref<NetworkIdentityPermissionState | null>(props.permissionState);

watch(
  () => props.permissionState,
  (next) => {
    currentState.value = next;
  },
  { immediate: true },
);

watch(open, (visible) => {
  if (visible) {
    requestedOnce.value = false;
    feedbackMessage.value = '';
    currentState.value = props.permissionState;
  }
});

const status = computed(() => currentState.value?.status ?? 'denied');

const statusSummary = computed(() => {
  switch (status.value) {
    case 'not-determined':
      return 'EchoMusic 尚未请求 macOS「定位服务」权限。点击下方按钮发起系统授权后，即可识别当前 Wi-Fi 并启用域名亲和性。';
    case 'disabled':
      return '当前 Mac 的系统「定位服务」总开关未开启，EchoMusic 无法读取 Wi-Fi 名称。';
    case 'restricted':
      return '当前 Mac 的定位服务受系统策略或屏幕使用时间限制，无法授予 EchoMusic 权限。';
    case 'unavailable':
      return '当前客户端未包含 macOS 原生网络识别组件，请更新或重新安装应用后再试。';
    case 'denied':
    default:
      return 'EchoMusic 尚未获得 macOS「定位服务」权限，系统会屏蔽当前 Wi-Fi 名称，域名亲和性无法生效。';
  }
});

const guideSteps = computed<string[]>(() => {
  if (status.value === 'unavailable') return [];
  if (status.value === 'disabled') {
    return [
      '点击下方「打开系统设置」，进入「隐私与安全性 → 定位服务」。',
      '先开启顶部的「定位服务」总开关，再在应用列表中勾选 EchoMusic。',
      '完成后返回此处点击「我已开启，重新检查」。',
    ];
  }
  if (status.value === 'not-determined' && !requestedOnce.value) {
    return [
      '点击「请求定位权限」，在系统弹窗中选择「允许」。',
      '如果系统未弹出授权框，可点击「打开系统设置」，在「定位服务」中手动勾选 EchoMusic。',
      '授权完成后点击「我已开启，重新检查」，开关将自动打开。',
    ];
  }
  return [
    '点击下方「打开系统设置」，进入「隐私与安全性 → 定位服务」。',
    '在列表中找到并开启 EchoMusic 的定位权限开关。',
    '完成后返回此处点击「我已开启，重新检查」，开关将自动打开。',
  ];
});

const applyPermissionResult = (next: NetworkIdentityPermissionState) => {
  currentState.value = next;
  emit('update:permissionState', next);
  if (!next.requiresPermission) {
    open.value = false;
    emit('granted', next);
    return true;
  }
  return false;
};

const handleRequestPermission = async () => {
  if (busy.value) return;
  const request = window.electron?.network?.requestIdentityPermission;
  if (!request) return;
  busy.value = true;
  feedbackMessage.value = '';
  try {
    requestedOnce.value = true;
    const next = await request();
    if (!applyPermissionResult(next)) {
      feedbackMessage.value =
        '已发起系统权限请求。若弹窗未显示或已关闭，请前往「系统设置 → 定位服务」开启后点击重新检查。';
    }
  } catch {
    feedbackMessage.value = '发起权限请求失败，请手动打开系统设置进行授权。';
  } finally {
    busy.value = false;
  }
};

const handleOpenSystemSettings = async () => {
  if (busy.value) return;
  const openSettings = window.electron?.network?.openIdentityPermissionSettings;
  if (!openSettings) return;
  busy.value = true;
  feedbackMessage.value = '';
  try {
    const opened = await openSettings();
    if (!opened) {
      feedbackMessage.value = '未能自动打开系统设置，请手动进入「隐私与安全性 → 定位服务」。';
    }
  } catch {
    feedbackMessage.value = '未能自动打开系统设置，请手动进入「隐私与安全性 → 定位服务」。';
  } finally {
    busy.value = false;
  }
};

const handleRecheckPermission = async () => {
  if (busy.value) return;
  const check = window.electron?.network?.getIdentityPermission;
  if (!check) return;
  busy.value = true;
  feedbackMessage.value = '';
  try {
    const next = await check();
    if (!applyPermissionResult(next)) {
      feedbackMessage.value =
        next.status === 'disabled'
          ? '系统「定位服务」总开关仍处于关闭状态，请先开启后再试。'
          : '暂未检测到 EchoMusic 的定位权限，请在系统设置中勾选后重试。';
    }
  } catch {
    feedbackMessage.value = '权限检查失败，请稍后重试。';
  } finally {
    busy.value = false;
  }
};
</script>

<template>
  <Dialog
    v-model:open="open"
    title="开启域名亲和性需要定位权限"
    description="macOS 将当前连接的 Wi-Fi 名称归类为位置隐私信息。EchoMusic 仅用于按不同 Wi-Fi 独立统计 CDN 域名分数，不会收集或上传您的地理位置。"
    showClose
    contentClass="domain-affinity-permission-dialog"
    :contentStyle="{ width: 'min(520px, 92vw)', maxWidth: '92vw' }"
  >
    <div class="affinity-permission-body">
      <p class="affinity-permission-summary">{{ statusSummary }}</p>
      <ol v-if="guideSteps.length > 0" class="affinity-permission-steps">
        <li v-for="(step, index) in guideSteps" :key="index">{{ step }}</li>
      </ol>
      <p v-if="feedbackMessage" class="affinity-permission-feedback" role="status">
        {{ feedbackMessage }}
      </p>
    </div>
    <template #footer>
      <Button variant="ghost" size="default" :disabled="busy" @click="open = false">取消</Button>
      <Button
        v-if="currentState?.canOpenSettings"
        variant="outline"
        size="default"
        :disabled="busy"
        @click="handleRecheckPermission"
      >
        我已开启，重新检查
      </Button>
      <Button
        v-if="currentState?.canRequest && !requestedOnce"
        variant="primary"
        size="default"
        :disabled="busy"
        @click="handleRequestPermission"
      >
        请求定位权限
      </Button>
      <Button
        v-else-if="currentState?.canOpenSettings"
        variant="primary"
        size="default"
        :disabled="busy"
        @click="handleOpenSystemSettings"
      >
        打开系统设置
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
.affinity-permission-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--color-text-main);
}

.affinity-permission-summary {
  margin: 0;
  color: var(--color-text-secondary);
}

.affinity-permission-steps {
  margin: 0;
  padding-left: 20px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.affinity-permission-feedback {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--radius-item);
  background: var(--control-muted-bg);
  color: var(--color-primary-text);
  font-size: 12px;
}
</style>
