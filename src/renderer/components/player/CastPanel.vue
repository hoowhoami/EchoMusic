<script setup lang="ts">
import { vTooltip } from '@/components/ui/tooltip';
import CastDeviceInfo from './CastDeviceInfo.vue';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { Icon } from '@iconify/vue';
import Button from '@/components/ui/Button.vue';
import Input from '@/components/ui/Input.vue';
import Scrollbar from '@/components/ui/Scrollbar.vue';
import Switch from '@/components/ui/Switch.vue';
import { openSettingsDialog } from '@/composables/useSettingsDialog';
import { iconCast, iconLoader2, iconRefreshCw, iconSettings, iconX } from '@/icons';
import { useOutputStore, type OutputTargetView } from '@/stores/output';
import { useSettingStore } from '@/stores/setting';

const output = useOutputStore();
const settingStore = useSettingStore();
const pin = ref('');
const pinTarget = ref('');
const XIAOMI_LOGIN_TIP_DISMISSED_KEY = 'echo-music:xiaomi-cast-login-hint-dismissed';
const readXiaomiLoginTipDismissed = (): boolean => {
  try {
    return (
      typeof localStorage !== 'undefined' &&
      localStorage.getItem(XIAOMI_LOGIN_TIP_DISMISSED_KEY) === '1'
    );
  } catch {
    return false;
  }
};
const xiaomiLoginTipDismissed = ref(readXiaomiLoginTipDismissed());
// 登录失效属于新的异常会话：即使曾经手动关闭过未登录提示也要重新提醒。
// 这里记录本次内存内已关闭的失效文案，保证失效态下关闭按钮有效且不污染持久化关闭逻辑。
const dismissedXiaomiAuthError = ref<string | null>(null);
const XIAOMI_AUTH_EXPIRED_PATTERN = /登录态已失效|登录已失效|AUTH_EXPIRED/;
const xiaomiAuthExpiredError = computed<string | null>(() => {
  const auth = output.xiaomiAuth;
  if (!auth || auth.loggedIn) return null;
  const lastError = typeof auth.lastError === 'string' ? auth.lastError.trim() : '';
  // 仅匹配明确的登录失效文案，二维码网络失败 / passToken 输错等错误不触发重新提示。
  return lastError && XIAOMI_AUTH_EXPIRED_PATTERN.test(lastError) ? lastError : null;
});
const isXiaomiAuthExpired = computed(() => xiaomiAuthExpiredError.value !== null);
const dismissXiaomiLoginTip = (): void => {
  if (isXiaomiAuthExpired.value) {
    dismissedXiaomiAuthError.value = xiaomiAuthExpiredError.value;
    return;
  }
  xiaomiLoginTipDismissed.value = true;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(XIAOMI_LOGIN_TIP_DISMISSED_KEY, '1');
    }
  } catch {
    // 隐私模式或禁用存储时仅在本次会话内隐藏。
  }
};
// 重新登录成功后复位失效提示的关闭记忆，下次登录失效时仍会重新提醒。
watch(
  () => Boolean(output.xiaomiAuth?.loggedIn),
  (loggedIn) => {
    if (loggedIn) dismissedXiaomiAuthError.value = null;
  },
);
const emit = defineEmits<{ close: [] }>();

// 合并全部远端投放设备（DLNA / AirPlay / 小米音箱）到同一列表，由设备行内的来源 tag 区分。
const remoteTargets = computed(() =>
  output.visibleTargets.filter((target) => target.protocol !== 'local'),
);
const airplayTargets = computed(() =>
  output.visibleTargets.filter((target) => target.protocol === 'airplay'),
);
const remoteActive = computed(() => output.snapshot && output.snapshot.protocol !== 'local');
// 未登录小米提示：用户关闭后持久化记住，不再重复打扰纯 DLNA / AirPlay 用户；
// 登录失效导致的未登录忽略持久化关闭标记，重新提示直到用户关闭本次提示或重新登录。
const showXiaomiLoginTip = computed(() => {
  const auth = output.xiaomiAuth;
  if (!auth || auth.loggedIn) return false;
  if (isXiaomiAuthExpired.value) {
    return dismissedXiaomiAuthError.value !== xiaomiAuthExpiredError.value;
  }
  return !xiaomiLoginTipDismissed.value;
});
const xiaomiLoginTipTitle = computed(() =>
  isXiaomiAuthExpired.value ? '小米登录已失效' : '小米音箱未登录',
);
const xiaomiLoginTipDetail = computed(() => {
  if (!isXiaomiAuthExpired.value) return '登录后可投放至小米 / 小爱音箱';
  return xiaomiAuthExpiredError.value || '小米登录已失效，请重新登录';
});
const remoteDeviceCount = computed(() => remoteTargets.value.length);
const activeProtocolLabel = computed(() => {
  if (output.snapshot?.protocol === 'dlna') return 'DLNA 投放';
  if (output.snapshot?.protocol === 'xiaomi') return '小米音箱投放';
  return 'AirPlay 投放';
});
const activeTitle = computed(() =>
  remoteActive.value ? output.snapshot?.displayName : '本机播放',
);
const statusText = computed(() => {
  if (output.error) return output.error;
  if (output.searching && remoteDeviceCount.value === 0) return '正在搜索投放设备...';
  if (
    settingStore.networkPlaybackEnabled &&
    output.browsing &&
    remoteDeviceCount.value === 0 &&
    output.diagnostics &&
    output.diagnostics !== '本机播放'
  ) {
    return output.diagnostics;
  }
  return '';
});

const isConnectingTarget = (target: OutputTargetView) =>
  output.connectingTargetId === target.targetId;
const isTargetAvailable = (target: OutputTargetView) => target.connection?.available !== false;

const isActiveTarget = (target: OutputTargetView) =>
  output.snapshot?.protocol === target.protocol &&
  (output.snapshot.targetId
    ? output.snapshot.targetId === target.targetId
    : output.snapshot.displayName === target.displayName);

async function choose(target: OutputTargetView): Promise<void> {
  if (!isTargetAvailable(target)) return;
  const currentPinTarget = pinTarget.value === target.targetId;
  if (!currentPinTarget) {
    pinTarget.value = '';
    pin.value = '';
  }
  if (target.protocol === 'airplay' && target.paired === false && !currentPinTarget) {
    pinTarget.value = target.targetId;
    return;
  }

  const result = await output.connect(target.targetId, currentPinTarget ? pin.value : undefined);
  if (result.ok) {
    pinTarget.value = '';
    pin.value = '';
    emit('close');
  } else if (result.error === 'pin-required') {
    pinTarget.value = target.targetId;
  }
}

function submitPin(): void {
  const target = airplayTargets.value.find((item) => item.targetId === pinTarget.value);
  if (target) void choose(target);
}

function openCastSettings(): void {
  openSettingsDialog('cast');
}

function goToXiaomiLogin(): void {
  openCastSettings();
  emit('close');
}

onMounted(() => {
  void output.bind();
  void output.setBrowsing(true);
});

onUnmounted(() => {
  void output.setBrowsing(false);
});
</script>

<template>
  <div class="cast-panel" aria-label="投放">
    <div class="cast-panel-header">
      <div class="cast-panel-title">
        <span class="cast-panel-icon">
          <Icon :icon="iconCast" width="17" height="17" />
        </span>
        <div>
          <strong>投放</strong>
          <span>{{ activeTitle }}</span>
        </div>
      </div>
      <div class="cast-panel-actions">
        <button
          v-tooltip="'刷新设备'"
          type="button"
          class="action-icon cast-panel-icon-button app-focus-ring-soft echo-button-sized echo-button-icon"
          :disabled="output.busy || output.searching || !settingStore.networkPlaybackEnabled"
          aria-label="刷新设备"
          @click="output.refresh()"
        >
          <Icon
            :icon="iconRefreshCw"
            width="15"
            height="15"
            :class="{ 'animate-spin': output.searching }"
          />
        </button>
        <button
          v-tooltip="'投放设置'"
          type="button"
          class="action-icon cast-panel-icon-button app-focus-ring-soft echo-button-sized echo-button-icon"
          aria-label="投放设置"
          @click="openCastSettings"
        >
          <Icon :icon="iconSettings" width="15" height="15" />
        </button>
        <Switch v-model="settingStore.networkPlaybackEnabled" />
      </div>
    </div>

    <div v-if="statusText" class="cast-panel-status" :class="{ warning: output.error }">
      <span>{{ statusText }}</span>
    </div>

    <div v-if="remoteActive" class="cast-current">
      <span>{{ activeProtocolLabel }}</span>
      <button
        type="button"
        class="cast-stop-button soft-neutral-action app-focus-ring-soft echo-button-sized echo-button-standard"
        :disabled="output.busy"
        @click="output.useLocal()"
      >
        <Icon
          v-if="output.switchingLocal"
          :icon="iconLoader2"
          width="14"
          height="14"
          class="animate-spin"
        />
        <span>{{ output.switchingLocal ? '停止中' : '停止投放' }}</span>
      </button>
    </div>

    <div class="cast-device-list" :class="{ disabled: !settingStore.networkPlaybackEnabled }">
      <div class="cast-section-title">
        <span>可用设备</span>
        <small>{{ remoteTargets.length }} 台</small>
      </div>
      <Scrollbar class="cast-device-scroll" :scrollbar-inset="3" :scrollbar-right-bleed="9">
        <template v-for="target in remoteTargets" :key="target.targetId">
          <div
            v-if="pinTarget === target.targetId"
            class="cast-device-row cast-device-row-expanded"
            :class="{ active: isActiveTarget(target), connecting: isConnectingTarget(target) }"
          >
            <CastDeviceInfo
              :target="target"
              :connecting="isConnectingTarget(target)"
              show-source-tag
            />
            <div class="cast-pin-form">
              <Input
                size="small"
                v-model="pin"
                class="cast-pin-input"
                input-class="cast-pin-input-control"
                placeholder="输入密码/验证码"
                maxlength="32"
                @keydown.enter.prevent="submitPin"
              />
              <Button
                class="cast-pin-submit"
                variant="secondary"
                size="default"
                :disabled="output.busy"
                @click="submitPin"
              >
                连接
              </Button>
            </div>
          </div>
          <button
            v-else
            type="button"
            class="cast-device-row app-focus-ring-soft"
            :class="{ active: isActiveTarget(target), connecting: isConnectingTarget(target) }"
            :disabled="
              output.busy || !settingStore.networkPlaybackEnabled || !isTargetAvailable(target)
            "
            @click="choose(target)"
          >
            <CastDeviceInfo
              :target="target"
              :connecting="isConnectingTarget(target)"
              show-source-tag
            />
          </button>
        </template>
        <p v-if="remoteTargets.length === 0" class="cast-empty">
          {{ output.searching ? '正在搜索设备' : '没有找到设备' }}
        </p>
      </Scrollbar>
    </div>

    <div v-if="showXiaomiLoginTip" class="cast-xiaomi-tip" role="status">
      <span class="cast-xiaomi-tip-text">
        <strong>{{ xiaomiLoginTipTitle }}</strong>
        <small>{{ xiaomiLoginTipDetail }}</small>
      </span>
      <div class="cast-xiaomi-tip-actions">
        <Button variant="secondary" size="xs" @click="goToXiaomiLogin">去登录</Button>
        <button
          v-tooltip="'关闭提示'"
          type="button"
          class="cast-xiaomi-tip-close"
          aria-label="关闭小米登录提示"
          @click="dismissXiaomiLoginTip"
        >
          <Icon :icon="iconX" width="13" height="13" />
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cast-panel {
  width: 286px;
  max-width: min(100%, calc(100vw - 32px));
  display: flex;
  flex-direction: column;
  gap: 7px;
  color: var(--color-text-main);
}

.cast-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 2px 2px 4px;
}

.cast-panel-title {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 9px;
}

.cast-panel-actions {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 5px;
}

.cast-panel-title strong,
.cast-section-title span {
  display: block;
  font-size: 13px;
  font-weight: 800;
}

.cast-panel-title span,
.cast-section-title small,
.cast-empty,
.cast-panel-status {
  color: var(--color-text-secondary);
  font-size: 11px;
  font-weight: 600;
}

.cast-panel-title > div {
  min-width: 0;
}

.cast-panel-title > div > span {
  display: block;
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cast-panel-icon,
.cast-panel-icon-button {
  --button-height: 24px;
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
}

.cast-panel-icon {
  width: 28px;
  height: 28px;
  border-radius: var(--radius-popover);
  background: color-mix(in srgb, var(--color-primary) 10%, transparent);
  color: var(--color-primary-text);
}

.cast-panel-status {
  display: flex;
  min-height: 30px;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 2px 0 8px;
  border-radius: var(--radius-popover);
  background: var(--control-muted-bg);
}

.cast-panel-status.warning {
  color: #ef4444;
  background: color-mix(in srgb, #ef4444 10%, transparent);
}

.cast-panel-status span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cast-panel-icon-button {
  border-radius: var(--radius-control);
  color: var(--icon-main);
}

.cast-panel-icon-button:hover:not(:disabled) {
  color: var(--color-primary-text);
  background: var(--control-hover-bg);
}

.cast-current {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 7px 6px 8px;
  border: 1px solid color-mix(in srgb, var(--color-primary) 24%, transparent);
  border-radius: var(--radius-control);
  background: color-mix(in srgb, var(--color-primary) 8%, transparent);
  font-size: 12px;
  font-weight: 700;
}

.cast-stop-button {
  --button-height: var(--control-height-compact);
  flex: 0 0 86px;
  width: 86px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  border: 0;
  border-radius: var(--radius-control);
  font-size: 12px;
  font-weight: 800;
  white-space: nowrap;
  transition:
    background 0.16s ease,
    color 0.16s ease,
    transform 0.16s ease,
    opacity 0.16s ease;
}

.cast-stop-button:active:not(:disabled) {
  transform: scale(0.98);
}

.cast-stop-button:disabled {
  cursor: not-allowed;
  opacity: 0.62;
}

.cast-device-list {
  display: grid;
  gap: 7px;
}

.cast-device-list.disabled {
  opacity: 0.58;
}

.cast-device-scroll {
  max-height: min(172px, calc(100vh - 260px));
  min-height: 0;
}

.cast-device-scroll :deep(.scrollbar-view) {
  display: grid;
  gap: 5px;
  padding-right: 4px;
}

.cast-section-title {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding: 1px 2px 0;
}

.cast-device-row {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  width: 100%;
  min-height: 50px;
  align-items: center;
  gap: 8px;
  padding: 7px 9px;
  border: 1px solid transparent;
  border-radius: var(--radius-item);
  color: var(--color-text-main);
  background: transparent;
  text-align: left;
}

.cast-device-row:hover:not(:disabled),
.cast-device-row.active,
.cast-device-row.connecting {
  border-color: color-mix(in srgb, var(--color-primary) 20%, transparent);
  background: var(--control-hover-bg);
}

.cast-device-row.active {
  border-color: color-mix(in srgb, var(--color-primary) 18%, transparent);
  background: color-mix(in srgb, var(--color-primary) 6%, transparent);
}

.cast-device-row.active::before {
  content: '';
  position: absolute;
  left: 4px;
  top: 8px;
  bottom: 8px;
  width: 3px;
  border-radius: 999px;
  background: var(--color-primary);
}

.cast-device-row.active .cast-device-info {
  padding-left: 5px;
}

.cast-device-row.connecting {
  opacity: 1;
}

.cast-device-row-expanded {
  grid-template-columns: 1fr;
  align-items: stretch;
  gap: 7px;
  padding: 7px;
  border-color: color-mix(in srgb, var(--color-primary) 22%, transparent);
  background: color-mix(in srgb, var(--color-primary) 6%, var(--control-hover-bg));
}

.cast-empty {
  padding: 5px 8px;
}

.cast-pin-form {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 6px;
  align-items: center;
}

.cast-pin-input {
  min-width: 0;
}

.cast-pin-input :deep(.cast-pin-input-control) {
  border-color: var(--control-border);
  border-radius: var(--radius-control);
  background: color-mix(in srgb, var(--floating-surface-bg) 84%, transparent);
  color: var(--color-text-main);
  font-size: 12px;
  font-weight: 650;
}

.cast-pin-input :deep(.cast-pin-input-control::placeholder) {
  color: var(--color-text-muted);
}

.cast-pin-input :deep(button[type='button']) {
  right: 5px;
  width: 20px;
  height: 20px;
  color: var(--icon-main);
}

.cast-pin-input :deep(button[type='button']:hover) {
  color: var(--color-text-main);
  background: var(--control-hover-bg);
}

.cast-pin-submit {
  --button-height: var(--control-height-small);
  border-radius: var(--radius-control);
  font-size: 12px;
  font-weight: 800;
  white-space: nowrap;
}

.cast-xiaomi-tip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 8px;
  border: 1px solid color-mix(in srgb, var(--color-primary) 24%, var(--control-border));
  border-radius: var(--radius-control);
  background: color-mix(in srgb, var(--color-primary) 7%, var(--control-muted-bg));
}

.cast-xiaomi-tip-text {
  display: grid;
  min-width: 0;
  gap: 2px;
  line-height: 1.35;
}

.cast-xiaomi-tip-text strong {
  font-size: 11px;
  font-weight: 700;
  color: var(--color-text-main);
}

.cast-xiaomi-tip-text small {
  font-size: 10px;
  color: var(--color-text-secondary);
}

.cast-xiaomi-tip-actions {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 4px;
}

.cast-xiaomi-tip-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--color-text-secondary);
  cursor: pointer;
}

.cast-xiaomi-tip-close:hover {
  background: var(--control-hover-bg);
  color: var(--color-text-main);
}
</style>
