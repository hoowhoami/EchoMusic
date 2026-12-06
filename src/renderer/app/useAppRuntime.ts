import { computed, onMounted, onUnmounted, shallowRef, watch, type Ref } from 'vue';
import { useRouter } from 'vue-router';
import { useSettingStore } from '@/stores/setting';
import { useOutputStore } from '@/stores/output';
import { useUpdateStore } from '@/stores/update';
import { usePlaylistStore } from '@/stores/playlist';
import { useHistoryStore } from '@/stores/historyStore';
import { useUserStore } from '@/stores/user';
import { waitForSqlitePersistHydration } from '@/stores/sqlitePersist';
import { normalizeQuality } from '@/stores/player/utils';
import { setupStartupPluginUpdateCheck } from '@/stores/pluginUpdates';
import {
  ensurePersonalFmProfile,
  loadPersonalFmGarbage,
  loadPersonalFmProfile,
} from '@/stores/playlist/personalFmProfile';
import { registerContentBlacklistIntegration } from '@/services/contentBlacklistIntegration';
import { installWindowFrame } from '@/utils/windowFrame';
import { resolveAccountId } from '@/utils/userSession';
import { setOpenThemesHandler } from '@/theme/registry';
import { settingsDialogOpen } from '@/composables/useSettingsDialog';
import { createAppLifetime } from './lifetime';
import { useAppAppearance } from './useAppAppearance';
import { useAppShare } from './useAppShare';
import { useAppUserSession } from './useAppUserSession';

export type AppPlayer = ReturnType<(typeof import('@/stores/player'))['usePlayerStore']>;
type SyncGlobalShortcuts = (typeof import('@/utils/shortcuts'))['syncGlobalShortcuts'];

/** Startup ordering and bridges owned by the main renderer, including Mini and taskbar sync. */
export function useAppRuntime(isMiniPlayerRoute: Readonly<Ref<boolean>>) {
  const router = useRouter();
  const settings = useSettingStore();
  const updateStore = useUpdateStore();
  const playlistStore = usePlaylistStore();
  const historyStore = useHistoryStore();
  const userStore = useUserStore();
  const player = shallowRef<AppPlayer | null>(null);
  const lifetime = createAppLifetime();
  onUnmounted(lifetime.dispose);
  const appearance = useAppAppearance(player, isMiniPlayerRoute, lifetime);
  const share = useAppShare(isMiniPlayerRoute, lifetime);
  useAppUserSession(lifetime);
  let syncGlobalShortcutsFn: SyncGlobalShortcuts | null = null;

  const trayTrackTitle = computed(() => {
    const track = player.value?.currentTrackSnapshot;
    return track ? String(track.name || track.title || '未知歌曲') : '';
  });
  const trayTrackArtist = computed(() => {
    const track = player.value?.currentTrackSnapshot;
    return String(track?.artist || track?.artists?.map((item) => item.name).join(' / ') || '');
  });

  const syncTrayPlayback = () => {
    const activePlayer = player.value;
    if (!activePlayer) return;
    window.electron?.tray?.syncPlayback({
      isPlaying: activePlayer.isPlaying,
      playMode: activePlayer.playMode,
      volume: activePlayer.volume,
      trackTitle: trayTrackTitle.value,
      trackArtist: trayTrackArtist.value,
    });
  };

  onMounted(async () => {
    void useOutputStore().bind();
    if (!isMiniPlayerRoute.value) lifetime.add(installWindowFrame());
    await router.isReady();
    if (!lifetime.active) return;
    share.start();

    const { onPluginRuntimeReloadRequested, refreshPlugins } = await import('@/plugins/runtime');
    if (!lifetime.active) return;
    lifetime.add(
      onPluginRuntimeReloadRequested(() => {
        void refreshPlugins(
          isMiniPlayerRoute.value
            ? { miniPlayer: true, reloadActive: true }
            : { reloadActive: true },
        );
      }),
    );
    if (isMiniPlayerRoute.value) {
      void refreshPlugins({ miniPlayer: true });
      return;
    }

    // Listen before restoring the persisted system color mode.
    appearance.start();
    lifetime.add(registerContentBlacklistIntegration());
    const [
      { usePlayerStore },
      { initShortcutSync, syncGlobalShortcuts },
      { initDesktopLyricSync },
      { initMiniPlayerSync },
      { initNowPlayingSync },
      { setupTaskBridges },
    ] = await Promise.all([
      import('@/stores/player'),
      import('@/utils/shortcuts'),
      import('@/desktopLyric/sync'),
      import('@/miniPlayer/sync'),
      import('@/nowPlaying/sync'),
      import('@/tasks/taskBridges'),
    ]);
    if (!lifetime.active) return;
    const activePlayer = usePlayerStore();
    player.value = activePlayer;
    syncGlobalShortcutsFn = syncGlobalShortcuts;

    await waitForSqlitePersistHydration();
    if (!lifetime.active) return;
    // Fetch identity after persistence restores the logged-in state.
    if (userStore.isLoggedIn) void userStore.fetchUserInfoOnce();
    settings.defaultAudioQuality = normalizeQuality(settings.defaultAudioQuality);
    settings.ensureShortcutDefaults();
    await settings.hydrateLogSettings();
    if (!lifetime.active) return;
    await Promise.all([
      playlistStore.hydratePlaybackStateFromStorage(),
      playlistStore.hydratePersonalFmPreferences(),
      historyStore.hydrate(),
    ]);
    if (!lifetime.active) return;
    // 私人 FM 画像先只读 KV（本地 IPC，毫秒级），保证首次进入 FM 时内存里已有完整歌单；
    // 过期时的网络刷新延后到 2s 定时器，避免和启动阶段争抢请求。
    if (userStore.isLoggedIn) {
      const accountId = resolveAccountId(userStore);
      void loadPersonalFmProfile(accountId);
      void loadPersonalFmGarbage(accountId);
    }
    const recoveredLiveSession = await activePlayer.init();
    if (!lifetime.active) return;

    if (
      !recoveredLiveSession &&
      settings.autoPlayOnLaunch &&
      activePlayer.currentTrackId &&
      !activePlayer.isPlaying
    ) {
      const timer = window.setTimeout(() => {
        if (activePlayer.currentTrackId && !activePlayer.isPlaying) void activePlayer.togglePlay();
      }, 300);
      lifetime.add(() => window.clearTimeout(timer));
    }

    setOpenThemesHandler(() => {
      settingsDialogOpen.value = false;
      void router.push('/main/themes');
    });
    lifetime.add(() => setOpenThemesHandler(null));
    appearance.apply();
    void initDesktopLyricSync().then(lifetime.add);
    // Taskbar lyrics consume this shared now-playing channel; no separate publisher is needed.
    void initNowPlayingSync().then(lifetime.add);
    void initMiniPlayerSync().then(lifetime.add);
    await appearance.initWindowBackground();
    if (!lifetime.active) return;
    settings.syncTheme();
    settings.syncCloseBehavior();
    settings.syncRememberWindowSize();
    settings.syncTaskbarCoverPreview();
    settings.syncTaskbarProgress();
    settings.syncPreventSleep(activePlayer.isPlaying);
    settings.syncLogSettings();
    lifetime.add(initShortcutSync());
    lifetime.add(
      window.electron?.tray?.onSetPlayMode((playMode) => activePlayer.setPlayMode(playMode)),
    );
    // The main process owns engine recovery; the renderer refreshes device choices.
    lifetime.add(
      window.electron?.power?.onResume(() => {
        void activePlayer.refreshOutputDevices();
      }),
    );
    syncTrayPlayback();
    void updateStore.init();
    lifetime.add(() => updateStore.dispose());
    lifetime.add(setupTaskBridges());
    lifetime.add(setupStartupPluginUpdateCheck());
    if (settings.autoCheckUpdate) {
      const timer = window.setTimeout(() => {
        updateStore.check(true);
      }, 4000);
      lifetime.add(() => window.clearTimeout(timer));
    }
    void refreshPlugins();
    share.scheduleClipboardShareCheck();
    // 预热私人 FM 画像：真实账号歌单拉取较慢，提前缓存后首次进入 FM 就能带完整 client_playlist
    if (userStore.isLoggedIn) {
      const timer = window.setTimeout(() => {
        // 调度时已登录不代表现在仍登录：2 秒内退出的话不能再用未登录状态去拉歌单列表，
        // 否则画像会写到匿名账号（"0"）的键下。
        if (!userStore.isLoggedIn) return;
        const accountId = resolveAccountId(userStore);
        void ensurePersonalFmProfile(accountId);
        void loadPersonalFmGarbage(accountId);
      }, 2000);
      lifetime.add(() => window.clearTimeout(timer));
    }
  });

  watch(
    () => settings.rememberWindowSize,
    () => {
      if (!isMiniPlayerRoute.value) settings.syncRememberWindowSize();
    },
  );
  // 本地播放历史按账号隔离：切换/退出登录后重新 hydrate，
  // hydrate 内部会检测账号变化、先清空旧账号数据再拉取当前账号的条目。
  watch(
    () => userStore.accountRevision,
    () => {
      void historyStore.hydrate();
      // 切号后按新账号重新读取/刷新私人 FM 画像缓存
      if (userStore.isLoggedIn) {
        const accountId = resolveAccountId(userStore);
        void ensurePersonalFmProfile(accountId);
        void loadPersonalFmGarbage(accountId);
      }
    },
  );
  watch(
    () => settings.preventSleep,
    () => {
      if (!isMiniPlayerRoute.value) settings.syncPreventSleep(player.value?.isPlaying ?? false);
    },
  );
  watch(
    () => player.value?.isPlaying ?? false,
    (isPlaying) => {
      if (isMiniPlayerRoute.value) return;
      settings.syncPreventSleep(isPlaying);
      syncTrayPlayback();
    },
  );
  watch(
    () => [player.value?.playMode, player.value?.volume],
    () => {
      if (!isMiniPlayerRoute.value) syncTrayPlayback();
    },
  );
  watch([() => player.value?.currentTrackId, trayTrackTitle, trayTrackArtist], () => {
    if (!isMiniPlayerRoute.value) syncTrayPlayback();
  });
  watch(
    () => [
      settings.globalShortcutsEnabled,
      settings.globalShortcutBindings,
      settings.shortcutEnabled,
      settings.shortcutBindings,
    ],
    () => {
      if (!isMiniPlayerRoute.value) void syncGlobalShortcutsFn?.();
    },
    { deep: true },
  );

  return player;
}
