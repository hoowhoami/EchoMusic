<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import Dialog from '@/components/ui/Dialog.vue';
import Button from '@/components/ui/Button.vue';
import { useDomainAffinityStore } from '@/stores/domainAffinity';
import { waitForSqlitePersistHydration } from '@/stores/sqlitePersist';
import type { DomainAffinityScoreEntry } from '../../../../shared/domainAffinity';

const open = defineModel<boolean>('open', { default: false });
const store = useDomainAffinityStore();
// 直接读取 store 中的实时条目，弹窗打开期间分数变化也会同步刷新
const scoreEntries = computed<DomainAffinityScoreEntry[]>(() =>
  Array.isArray(store.scoreEntries) ? (store.scoreEntries as DomainAffinityScoreEntry[]) : [],
);
const selectedNetworkKey = ref('');
const networkEntries = computed(() => {
  const networks = new Map<
    string,
    { networkKey: string; domainCount: number; totalScore: number }
  >();
  for (const entry of scoreEntries.value) {
    const network = networks.get(entry.networkKey) ?? {
      networkKey: entry.networkKey,
      domainCount: 0,
      totalScore: 0,
    };
    network.domainCount += 1;
    network.totalScore += entry.score;
    networks.set(entry.networkKey, network);
  }
  // 网络列表保持稳定顺序，分数变化不会让当前选择跳到别的网络。
  return [...networks.values()].sort((left, right) =>
    left.networkKey.localeCompare(right.networkKey),
  );
});
watch(
  () => networkEntries.value.map((network) => network.networkKey),
  (keys) => {
    if (!keys.includes(selectedNetworkKey.value)) selectedNetworkKey.value = keys[0] ?? '';
  },
  { immediate: true },
);
const visibleScoreEntries = computed(() =>
  scoreEntries.value
    .filter((entry) => entry.networkKey === selectedNetworkKey.value)
    .sort((left, right) => right.score - left.score || left.domain.localeCompare(right.domain)),
);
const selectNetwork = (networkKey: string) => {
  if (networkEntries.value.some((network) => network.networkKey === networkKey))
    selectedNetworkKey.value = networkKey;
};

const loading = ref(true);
const loadError = ref('');
const showResetConfirm = ref(false);
const resetting = ref(false);
const resetError = ref('');
let loadSequence = 0;

const formatError = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

const loadScores = async () => {
  const sequence = ++loadSequence;
  loading.value = true;
  loadError.value = '';
  try {
    // 等待 SQLite 状态恢复完成，避免短暂显示未恢复的空分数
    await waitForSqlitePersistHydration();
  } catch (error) {
    if (sequence === loadSequence) {
      loadError.value = formatError(error, '加载分数失败，请稍后重试');
    }
  } finally {
    if (sequence === loadSequence) loading.value = false;
  }
};

void loadScores();

// 弹窗从关闭变为打开时重新等待持久化恢复
watch(open, (value) => {
  if (!value) return;
  resetError.value = '';
  void loadScores();
});

// 重置确认弹窗：忙碌期间忽略关闭请求
const resetConfirmOpen = computed({
  get: () => showResetConfirm.value,
  set: (value: boolean) => {
    if (resetting.value && !value) return;
    showResetConfirm.value = value;
  },
});

const entryKey = (entry: DomainAffinityScoreEntry) => `${entry.networkKey}::${entry.domain}`;
const networkLabel = (entry: { networkKey: string }) => `网络 · ${entry.networkKey.slice(0, 8)}`;

const openResetConfirm = () => {
  if (resetting.value) return;
  resetError.value = '';
  showResetConfirm.value = true;
};

const cancelReset = () => {
  if (resetting.value) return;
  showResetConfirm.value = false;
};

const confirmReset = async () => {
  // 必须由二次确认弹窗触发，且同一时刻只允许一次重置请求
  if (!showResetConfirm.value || resetting.value) return;
  resetting.value = true;
  resetError.value = '';
  try {
    await store.resetScores();
    // 成功后只关闭确认弹窗，保留分数列表弹窗以展示空状态
    showResetConfirm.value = false;
  } catch (error) {
    resetError.value = formatError(error, '重置失败，请稍后重试');
  } finally {
    resetting.value = false;
  }
};
</script>

<template>
  <Dialog
    v-model:open="open"
    title="域名亲和性分数"
    description="左侧选择网络，右侧仅显示该网络的 CDN 域名分数，高分优先显示。分数最低为 0 分，不会变成负数。"
    showClose
    contentClass="domain-affinity-dialog"
    :contentStyle="{ width: 'min(760px, 92vw)', maxWidth: '92vw' }"
  >
    <div class="affinity-scores">
      <p v-if="loading" class="affinity-scores-state">正在加载分数…</p>
      <p v-else-if="loadError" class="affinity-scores-state affinity-scores-error" role="alert">
        {{ loadError }}
      </p>
      <p v-else-if="scoreEntries.length === 0" class="affinity-scores-state">
        暂无域名分数记录，成功播放音乐后会自动计分
      </p>
      <div v-else class="affinity-scores-columns">
        <nav class="affinity-networks" aria-label="域名积分网络列表">
          <h4 class="affinity-column-heading">网络</h4>
          <button
            v-for="network in networkEntries"
            :key="network.networkKey"
            type="button"
            class="affinity-network-option app-focus-ring-soft"
            :class="{ 'is-selected': network.networkKey === selectedNetworkKey }"
            :aria-pressed="network.networkKey === selectedNetworkKey"
            :data-network-key="network.networkKey"
            :title="network.networkKey"
            @click="selectNetwork(network.networkKey)"
          >
            <span class="affinity-network-label">{{ networkLabel(network) }}</span>
            <span class="affinity-network-summary"
              >{{ network.domainCount }} 个域名 · {{ network.totalScore }} 分</span
            >
          </button>
        </nav>
        <section class="affinity-domains" aria-label="所选网络域名积分">
          <h4 class="affinity-column-heading">
            域名 <span>{{ visibleScoreEntries.length }}</span>
          </h4>
          <p v-if="visibleScoreEntries.length === 0" class="affinity-scores-state">
            该网络暂无域名记录
          </p>
          <div v-else class="affinity-scores-list">
            <div
              v-for="entry in visibleScoreEntries"
              :key="entryKey(entry)"
              class="affinity-score-row"
            >
              <div class="affinity-score-main">
                <div class="affinity-score-domain" :title="entry.domain">{{ entry.domain }}</div>
                <div v-if="entry.failures > 0" class="affinity-score-meta">
                  <span class="affinity-score-failures">连续失败 {{ entry.failures }} 次</span>
                </div>
              </div>
              <div class="affinity-score-side">
                <div class="affinity-score-value">{{ entry.score }} 分</div>
                <div v-if="entry.willDeduct" class="affinity-score-status is-danger">
                  下次失败扣 1 分
                </div>
                <div v-else class="affinity-score-status">下次失败仅记录</div>
                <div v-if="entry.score <= 0" class="affinity-score-floor">
                  已是最低 0 分，不会变成负数
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
    <template #footer>
      <Button variant="danger" size="default" @click="openResetConfirm">重置全部分数</Button>
    </template>
  </Dialog>

  <Dialog
    v-model:open="resetConfirmOpen"
    title="重置全部分数"
    description="将清空所有网络的域名积分和连续失败记录，此操作不可撤销；重置后仍会继续正常计分。"
    :showClose="!resetting"
    :closeOnEscape="!resetting"
    :closeOnInteractOutside="!resetting"
  >
    <p v-if="resetError" class="affinity-reset-error" role="alert">{{ resetError }}</p>
    <template #footer>
      <Button
        variant="danger"
        size="default"
        :loading="resetting"
        :disabled="resetting"
        @click="confirmReset"
      >
        确认重置
      </Button>
      <Button variant="outline" size="default" :disabled="resetting" @click="cancelReset">
        取消
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
@reference "@/style.css";

.affinity-scores-columns {
  display: grid;
  grid-template-columns: minmax(130px, 180px) minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}

.affinity-column-heading {
  margin: 0 0 10px;
  color: var(--color-text-main);
  font-size: 13px;
  font-weight: 600;
}

.affinity-column-heading span {
  margin-left: 4px;
  color: var(--color-text-secondary);
  font-size: 11px;
  font-weight: 400;
}

.affinity-networks {
  min-width: 0;
  padding-right: 12px;
  border-right: 1px solid var(--control-border);
}

.affinity-network-option {
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: 100%;
  margin-bottom: 6px;
  padding: 9px 10px;
  border: 1px solid transparent;
  border-radius: var(--radius-item);
  background: transparent;
  color: var(--color-text-main);
  text-align: left;
  cursor: pointer;
  transition:
    background-color 150ms,
    border-color 150ms;
}

.affinity-network-option:hover {
  background: var(--control-hover-bg);
}

.affinity-network-option.is-selected {
  border-color: var(--color-primary);
  background: var(--control-muted-bg);
  color: var(--color-primary-text);
}

.affinity-network-label {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 600;
}

.affinity-network-summary {
  color: var(--color-text-secondary);
  font-size: 11px;
  line-height: 1.5;
}

.affinity-domains {
  min-width: 0;
}

.affinity-scores-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  /* 复用 Dialog 的滚动区域，避免小窗口出现内外两层滚动条。 */
}

.affinity-scores-state {
  padding: 20px 0;
  text-align: center;
  font-size: 13px;
  color: var(--color-text-secondary);
}

.affinity-scores-error,
.affinity-reset-error {
  color: var(--control-danger-text);
}

.affinity-scores-error {
  padding: 12px 0;
  text-align: left;
}

.affinity-reset-error {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
}

.affinity-score-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-item);
  background: var(--control-muted-bg);
}

.affinity-score-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1;
}

.affinity-score-domain {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text-main);
}

.affinity-score-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--color-text-secondary);
}

.affinity-score-failures {
  color: var(--color-text-secondary);
}

.affinity-score-side {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
  flex-shrink: 0;
  text-align: right;
}

.affinity-score-value {
  font-size: 14px;
  font-weight: 700;
  color: var(--color-text-main);
}

.affinity-score-status {
  font-size: 11px;
  color: var(--color-text-secondary);
}

.affinity-score-status.is-danger {
  color: var(--control-danger-text);
  font-weight: 600;
}

.affinity-score-floor {
  font-size: 11px;
  color: var(--color-text-secondary);
}

@media (max-width: 640px) {
  .affinity-scores-columns {
    grid-template-columns: minmax(104px, 130px) minmax(0, 1fr);
    gap: 10px;
  }

  .affinity-networks {
    padding-right: 8px;
  }

  .affinity-score-row {
    flex-direction: column;
    gap: 8px;
  }

  .affinity-score-main {
    width: 100%;
  }

  .affinity-score-side {
    align-items: flex-start;
    text-align: left;
  }
}
</style>
