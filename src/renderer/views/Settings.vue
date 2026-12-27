<script lang="ts">
import { vTooltip } from '@/components/ui/tooltip';
import { defineAsyncComponent, defineComponent, h } from 'vue';
import type { Component } from 'vue';

// 弹窗壳、导航和默认分类同步可用；其余分类只在选中时加载，避免首次打开等待全部依赖。
// 异步组件定义留在模块作用域，关闭再打开时复用已加载的分类。
const SettingsSectionLoading = defineComponent({
  setup: () => () =>
    h(
      'div',
      {
        class: 'flex min-h-40 items-center justify-center text-sm text-text-secondary',
        role: 'status',
      },
      '正在加载设置…',
    ),
});
const loadSection = (loader: () => Promise<{ default: Component }>) =>
  defineAsyncComponent({ loader, loadingComponent: SettingsSectionLoading, delay: 0 });
const WallpaperSettingsSection = loadSection(
  () => import('./settings/components/WallpaperSettingsSection.vue'),
);
const WindowSettingsSection = loadSection(
  () => import('./settings/components/WindowSettingsSection.vue'),
);
const FontSettingsSection = loadSection(
  () => import('./settings/components/FontSettingsSection.vue'),
);
const PlaybackSettingsSection = loadSection(
  () => import('./settings/components/PlaybackSettingsSection.vue'),
);
const SpatialAudioSettingsSection = loadSection(
  () => import('./settings/components/SpatialAudioSettingsSection.vue'),
);
const PlayerSettingsSection = loadSection(
  () => import('./settings/components/PlayerSettingsSection.vue'),
);
const NetworkSettingsSection = loadSection(
  () => import('./settings/components/NetworkSettingsSection.vue'),
);
const LyricSettingsSection = loadSection(
  () => import('./settings/components/LyricSettingsSection.vue'),
);
const ShortcutSettingsSection = loadSection(
  () => import('./settings/components/ShortcutSettingsSection.vue'),
);
const AudioDeviceSettingsSection = loadSection(
  () => import('./settings/components/AudioDeviceSettingsSection.vue'),
);
const CastSettingsSection = loadSection(
  () => import('./settings/components/CastSettingsSection.vue'),
);
const ExperimentalSettingsSection = loadSection(
  () => import('./settings/components/ExperimentalSettingsSection.vue'),
);
const PluginSettingsSection = loadSection(
  () => import('./settings/components/PluginSettingsSection.vue'),
);
const DataSettingsSection = loadSection(
  () => import('./settings/components/DataSettingsSection.vue'),
);
const AboutSettingsSection = loadSection(
  () => import('./settings/components/AboutSettingsSection.vue'),
);
</script>

<script setup lang="ts">
import { computed, ref, onMounted, onUnmounted, nextTick, watch } from 'vue';
import { useSettingStore } from '@/stores/setting';
import { useUpdateStore } from '@/stores/update';
import { useDesktopLyricStore } from '@/desktopLyric/store';
import Dialog from '@/components/ui/Dialog.vue';
import Button from '@/components/ui/Button.vue';
import Scrollbar from '@/components/ui/Scrollbar.vue';
import DisclaimerDialog from '@/components/app/DisclaimerDialog.vue';
import { iconSearch, iconX } from '@/icons';
import InterfaceSettingsSection from './settings/components/InterfaceSettingsSection.vue';
import { sectionTitles, shortcutItems } from './settings/constants';

defineOptions({ name: 'settings-page' });

const settingStore = useSettingStore();
const updateStore = useUpdateStore();
const desktopLyricStore = useDesktopLyricStore();
const showDisclaimer = ref(false);
const currentPlatform = window.electron?.platform;

const props = withDefaults(defineProps<{ embedded?: boolean; initialSection?: string }>(), {
  embedded: false,
  initialSection: 'interface',
});
const emit = defineEmits<{ (event: 'close'): void }>();
const closeSettings = () => emit('close');

const contentRef = ref<HTMLElement | null>(null);
const scrollbarRef = ref<InstanceType<typeof Scrollbar> | null>(null);
const settingsSearchKeyword = ref('');
const settingsSearchInputRef = ref<HTMLInputElement | null>(null);
const settingsSearchContainerRef = ref<HTMLElement | null>(null);
const isSettingsSearchExpanded = ref(false);
const isSettingsSearchCollapsing = ref(false);
let settingsSearchCollapseTimer: number | null = null;

const normalizeSearchText = (value: string) => value.toLocaleLowerCase().replace(/\s+/g, '');
const normalizeSettingsSectionId = (section: string) =>
  section === 'pageLyric' ||
  section === 'desktopLyric' ||
  section === 'miniLyric' ||
  section === 'taskbarLyric'
    ? 'lyric'
    : section;

// 当前激活的锚点
const activeSection = ref(normalizeSettingsSectionId(props.initialSection));
watch(
  () => props.initialSection,
  (section) => {
    activeSection.value = normalizeSettingsSectionId(section);
  },
);

// 点击锚点时：滚动到对应 section
const scrollToSection = (id: string) => {
  activeSection.value = id;
};

// 初始化
const initSettings = async () => {
  await settingStore.hydrateLogSettings();
  settingStore.syncCloseBehavior();
  settingStore.syncTheme();
  settingStore.syncLogSettings();
  void settingStore.hydrateAppInfo();
  void desktopLyricStore.hydrate();
};

onMounted(() => {
  initSettings();
  document.addEventListener('pointerdown', handleSettingsSearchPointerDown, true);
});

const showConfirmClear = ref(false);
const showChangelog = ref(false);
const changelogHtml = ref('');
const isCheckingUpdate = computed(() => updateStore.isChecking);
const handleCheckUpdates = () => {
  updateStore.check();
};

const handleShowChangelog = async () => {
  try {
    const raw = await window.electron.appInfo.getChangelog();
    if (!raw) {
      changelogHtml.value = '<p>暂无更新日志</p>';
    } else {
      const [{ marked }, { sanitizeHtml }] = await Promise.all([
        import('marked'),
        import('@/utils/sanitize'),
      ]);
      changelogHtml.value = sanitizeHtml(marked.parse(raw, { async: false }) as string);
    }
  } catch {
    changelogHtml.value = '<p>无法读取更新日志</p>';
  }
  showChangelog.value = true;
};

interface SettingsRenderSection {
  id: string;
  label: string;
  order: number;
  icon?: null;
  component: Component;
  props?: Record<string, unknown>;
  searchKeywords?: string[];
  before?: string;
  after?: string;
  visible?: boolean | (() => boolean);
}

const builtinSettingsSections = computed<SettingsRenderSection[]>(() => [
  {
    id: 'interface',
    label: sectionTitles.interface.label,
    order: 100,
    component: InterfaceSettingsSection,
    searchKeywords: [
      '深浅色模式',
      '跟随系统',
      '浅色',
      '深色',
      '界面缩放',
      '放大界面',
      '缩小界面',
      '搜索框默认推荐词',
      '专辑动态封面',
      '动态专辑封面',
      ...(currentPlatform === 'win32' || currentPlatform === 'linux' ? ['全屏按钮', '标题栏'] : []),
    ],
  },
  {
    id: 'wallpaper',
    label: sectionTitles.wallpaper.label,
    order: 150,
    component: WallpaperSettingsSection,
    searchKeywords: [
      '动态歌词壁纸',
      '动态壁纸',
      '桌面壁纸',
      '桌面背景',
      '壁纸歌词',
      'Wallpaper',
      '显示器',
      '前台最大化',
      '节流',
      'macOS',
      'Linux',
      'X11',
      'Wayland',
    ],
  },
  {
    id: 'window',
    label: sectionTitles.window.label,
    order: 175,
    component: WindowSettingsSection,
    searchKeywords: [
      '窗口行为',
      '系统集成',
      '启动行为',
      '记住窗口大小',
      '窗口位置',
      '关闭行为',
      '最小化到托盘',
      '彻底退出程序',
      '开机自启动',
      '启动时最小化到托盘',
      ...(currentPlatform === 'darwin'
        ? ['后台运行时在 Dock 栏中隐藏', '后台运行时在菜单栏中隐藏', '隐藏图标']
        : []),
      ...(currentPlatform === 'win32' ? ['任务栏封面预览'] : []),
      ...(currentPlatform === 'win32' ? ['任务栏播放进度条'] : []),
    ],
  },
  {
    id: 'font',
    label: '字体设置',
    order: 200,
    component: FontSettingsSection,
    searchKeywords: ['全局字体', '播放页歌词字体', '桌面歌词字体', '系统默认', '跟随全局'],
  },
  {
    id: 'playback',
    label: '播放体验',
    order: 300,
    component: PlaybackSettingsSection,
    searchKeywords: [
      '播放时载入队列',
      '当前歌曲所在列表',
      '仅当前歌曲',
      '双击播放',
      '启动时自动播放',
      '自动播放',
      '定位后自动续播',
      '定位上次播放',
      '自动续播',
      '续播卡',
      '续播卡总开关',
      '搜索卡',
      '详情卡',
      '提示卡',
      '提示卡停留时间',
      '续播卡叠',
      '默认音质',
      '智能兼容模式',
      '云盘文件',
      '标准品质',
      'HQ 高品质',
      'SQ 无损品质',
      'Hi-Res 品质',
      '蝰蛇母带',
      '母带音质',
      'viper_tape',
      '蝰蛇超清',
      'viper_clear',
      '蝰蛇全景声',
      'viper_atmos',
      'flac',
      '无损',
      '歌曲过渡',
      '节奏融合',
      '自然衔接',
      '智能混音',
      '无缝播放',
      '淡入淡出',
      '过渡时长',
      '淡入淡出时长',
      '音量均衡',
      '参考响度',
      'LUFS',
      '输出增益补偿',
      'dB',
      '音效管理',
      '播放音效',
      '音效文件',
      '脉冲响应',
      '导入音效文件',
      '自动跳过错误',
      '失败后切换延迟',
      '最大自动切换次数',
      '防止系统休眠',
    ],
  },
  {
    id: 'spatialAudio',
    label: '音效管理',
    order: 350,
    component: SpatialAudioSettingsSection,
    searchKeywords: [
      '音效管理',
      '播放音效',
      '空间音效',
      '音效广场',
      '音效市场',
      '歌手音效',
      '耳机专属',
      '音效引擎',
      'IRS',
      'WAV',
      'VPF',
      'Provider',
      '卷积',
      '脉冲响应',
    ],
  },
  {
    id: 'player',
    label: sectionTitles.player.label,
    order: 350,
    component: PlayerSettingsSection,
    searchKeywords: [
      '音频缓冲时长',
      '预读缓存上限',
      '回退缓存上限',
      '音频设备缓冲',
      'packet cache',
      '播放恢复超时',
      '播放卡死自动恢复',
      '播放卡死',
      '最大自动恢复次数',
      '网络波动',
      '播放稳定性',
    ],
  },
  {
    id: 'network',
    label: '网络设置',
    order: 1125,
    component: NetworkSettingsSection,
    searchKeywords: [
      '全局网络代理',
      '系统代理',
      '手动代理',
      '自动检测',
      'WPAD',
      'PAC 脚本',
      'proxyRules',
      'SOCKS',
      '代理认证',
      '不代理地址',
      'bypass',
      'User-Agent',
      'UA',
      '浏览器标识',
      '全局 UA',
      '酷狗 UA',
      '播放器 UA',
      'GitHub 加速站',
      'GitHub 加速地址',
      '在线插件源',
      '插件下载',
      '酷狗 API 超时',
      '播放器网络超时',
      '代理',
      '超时',
    ],
  },
  {
    id: 'lyric',
    label: '歌词设置',
    order: 500,
    component: LyricSettingsSection,
    searchKeywords: [
      '显示翻译',
      '显示音译',
      '音译样式',
      '独立一行',
      '注音',
      '全局歌词时间偏移',
      '歌词校准',
      '歌词提前',
      '歌词延后',
      '播放页',
      '播放页歌词',
      '字体大小',
      '字体字重',
      '歌词颜色',
      '已播字色',
      '未播字色',
      '封面模糊背景',
      '背景律动',
      '单曲微调步长',
      '微调步长',
      '歌词过滤',
      '过滤表达式',
      '正则表达式',
      '写真背景透明度',
      '写真自动轮播',
      '轮播间隔',
      '歌词自动收起',
      '收起延迟',
      '收起时隐藏底部控件',
      '桌面歌词',
      '置顶显示',
      '文字对齐',
      '左对齐',
      '居中',
      '右对齐',
      '交替',
      '歌词对齐',
      '文字阴影',
      '柔和',
      '清晰',
      '文字粗体',
      '文字颜色',
      '已播字色',
      '未播字色',
      '歌词过滤',
      '过滤表达式',
      '鼠标穿透',
      'Wayland',
      'XWayland',
      'Mini 歌词',
      'Mini歌词',
      '跟随封面',
      '封面取色',
      '歌词字号',
      '翻译与音译字号',
      '歌词行间距',
      '文字字重',
      ...(currentPlatform === 'win32'
        ? ['任务栏歌词', '歌词位置', '歌词对齐', '中间', '居中', '最大宽度', '逐字高亮']
        : []),
    ],
  },
  {
    id: 'shortcuts',
    label: '快捷键',
    order: 700,
    component: ShortcutSettingsSection,
    searchKeywords: [
      '功能说明',
      '全局快捷键',
      '启用全局快捷键',
      '恢复默认',
      ...shortcutItems.flatMap((item) => [item.command, item.title, item.desc]),
    ],
  },
  {
    id: 'audioDevice',
    label: '音频设备',
    order: 800,
    component: AudioDeviceSettingsSection,
    searchKeywords: [
      '输入设备',
      '输出设备',
      '麦克风',
      '听歌识曲',
      '录音',
      '音频播放输出设备',
      '系统默认',
      '独占音频设备',
      '系统混音器',
      '设备断开时暂停',
      '设备断开',
      '耳机断开',
      '避免外放',
      '暂停播放',
    ],
  },
  {
    id: 'cast',
    label: '投放',
    order: 850,
    component: CastSettingsSection,
    searchKeywords: [
      '投放',
      'DLNA',
      'AirPlay',
      '小米',
      '小米音箱',
      '小爱音箱',
      'Xiaoai',
      'passToken',
      '网络播放',
      '音箱',
      '电视',
      '切回本机',
      '清除设备记录',
    ],
  },
  {
    id: 'experimental',
    label: '实验性功能',
    order: 1150,
    component: ExperimentalSettingsSection,
    searchKeywords: [
      '页面缓存',
      '最大缓存页面数',
      '日志级别',
      'API 响应体日志',
      '临时诊断日志',
      '禁用 GPU 加速',
      '花屏',
      '渲染异常',
      ...(currentPlatform === 'win32' || currentPlatform === 'linux'
        ? ['高 DPI 支持', '高DPI', 'DPI', 'dpiScale', '缩放因子', 'force-device-scale-factor']
        : []),
      '开发者工具',
      'DevTools',
      '用户信息',
      '鉴权头',
    ],
  },
  {
    id: 'plugins',
    label: '插件',
    order: 1000,
    component: PluginSettingsSection,
    searchKeywords: ['插件管理', '管理面板', '在线插件源', '已安装插件', '插件设置', '插件文档'],
  },
  {
    id: 'data',
    label: '数据与安全',
    order: 1100,
    component: DataSettingsSection,
    searchKeywords: [
      '备份与恢复',
      '创建备份',
      '恢复备份',
      '导入与导出',
      '备份',
      '迁移',
      '远端备份',
      '存储提供方',
      '应用设置',
      '插件设置',
      '查看运行日志',
      '本地日志目录',
      '清除应用数据',
      '持久化设置',
      '缓存信息',
    ],
    props: {
      onClear: () => {
        showConfirmClear.value = true;
      },
    },
  },
  {
    id: 'about',
    label: '关于',
    order: 1200,
    component: AboutSettingsSection,
    searchKeywords: [
      '自动检查更新',
      '检查预发布版本',
      'Alpha',
      'Beta',
      'RC',
      '静默安装',
      '当前版本',
      '更新日志',
      '检查更新',
      '项目源码',
      'GitHub',
      '免责声明',
    ],
    props: {
      isCheckingUpdate: isCheckingUpdate.value,
      onCheckUpdates: handleCheckUpdates,
      onShowChangelog: handleShowChangelog,
      onShowDisclaimer: () => {
        showDisclaimer.value = true;
      },
    },
  },
]);

const resolveFlag = (value?: boolean | (() => boolean), fallback = true) => {
  if (typeof value === 'function') {
    try {
      return Boolean(value());
    } catch {
      return fallback;
    }
  }
  return value ?? fallback;
};

const matchesSectionAnchor = (section: SettingsRenderSection, anchor: string) => {
  return section.id === anchor;
};

const sortSettingsSections = (sections: SettingsRenderSection[]) => {
  const sorted = sections
    .slice()
    .sort(
      (left, right) =>
        left.order - right.order || left.label.localeCompare(right.label, 'zh-Hans-CN'),
    );

  const moveAroundAnchor = (
    item: SettingsRenderSection,
    anchor: string,
    placement: 'before' | 'after',
  ) => {
    const from = sorted.findIndex((candidate) => candidate.id === item.id);
    const to = sorted.findIndex((candidate) => matchesSectionAnchor(candidate, anchor));
    if (from < 0 || to < 0 || from === to) return;
    const [moving] = sorted.splice(from, 1);
    const nextTo = sorted.findIndex((candidate) => matchesSectionAnchor(candidate, anchor));
    if (nextTo < 0) {
      sorted.splice(from, 0, moving);
      return;
    }
    sorted.splice(placement === 'before' ? nextTo : nextTo + 1, 0, moving);
  };

  for (const section of sorted.slice()) {
    if (section.before) moveAroundAnchor(section, section.before, 'before');
    if (section.after) moveAroundAnchor(section, section.after, 'after');
  }

  return sorted;
};

const normalizedSettingsSearchKeyword = computed(() =>
  normalizeSearchText(settingsSearchKeyword.value.trim()),
);

const hasSettingsSearchKeyword = computed(() => normalizedSettingsSearchKeyword.value.length > 0);

const matchesSettingsSearch = (section: SettingsRenderSection, keyword: string) => {
  const searchText = normalizeSearchText(
    [section.id, section.label, ...(section.searchKeywords ?? [])].join(' '),
  );
  return searchText.includes(keyword);
};

const settingsSections = computed(() => {
  const keyword = normalizedSettingsSearchKeyword.value;
  const sections = sortSettingsSections([...builtinSettingsSections.value]).filter((section) =>
    resolveFlag(section.visible),
  );

  if (!keyword) return sections;

  return sections.filter((section) => matchesSettingsSearch(section, keyword));
});

const getSectionRenderKey = (section: SettingsRenderSection) => section.id;

const clearSettingsSearch = () => {
  settingsSearchKeyword.value = '';
  nextTick(() => {
    if (isSettingsSearchExpanded.value) settingsSearchInputRef.value?.focus();
  });
};

const expandSettingsSearch = async () => {
  if (settingsSearchCollapseTimer) {
    window.clearTimeout(settingsSearchCollapseTimer);
    settingsSearchCollapseTimer = null;
  }
  isSettingsSearchExpanded.value = true;
  isSettingsSearchCollapsing.value = false;
  await nextTick();
  settingsSearchInputRef.value?.focus();
};

const collapseSettingsSearch = (force = false) => {
  if (!isSettingsSearchExpanded.value || isSettingsSearchCollapsing.value) return;
  if (settingsSearchKeyword.value.trim() && !force) return;
  isSettingsSearchCollapsing.value = true;
  if (settingsSearchCollapseTimer) {
    window.clearTimeout(settingsSearchCollapseTimer);
    settingsSearchCollapseTimer = null;
  }
  settingsSearchCollapseTimer = window.setTimeout(() => {
    isSettingsSearchExpanded.value = false;
    isSettingsSearchCollapsing.value = false;
    settingsSearchCollapseTimer = null;
  }, 200);
};

const handleSettingsSearchBlur = () => {
  window.setTimeout(() => {
    if (settingsSearchContainerRef.value?.contains(document.activeElement)) return;
    collapseSettingsSearch();
  }, 160);
};

const handleSettingsSearchKeydown = (event: KeyboardEvent) => {
  if (event.key !== 'Escape') return;
  settingsSearchKeyword.value = '';
  collapseSettingsSearch(true);
};

const handleSettingsSearchPointerDown = (event: PointerEvent) => {
  if (!isSettingsSearchExpanded.value) return;
  if (settingsSearchContainerRef.value?.contains(event.target as Node)) return;
  collapseSettingsSearch();
};

const navItems = computed(() =>
  settingsSections.value.map((section) => ({
    id: section.id,
    label: section.label,
  })),
);

onUnmounted(() => {
  document.removeEventListener('pointerdown', handleSettingsSearchPointerDown, true);
  if (settingsSearchCollapseTimer) window.clearTimeout(settingsSearchCollapseTimer);
});

watch(
  normalizedSettingsSearchKeyword,
  async () => {
    const firstSectionId = settingsSections.value[0]?.id ?? '';
    activeSection.value = firstSectionId;
    await nextTick();
    scrollbarRef.value?.setScrollTop(0);
  },
  { flush: 'post' },
);

watch(
  settingsSections,
  async (sections) => {
    if (sections.some((section) => section.id === activeSection.value)) return;
    activeSection.value = sections[0]?.id ?? '';
    await nextTick();
  },
  { flush: 'post' },
);

watch(activeSection, () => scrollbarRef.value?.setScrollTop(0), { flush: 'post' });
</script>

<template>
  <div class="settings-page-shell" :class="{ 'is-embedded': props.embedded }">
    <div class="settings-page h-full flex flex-col min-h-0">
      <!-- 页面头部 -->
      <header class="settings-header shrink-0">
        <div class="flex w-full items-center justify-between">
          <div class="settings-heading">
            <h1 class="text-lg font-bold text-text-main">偏好设置</h1>
            <span v-if="props.embedded" class="settings-heading-hint">全局设置</span>
          </div>
          <div class="settings-header-actions">
            <div
              ref="settingsSearchContainerRef"
              class="settings-search-shell"
              :class="{ 'is-expanded': isSettingsSearchExpanded || isSettingsSearchCollapsing }"
            >
              <button
                v-tooltip="'搜索设置'"
                v-if="!isSettingsSearchExpanded && !isSettingsSearchCollapsing"
                type="button"
                class="action-icon settings-search-icon-button echo-button-sized echo-button-icon"
                aria-label="搜索设置"
                @click="expandSettingsSearch"
              >
                <Icon
                  :icon="iconSearch"
                  width="17"
                  height="17"
                  class="settings-search-trigger-icon"
                />
              </button>
              <div
                v-if="isSettingsSearchExpanded || isSettingsSearchCollapsing"
                class="settings-search"
                :class="{ 'is-collapsing': isSettingsSearchCollapsing }"
              >
                <Icon :icon="iconSearch" width="15" height="15" class="settings-search-icon" />
                <input
                  ref="settingsSearchInputRef"
                  v-model="settingsSearchKeyword"
                  type="search"
                  class="settings-search-input"
                  placeholder="搜索设置"
                  aria-label="搜索设置"
                  @keydown="handleSettingsSearchKeydown"
                  @blur="handleSettingsSearchBlur"
                />
                <button
                  v-if="settingsSearchKeyword"
                  type="button"
                  class="action-icon settings-search-clear"
                  aria-label="清空搜索"
                  @mousedown.prevent
                  @click="clearSettingsSearch"
                >
                  <Icon :icon="iconX" width="14" height="14" />
                </button>
              </div>
            </div>
            <button
              v-if="props.embedded"
              type="button"
              class="action-icon settings-modal-close echo-button-sized echo-button-icon"
              aria-label="关闭设置"
              @click="closeSettings"
            >
              <Icon :icon="iconX" width="18" height="18" />
            </button>
          </div>
        </div>
      </header>

      <!-- 左侧分类 + 右侧内容 -->
      <div class="settings-layout">
        <aside class="settings-sidebar" aria-label="设置分类">
          <button
            v-for="item in navItems"
            :key="item.id"
            type="button"
            class="settings-nav-item"
            :class="{ 'is-active': activeSection === item.id }"
            @click="scrollToSection(item.id)"
          >
            <Icon
              v-if="sectionTitles[item.id as keyof typeof sectionTitles]?.icon"
              :icon="sectionTitles[item.id as keyof typeof sectionTitles].icon!"
              width="16"
              height="16"
            />
            <span>{{ item.label }}</span>
          </button>
        </aside>

        <Scrollbar
          ref="scrollbarRef"
          class="settings-content-scroll"
          :content-props="{
            class: 'settings-content-inner',
            'data-echo-scroll-container': 'true',
            'data-echo-scroll-role': 'settings',
          }"
        >
          <div ref="contentRef" class="settings-content">
            <div
              v-if="hasSettingsSearchKeyword && settingsSections.length === 0"
              class="settings-empty"
            >
              <Icon :icon="iconSearch" width="22" height="22" />
              <span>没有找到匹配的设置</span>
              <button
                type="button"
                class="settings-action settings-empty-clear echo-button-sized echo-button-standard"
                @click="clearSettingsSearch"
              >
                清空搜索
              </button>
            </div>

            <template v-else>
              <component
                :is="section.component"
                v-for="section in settingsSections.filter((item) => item.id === activeSection)"
                :key="getSectionRenderKey(section)"
                v-show="hasSettingsSearchKeyword || section.id === activeSection"
                v-bind="section.props ?? {}"
                :data-section="section.id"
              />
            </template>
          </div>
        </Scrollbar>
      </div>

      <!-- 弹窗组件 -->
      <Dialog
        v-model:open="showConfirmClear"
        title="清除应用数据"
        description="此操作将移除所有持久化设置与缓存，无法撤销。"
      >
        <template #footer>
          <Button
            class="settings-button"
            variant="danger"
            size="default"
            @click="
              settingStore.clearAppData();
              showConfirmClear = false;
            "
            >确认清除</Button
          >
          <Button
            class="settings-button"
            variant="outline"
            size="default"
            @click="showConfirmClear = false"
            >取消</Button
          >
        </template>
      </Dialog>

      <Dialog
        v-model:open="showChangelog"
        :title="`更新日志`"
        showClose
        noScroll
        :content-style="{ width: '520px' }"
      >
        <Scrollbar class="settings-update-changelog" :content-props="{ class: 'px-4 py-3' }">
          <div class="changelog-content" v-html="changelogHtml"></div>
        </Scrollbar>
        <template #footer>
          <Button variant="secondary" size="default" @click="showChangelog = false">关闭</Button>
        </template>
      </Dialog>

      <DisclaimerDialog v-model:open="showDisclaimer" />
    </div>
  </div>
</template>

<style scoped>
@reference "@/style.css";

.settings-page {
  position: relative;
  background: transparent;
}

.settings-page-shell {
  height: 100%;
  min-height: 0;
}

.settings-page-shell.is-embedded > .settings-page {
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: transparent;
}

.settings-heading {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  height: var(--button-height);
}

.settings-heading h1 {
  line-height: var(--button-height);
}

.settings-heading-hint {
  font-size: 11px;
  line-height: var(--button-height);
  color: var(--color-text-secondary);
}

.settings-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  height: var(--button-height);
  line-height: 0;
}

.settings-modal-close {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  border-radius: var(--radius-control);
  color: var(--icon-main);
  transition:
    background 0.2s,
    color 0.2s;
}

.settings-modal-close svg,
.settings-search-icon-button svg,
.settings-search-clear svg {
  display: block;
}

.settings-modal-close:hover {
  color: var(--color-text-main);
  background: var(--control-hover-bg);
}

.settings-layout {
  display: flex;
  flex: 1;
  min-height: 0;
  padding: 4px 0 16px 16px;
  gap: 0;
}

.settings-sidebar {
  display: flex;
  flex: 0 0 188px;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  padding: 4px 16px 4px 4px;
  border-right: 1px solid var(--border-subtle);
  overflow-y: auto;
  scrollbar-width: none;
}

.settings-sidebar::-webkit-scrollbar {
  display: none;
}

.settings-nav-item {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 38px;
  padding: 0 12px;
  border-radius: var(--radius-item);
  color: var(--color-text-secondary);
  font-size: 13px;
  font-weight: 600;
  text-align: left;
  transition:
    background 0.2s,
    color 0.2s;
}

.settings-nav-item:hover {
  color: var(--color-text-main);
  background: var(--control-hover-bg);
}

.settings-nav-item.is-active {
  color: var(--color-primary-text, var(--color-primary));
  background: color-mix(in srgb, var(--color-primary) 14%, transparent);
}

.settings-content-scroll {
  flex: 1;
  min-width: 0;
  min-height: 0;
}

.settings-header {
  display: flex;
  align-items: center;
  height: 54px;
  padding: 0 20px;
}

@media (max-width: 640px) {
  .settings-sidebar {
    flex-basis: 120px;
  }
  .settings-layout {
    gap: 0;
    padding: 4px 0 10px 8px;
  }
  .settings-nav-item {
    padding: 0 8px;
    gap: 6px;
    font-size: 12px;
  }
  .settings-heading-hint {
    display: none;
  }
}

.settings-search-shell {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  width: var(--button-height);
  height: var(--button-height);
  transition: width 0.2s ease-out;
}

.settings-search-shell.is-expanded {
  @apply w-[200px];
}

.settings-search-icon-button {
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-control);
  color: var(--color-text-main);
  cursor: pointer;
  transition: color 0.2s;
  background: transparent;
}

.settings-search-icon-button:hover {
  background: var(--control-hover-bg);
}

.settings-search-trigger-icon {
  color: var(--icon-main);
  transition: color var(--motion-duration-fast);
}

.settings-search-icon-button:hover .settings-search-trigger-icon {
  color: var(--text-main);
}

.settings-search {
  position: relative;
  display: flex;
  align-items: center;
  width: 200px;
  height: var(--button-height);
  border: 1px solid transparent;
  border-radius: 999px;
  background: var(--control-muted-bg);
  padding: 0 4px 0 9px;
  animation: settings-search-expand 0.25s cubic-bezier(0.4, 0, 0.2, 1);
  transform-origin: right center;
}

.settings-search.is-collapsing {
  animation: settings-search-collapse 0.2s cubic-bezier(0.4, 0, 0.2, 1) forwards;
}

@keyframes settings-search-expand {
  from {
    width: var(--button-height);
    opacity: 0.6;
  }
  to {
    width: 200px;
    opacity: 1;
  }
}

@keyframes settings-search-collapse {
  from {
    width: 200px;
    opacity: 1;
  }
  to {
    width: var(--button-height);
    opacity: 0;
  }
}

.settings-search:focus-within {
  background: var(--control-muted-bg);
  border-color: var(--color-primary);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-primary) 12%, transparent);
}

.settings-search-icon {
  @apply shrink-0 text-[var(--icon-main)] pointer-events-none;
}

.settings-search-input {
  @apply h-full min-w-0 flex-1 bg-transparent px-2 text-[12px] font-medium text-text-main placeholder:text-text-secondary placeholder:opacity-100 border-0 outline-none;
}

.settings-search-input::-webkit-search-cancel-button {
  appearance: none;
}

.settings-search-clear {
  @apply flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-text-secondary transition-colors cursor-pointer hover:text-text-main;
}

.settings-search-clear:hover {
  background: var(--control-hover-bg);
}

.settings-anchor-bar {
  @apply flex items-center gap-1;
  border-bottom: 1px solid var(--border-subtle);
}

.settings-anchor-list {
  @apply min-w-0 flex-1 flex items-center gap-0 overflow-x-auto relative;
  scrollbar-width: none;
}

.settings-anchor-arrow {
  @apply flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-text-secondary transition-colors;
}
.settings-anchor-arrow:hover:not(:disabled) {
  color: var(--color-text-main);
  background: var(--control-hover-bg);
}
.settings-anchor-arrow:disabled {
  opacity: 0.25;
  cursor: default;
}
.settings-anchor-arrow:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}

.settings-anchor-list::-webkit-scrollbar {
  display: none;
}

.settings-anchor-item {
  @apply relative flex items-center px-2.5 py-1.5 text-[13px] font-medium text-text-secondary transition-colors duration-200 cursor-pointer shrink-0 rounded-md;
}

.settings-anchor-item:hover {
  @apply text-text-main;
  background: var(--row-hover-bg);
}

.settings-anchor-item.is-active {
  @apply text-primary-text font-semibold;
}

.settings-anchor-indicator {
  @apply absolute bottom-0 left-0 h-[2px] rounded-full bg-primary;
  transition:
    transform 0.3s cubic-bezier(0.4, 0, 0.2, 1),
    width 0.3s cubic-bezier(0.4, 0, 0.2, 1);
  pointer-events: none;
}

.settings-anchor-label {
  @apply whitespace-nowrap;
}

.settings-content-scroll {
  @apply flex-1 min-h-0;
}

:deep(.settings-content-inner) {
  padding: 14px 16px 20px 18px;
}

.settings-content {
  @apply space-y-7;
}

.settings-empty {
  @apply min-h-[220px] flex flex-col items-center justify-center gap-3 text-text-secondary;
}

.settings-empty span {
  @apply text-[13px] font-medium;
}

.settings-empty-clear {
  @apply rounded-control text-[12px] font-semibold;
}

.settings-section {
  @apply min-h-[60px];
}

.settings-card {
  @apply rounded-2xl p-5 space-y-5 transition-all duration-300 border overflow-visible;
  background: var(--content-panel-bg);
  border-color: var(--content-panel-border);
  --settings-divider-color: color-mix(in srgb, var(--color-text-main) 12%, transparent);
  font-size: 13px;
}

.settings-card h3 {
  font-size: 13px;
}

.settings-card p {
  font-size: 12px;
}

.settings-item {
  @apply flex items-center justify-between gap-6 py-1;
}

.settings-divider {
  @apply h-0 shrink-0;
  border-top: 1px solid var(--settings-divider-color);
  background: transparent;
}

.settings-button {
  @apply text-sm font-semibold;
}

.settings-color-swatch {
  @apply w-8 h-8 rounded-full border-2 shadow-sm cursor-pointer transition-all duration-200 active:scale-95;
  border-color: color-mix(in srgb, var(--color-text-main) 45%, var(--color-bg-main));
  box-shadow:
    0 0 0 2px var(--color-bg-main),
    0 1px 4px rgb(0 0 0 / 15%);
}

.settings-color-stack {
  @apply flex flex-col gap-2 w-full max-w-[360px] pt-1;
}

.settings-color-grid {
  @apply grid grid-cols-2 gap-3 w-full max-w-[360px];
}

.settings-color-item {
  @apply flex items-center justify-between gap-3 rounded-xl border px-3 py-2;
  background: var(--control-muted-bg);
  border-color: var(--control-border);
}

.settings-color-actions {
  @apply flex items-center justify-end min-h-5 px-1;
}

.settings-color-reset {
  @apply text-[11px] font-semibold text-text-secondary hover:text-text-main transition-colors whitespace-nowrap;
}

.settings-color-swatch:disabled {
  cursor: not-allowed;
}

.settings-color-swatch:focus-visible {
  outline: 2px solid var(--color-primary-text);
  outline-offset: 3px;
}

.settings-color-swatch:enabled:hover {
  transform: scale(1.08);
}

.accent-preset-swatch {
  @apply w-8 h-8 rounded-full border-2 border-transparent cursor-pointer transition-all duration-200;
}

.accent-preset-swatch:hover {
  @apply scale-110;
}

.accent-preset-swatch.is-active {
  @apply scale-110 ring-2 ring-primary/50;
}

.shortcut-grid-header {
  @apply grid grid-cols-[1fr_140px_140px_40px] gap-4 px-1 py-2 text-[12px] font-semibold text-text-secondary;
}

.shortcut-col-title {
  @apply text-center;
}

.shortcut-list {
  @apply space-y-3;
}

.shortcut-grid-row {
  @apply grid grid-cols-[1fr_140px_140px_40px] gap-4 items-center;
}

.shortcut-cell {
  @apply text-center;
}

.shortcut-cell-offset {
  @apply translate-x-1;
}

.shortcut-cell-reset {
  @apply flex items-center justify-center;
}

.shortcut-reset-btn {
  @apply text-[11px] font-semibold text-text-secondary hover:text-primary-text transition-colors cursor-pointer whitespace-nowrap;
}

.shortcut-input {
  @apply w-full px-3 py-1.5 text-[13px] font-medium border rounded-lg text-text-main text-center cursor-pointer transition-all tracking-wide;
  background: var(--control-muted-bg);
  border-color: var(--control-border);
}

.shortcut-input:hover {
  @apply border-primary/50;
}

.shortcut-input.recording {
  @apply border-primary bg-primary/5 text-primary-text;
}

.shortcut-input-disabled {
  @apply opacity-50 cursor-not-allowed;
}

.settings-back-to-top {
  @apply absolute bottom-4 right-6 w-11 h-11 rounded-control backdrop-blur-sm border flex items-center justify-center text-text-secondary hover:text-primary-text hover:border-primary/60 transition-all duration-300 cursor-pointer shadow-lg shadow-black/5 z-50;
  background: var(--color-bg-elevated);
  border-color: var(--border-subtle);
  opacity: 0;
  visibility: hidden;
}

.settings-back-to-top.visible {
  opacity: 1;
  visibility: visible;
}

:global(.dark .settings-back-to-top) {
  border-color: rgba(255, 255, 255, 0.26);
}

.settings-input {
  @apply px-3 py-1.5 text-[12px] font-medium border-0 rounded-lg text-text-main transition-all;
  background: var(--field-bg);
}

.settings-input:hover:not(:disabled):not(:focus) {
  background: var(--field-hover-bg);
}

.settings-input:focus:not(:disabled) {
  @apply outline-none;
  background: var(--field-focus-bg);
}

.settings-back-to-top:hover {
  @apply scale-110;
  box-shadow: 0 4px 16px color-mix(in srgb, var(--color-primary) 20%, transparent);
}

.settings-update-changelog {
  max-height: min(288px, 40vh);
  font-size: 13px;
  line-height: 1.5;
  border-radius: var(--radius-card);
  background: var(--control-muted-bg);
}

.changelog-content {
  @apply text-sm text-text-secondary leading-relaxed;
}

.changelog-content :deep(h1) {
  @apply text-base font-bold text-text-main mt-4 mb-2;
}

.changelog-content :deep(h2) {
  @apply text-sm font-bold text-text-main mt-4 mb-1.5 pb-1;
  border-bottom: 1px solid var(--border-subtle);
}

.changelog-content :deep(h2:first-child) {
  @apply mt-0;
}

.changelog-content :deep(h3),
.changelog-content :deep(h4) {
  @apply text-sm font-semibold text-text-main mt-3 mb-1;
}

.changelog-content :deep(h3:first-child),
.changelog-content :deep(h4:first-child) {
  @apply mt-0;
}

.changelog-content :deep(ul) {
  @apply list-none pl-0 my-1;
}

.changelog-content :deep(ol) {
  @apply pl-4 my-1;
}

.changelog-content :deep(li) {
  @apply relative pl-3.5 leading-7 text-text-secondary;
}

.changelog-content :deep(li::before) {
  content: '·';
  @apply absolute left-0.5 font-bold;
}

.changelog-content :deep(p) {
  @apply my-1;
}

.changelog-content :deep(a) {
  @apply text-primary-text hover:underline;
}

.changelog-content :deep(code) {
  @apply px-1 py-0.5 rounded bg-[var(--control-hover-bg)] text-xs font-mono;
}

.changelog-content :deep(pre) {
  @apply my-2 p-3 rounded-lg bg-[var(--control-hover-bg)] overflow-x-auto;
}

.changelog-content :deep(pre code) {
  @apply p-0 bg-transparent;
}
</style>
