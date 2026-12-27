<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { Icon } from '@iconify/vue';
import Button from '@/components/ui/Button.vue';
import Input from '@/components/ui/Input.vue';
import XiaomiCastDevPrefs from './XiaomiCastDevPrefs.vue';
import { iconChevronDown, iconChevronUp, iconLoader2, iconRefreshCw, iconQrCode } from '@/icons';
import { useOutputStore } from '@/stores/output';
import type { XiaomiAuthStatus } from '../../../shared/xiaomiCast';

const props = withDefaults(
  defineProps<{
    variant?: 'popover' | 'settings';
  }>(),
  {
    variant: 'popover',
  },
);

const output = useOutputStore();
const auth = ref<XiaomiAuthStatus | null>(output.xiaomiAuth);
const showMore = ref(false);
const qrSessionId = ref('');
const qrImage = ref('');
const qrState = ref<'idle' | 'waiting' | 'expired' | 'failed'>('idle');
const qrMessage = ref('正在获取二维码...');
const authBusy = ref(false);
const passUserId = ref('');
const passToken = ref('');
const formError = ref('');

let qrEpoch = 0;
let disposed = false;

const api = () => window.electron?.output;
const isSettings = computed(() => props.variant === 'settings');

const scanHint = '可使用米家 App 扫码，或小米手机进入「设置 › 小米账号」扫码';

const statusLine = computed(() => {
  if (formError.value) return formError.value;
  if (!auth.value?.available) return '小米音箱模块未构建（echo-xiaomi-cast）';
  if (qrState.value === 'expired') return qrMessage.value || '二维码已过期，点击二维码刷新';
  if (qrState.value === 'failed' && qrMessage.value) return qrMessage.value;
  if (qrMessage.value && qrMessage.value !== '等待扫码') return qrMessage.value;
  return scanHint;
});

const isQrError = computed(
  () => Boolean(formError.value) || qrState.value === 'expired' || qrState.value === 'failed',
);

watch(
  () => output.xiaomiAuth,
  (value) => {
    if (!value) return;
    auth.value = value;
    const shouldStopQr = !value.available || value.loggedIn;
    if (shouldStopQr && (qrState.value !== 'idle' || qrSessionId.value)) {
      stopQrLoop();
      qrImage.value = '';
      qrState.value = 'idle';
      formError.value = '';
    }
  },
  { deep: true },
);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stopQrLoop(): void {
  qrEpoch += 1;
  const sid = qrSessionId.value;
  qrSessionId.value = '';
  if (sid) void api()?.xiaomiQrCancel(sid);
}

async function startQr(): Promise<void> {
  const bridge = api();
  if (!bridge || disposed || !auth.value?.available || auth.value?.loggedIn) return;
  stopQrLoop();
  const epoch = ++qrEpoch;
  qrState.value = 'waiting';
  qrMessage.value = '正在获取二维码...';
  qrImage.value = '';
  const started = await bridge.xiaomiQrStart();
  if (disposed || epoch !== qrEpoch || auth.value?.loggedIn) return;
  if (!started.ok || !started.sessionId) {
    qrState.value = 'failed';
    qrMessage.value = started.error || '获取二维码失败，点击重试';
    return;
  }
  qrSessionId.value = started.sessionId;
  qrImage.value = started.qrDataUrl || started.qrImageUrl || '';
  qrMessage.value = '等待扫码';
  void runQrLoop(epoch, started.sessionId);
}

async function runQrLoop(epoch: number, sessionId: string): Promise<void> {
  const bridge = api();
  if (!bridge) return;
  while (
    !disposed &&
    epoch === qrEpoch &&
    qrSessionId.value === sessionId &&
    !auth.value?.loggedIn
  ) {
    const tickStart = Date.now();
    const result = await bridge.xiaomiQrPoll(sessionId);
    if (disposed || epoch !== qrEpoch || qrSessionId.value !== sessionId) return;
    if (result.authStatus) auth.value = result.authStatus;
    qrMessage.value = result.message || '等待扫码';
    if (result.state === 'confirmed') {
      qrState.value = 'idle';
      qrImage.value = '';
      stopQrLoop();
      return;
    }
    if (result.state === 'expired') {
      qrState.value = 'expired';
      return;
    }
    if (result.state === 'failed') {
      qrState.value = 'failed';
      return;
    }
    // 长轮询正常会阻塞到状态变化；若异常秒回则补一点间隔，避免刷接口。
    const elapsed = Date.now() - tickStart;
    if (elapsed < 600) await sleep(600 - elapsed);
  }
}

async function submitPassToken(): Promise<void> {
  const bridge = api();
  if (!bridge || authBusy.value) return;
  formError.value = '';
  authBusy.value = true;
  try {
    const result = await bridge.xiaomiLoginPassToken({
      userId: passUserId.value.trim() || undefined,
      passToken: passToken.value,
    });
    if (result.authStatus) auth.value = result.authStatus;
    if (result.ok) {
      passToken.value = '';
      passUserId.value = '';
      stopQrLoop();
      qrImage.value = '';
      qrState.value = 'idle';
      formError.value = '';
      return;
    }
    formError.value = result.error || '登录失败';
  } catch (error) {
    formError.value = error instanceof Error ? error.message : String(error);
  } finally {
    authBusy.value = false;
  }
}

async function logout(): Promise<void> {
  const bridge = api();
  if (!bridge || authBusy.value) return;
  authBusy.value = true;
  try {
    const view = await bridge.xiaomiLogout();
    if (view?.xiaomiAuth) auth.value = view.xiaomiAuth;
    formError.value = '';
    await startQr();
  } catch (error) {
    formError.value = error instanceof Error ? error.message : String(error);
  } finally {
    authBusy.value = false;
  }
}

onMounted(() => {
  void (async () => {
    const bridge = api();
    if (!bridge) return;
    const initial = await bridge.xiaomiAuthStatus().catch(() => null);
    if (!disposed && initial && !output.xiaomiAuth) auth.value = initial;
    if (!disposed && auth.value?.available && !auth.value?.loggedIn) await startQr();
  })();
});

onUnmounted(() => {
  disposed = true;
  stopQrLoop();
});

defineExpose({ startQr, submitPassToken });
</script>

<template>
  <div class="xiaomi-account" :class="{ 'is-settings': isSettings }">
    <template v-if="!auth?.available">
      <p class="xiaomi-tip">{{ statusLine }}</p>
    </template>

    <template v-else-if="auth.loggedIn">
      <div class="xiaomi-signed-row">
        <div class="xiaomi-signed-info">
          <strong>已登录小米账号</strong>
          <span>ID：{{ auth.userId || '-' }}</span>
        </div>
        <Button variant="secondary" size="xs" :disabled="authBusy" @click="logout">
          {{ authBusy ? '处理中' : '退出登录' }}
        </Button>
      </div>

      <div v-if="isSettings" class="xiaomi-more">
        <button
          type="button"
          class="xiaomi-more-toggle"
          :aria-expanded="showMore"
          @click="showMore = !showMore"
        >
          <span>更多选项</span>
          <Icon :icon="showMore ? iconChevronUp : iconChevronDown" width="12" height="12" />
        </button>
        <div v-if="showMore" class="xiaomi-dev-panel">
          <XiaomiCastDevPrefs />
        </div>
      </div>
    </template>

    <template v-else>
      <div class="xiaomi-qr-block">
        <button
          type="button"
          class="xiaomi-qr-button app-focus-ring-soft"
          :title="qrState === 'expired' || qrState === 'failed' ? '点击刷新二维码' : '刷新二维码'"
          aria-label="刷新小米登录二维码"
          @click="startQr"
        >
          <img v-if="qrImage" :src="qrImage" alt="小米扫码登录二维码" />
          <span v-else class="xiaomi-qr-placeholder">
            <Icon :icon="iconLoader2" width="22" height="22" class="animate-spin" />
          </span>
          <span v-if="qrState === 'expired' || qrState === 'failed'" class="xiaomi-qr-mask">
            点击刷新
          </span>
        </button>
        <div class="xiaomi-qr-side">
          <div class="xiaomi-qr-title-row">
            <Icon :icon="iconQrCode" width="14" height="14" />
            <strong>扫码登录小米账号</strong>
          </div>
          <p class="xiaomi-tip" :class="{ error: isQrError }">{{ statusLine }}</p>
          <div class="xiaomi-qr-actions">
            <button
              type="button"
              class="xiaomi-link-button"
              :disabled="qrState === 'waiting' && !qrImage"
              @click="startQr"
            >
              <Icon :icon="iconRefreshCw" width="11" height="11" />
              刷新二维码
            </button>
          </div>
        </div>
      </div>

      <div v-if="isSettings" class="xiaomi-more">
        <button
          type="button"
          class="xiaomi-more-toggle"
          :aria-expanded="showMore"
          @click="showMore = !showMore"
        >
          <span>更多选项</span>
          <Icon :icon="showMore ? iconChevronUp : iconChevronDown" width="12" height="12" />
        </button>

        <div v-if="showMore" class="xiaomi-dev-panel">
          <p class="xiaomi-dev-hint">
            开发者选项：手动输入 passToken（也可直接粘贴包含 userId 的 Cookie）。
          </p>
          <Input
            v-model="passUserId"
            size="small"
            placeholder="小米 userId（粘贴 Cookie 时可留空）"
            :show-clear="false"
          />
          <Input
            v-model="passToken"
            size="small"
            type="password"
            placeholder="passToken / Cookie"
            :show-clear="false"
            @keydown.enter.prevent="submitPassToken"
          />
          <div class="xiaomi-dev-submit">
            <Button
              variant="secondary"
              size="xs"
              :disabled="authBusy || !passToken.trim()"
              @click="submitPassToken"
            >
              {{ authBusy ? '登录中...' : '使用 passToken 登录' }}
            </Button>
          </div>

          <XiaomiCastDevPrefs />
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.xiaomi-account {
  display: grid;
  gap: 6px;
  padding: 4px 2px;
  color: var(--color-text-main);
}

.xiaomi-tip {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: 11px;
  line-height: 1.45;
}

.xiaomi-tip.error {
  color: #ef4444;
}

.xiaomi-qr-block {
  display: flex;
  align-items: center;
  gap: 10px;
}

.xiaomi-qr-button {
  position: relative;
  flex: 0 0 auto;
  width: 104px;
  height: 104px;
  padding: 5px;
  overflow: hidden;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-control);
  background: #fff;
  cursor: pointer;
}

.is-settings .xiaomi-qr-button {
  width: 132px;
  height: 132px;
}

.xiaomi-qr-button img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.xiaomi-qr-placeholder {
  display: flex;
  width: 100%;
  height: 100%;
  align-items: center;
  justify-content: center;
  color: var(--color-text-secondary);
}

.xiaomi-qr-mask {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(255, 255, 255, 0.88);
  color: #1f2937;
  font-size: 12px;
  font-weight: 700;
}

.xiaomi-qr-side {
  display: grid;
  flex: 1;
  min-width: 0;
  gap: 6px;
}

.xiaomi-qr-title-row {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 700;
}

.xiaomi-qr-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.xiaomi-link-button,
.xiaomi-more-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-text-secondary);
  font-size: 11px;
  cursor: pointer;
}

.xiaomi-link-button:hover:not(:disabled),
.xiaomi-more-toggle:hover {
  color: var(--color-primary-text);
}

.xiaomi-link-button:disabled {
  opacity: 0.5;
  cursor: default;
}

.xiaomi-more {
  display: grid;
  gap: 6px;
}

.xiaomi-dev-panel {
  display: grid;
  gap: 6px;
  padding: 7px;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-control);
  background: var(--control-muted-bg);
}

.xiaomi-dev-hint {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: 10px;
  line-height: 1.4;
}

.xiaomi-dev-submit {
  display: flex;
  justify-content: flex-end;
}

.xiaomi-signed-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 7px;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-control);
  background: var(--control-muted-bg);
}

.xiaomi-signed-info {
  display: grid;
  min-width: 0;
  gap: 1px;
  font-size: 11px;
}

.xiaomi-signed-info strong {
  font-size: 11px;
}

.xiaomi-signed-info span {
  color: var(--color-text-secondary);
  font-size: 10px;
}
</style>
