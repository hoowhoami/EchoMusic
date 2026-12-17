<script setup lang="ts">
defineOptions({ name: 'home' });
import { computed, onMounted, ref } from 'vue';
import { Icon } from '@iconify/vue';
import { useUserStore } from '@/stores/user';
import { useSettingStore } from '@/stores/setting';
import { useDiscoveryCardsStore } from '@/stores/discoveryCards';
import { normalizeDiscoveryCardKeys } from '@/utils/discoveryCards';
import PageScrollContainer from '@/components/ui/PageScrollContainer.vue';
import UserAgreementDialog from '@/components/app/UserAgreementDialog.vue';
import RecommendationPanel from '@/components/discovery/RecommendationPanel.vue';
import PersonalFmRecommendation from '@/components/discovery/PersonalFmRecommendation.vue';
import RecommendationConfigDialog from '@/components/discovery/RecommendationConfigDialog.vue';
import { iconPlus } from '@/icons';

const userStore = useUserStore();
const settingStore = useSettingStore();
const cardsStore = useDiscoveryCardsStore();

const showUserAgreement = ref(false);
const showConfig = ref(false);

settingStore.resolveRecommendationCardOrder();
// 进入首页（新页面实例）时重置全部推荐卡片，同 Next setPage('home') 的清空语义
cardsStore.enterHome();

const greeting = computed(() => {
  const hour = new Date().getHours();
  const base =
    hour < 6
      ? '凌晨好'
      : hour < 9
        ? '早上好'
        : hour < 12
          ? '上午好'
          : hour < 14
            ? '中午好'
            : hour < 18
              ? '下午好'
              : '晚上好';
  const nickname = userStore.info?.nickname;
  return userStore.isLoggedIn && nickname ? `Hi, ${nickname} ${base}` : base;
});

const cardKeys = computed(() => normalizeDiscoveryCardKeys(settingStore.recommendationCardOrder));

onMounted(() => {
  showUserAgreement.value = !settingStore.userAgreementAccepted;
  if (userStore.isLoggedIn) {
    void userStore.fetchUserInfoOnce();
  }
});

const handleAcceptAgreement = () => {
  settingStore.acceptUserAgreement();
};

const handleRejectAgreement = () => {
  window.electron.ipcRenderer.send('quit-app', null);
};
</script>

<template>
  <PageScrollContainer class="home-view-container">
    <div class="home-view pb-10">
      <header class="home-recommend-header">
        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <h1 class="home-title">歌曲推荐</h1>
          <p class="home-subtitle">{{ greeting }}，发现下一首心动好歌</p>
        </div>
        <button
          type="button"
          class="home-add-card flex h-9 w-9 flex-none items-center justify-center rounded-[var(--radius-card)] text-[var(--color-text-secondary)] transition-colors"
          aria-label="管理推荐"
          title="管理推荐"
          @click="showConfig = true"
        >
          <Icon :icon="iconPlus" width="22" height="22" />
        </button>
      </header>

      <div class="home-cards">
        <template v-for="key in cardKeys" :key="key">
          <PersonalFmRecommendation v-if="key === 'fm'" />
          <RecommendationPanel v-else :card-key="key" />
        </template>
      </div>
    </div>

    <RecommendationConfigDialog v-model:open="showConfig" />

    <UserAgreementDialog
      v-model:open="showUserAgreement"
      @accept="handleAcceptAgreement"
      @reject="handleRejectAgreement"
    />
  </PageScrollContainer>
</template>

<style scoped>
.home-view {
  padding: 24px 24px 0;
}

.home-recommend-header {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 32px;
}

.home-title {
  font-size: 24px;
  line-height: 1.5;
  font-weight: 600;
  letter-spacing: -0.025em;
  color: var(--color-text-main);
  overflow-wrap: anywhere;
}

.home-subtitle {
  font-size: 12px;
  color: var(--color-text-secondary);
  overflow-wrap: anywhere;
}

.home-add-card {
  border: 1px dashed var(--content-panel-border);
  background: transparent;
}

.home-add-card:hover {
  background: var(--control-hover-bg);
}

.home-cards {
  display: flex;
  flex-direction: column;
  gap: 32px;
}

@media (max-width: 720px) {
  .home-view {
    padding: 16px 16px 0;
  }

  .home-title {
    font-size: 20px;
  }

  .home-recommend-header {
    margin-bottom: 24px;
  }
}
</style>
