import { ipcRegistry } from './registry';
import { getOutputHost } from '../outputs/outputHost';
import { rescanDlnaDevices, syncOutputScan } from '../outputs/outputRuntime';
import { getXiaomiRuntime } from '../outputs/xiaomiRuntime';
import type { HostTrackMeta } from '../outputs/outputHost';
import type { OutputInitialMedia } from '../../shared/playbackOutput';
import type { XiaomiCastPrefs } from '../../shared/xiaomiCast';

function host() {
  const current = getOutputHost();
  if (!current) throw new Error('输出会话尚未初始化');
  return current;
}

export function registerOutputIpc(): void {
  ipcRegistry.registerHandler('output:list-targets', () => host().targets());
  ipcRegistry.registerHandler('output:refresh', async () => {
    // 不要先调 `syncOutputScan()`：它会在空闲时启动完整的 7 秒周期，刷新就
    // 要先等完三轮再补一轮。`rescanDlnaDevices` 只需一轮，自己管扫描状态。
    await rescanDlnaDevices();
    return host().refresh();
  });
  ipcRegistry.registerHandler(
    'output:connect',
    async (_event, targetId: string, pin?: string, initialMedia?: OutputInitialMedia) => {
      const cleanMedia: OutputInitialMedia | undefined =
        initialMedia &&
        typeof initialMedia === 'object' &&
        typeof initialMedia.url === 'string' &&
        initialMedia.url.trim() &&
        /^https?:\/\//i.test(initialMedia.url.trim())
          ? {
              url: initialMedia.url.trim(),
              mime: typeof initialMedia.mime === 'string' ? initialMedia.mime : undefined,
              durationMs:
                typeof initialMedia.durationMs === 'number' &&
                Number.isFinite(initialMedia.durationMs) &&
                initialMedia.durationMs > 0
                  ? initialMedia.durationMs
                  : undefined,
            }
          : undefined;
      return host().connect(
        String(targetId ?? ''),
        typeof pin === 'string' ? pin : undefined,
        cleanMedia,
      );
    },
  );
  ipcRegistry.registerHandler('output:disconnect', async () => {
    await host().activateLocal('user');
    syncOutputScan();
    return host().sessionView();
  });
  ipcRegistry.registerHandler('output:set-enabled', (_event, enabled: boolean) => {
    host().setEnabled(Boolean(enabled));
    syncOutputScan();
    return host().sessionView();
  });
  ipcRegistry.registerHandler('output:set-browsing', (_event, open: boolean) => {
    host().setBrowsing(Boolean(open));
    syncOutputScan();
    return host().wantsScan;
  });
  ipcRegistry.registerHandler('output:set-track-meta', (_event, meta: HostTrackMeta) => {
    if (!meta || typeof meta !== 'object') return;
    host().setTrackMeta({
      title: typeof meta.title === 'string' ? meta.title : undefined,
      artist: typeof meta.artist === 'string' ? meta.artist : undefined,
      album: typeof meta.album === 'string' ? meta.album : undefined,
      artwork: typeof meta.artwork === 'string' ? meta.artwork : undefined,
      durationMs: typeof meta.durationMs === 'number' ? meta.durationMs : undefined,
      mime: typeof meta.mime === 'string' ? meta.mime : undefined,
      headers:
        meta.headers && typeof meta.headers === 'object'
          ? Object.fromEntries(
              Object.entries(meta.headers).filter(
                (entry): entry is [string, string] =>
                  typeof entry[0] === 'string' && typeof entry[1] === 'string',
              ),
            )
          : undefined,
    });
  });
  ipcRegistry.registerHandler('output:get-session', () => host().sessionView());
  ipcRegistry.registerHandler('output:clear-records', async () => {
    await host().clearRecords();
    return host().sessionView();
  });

  // 小米音箱（小爱音箱）云端投放：扫码登录 / 开发者 passToken / 开发者兼容偏好。
  // 所有返回均为脱敏状态，凭据原文只留在主进程与原生模块内存中。
  ipcRegistry.registerHandler('output:xiaomi-auth-status', () => getXiaomiRuntime().authStatus());
  ipcRegistry.registerHandler('output:xiaomi-qr-start', () => getXiaomiRuntime().startQrLogin());
  ipcRegistry.registerHandler('output:xiaomi-qr-poll', (_event, sessionId: string) =>
    getXiaomiRuntime().pollQrLogin(String(sessionId ?? '')),
  );
  ipcRegistry.registerHandler('output:xiaomi-qr-cancel', (_event, sessionId: string) =>
    getXiaomiRuntime().cancelQrLogin(String(sessionId ?? '')),
  );
  ipcRegistry.registerHandler(
    'output:xiaomi-login-pass-token',
    (_event, input: { userId?: string; passToken: string }) =>
      getXiaomiRuntime().loginWithPassToken({
        userId: typeof input?.userId === 'string' ? input.userId : undefined,
        passToken: typeof input?.passToken === 'string' ? input.passToken : '',
      }),
  );
  ipcRegistry.registerHandler('output:xiaomi-logout', async () => {
    const current = host();
    if (current.snapshot().protocol === 'xiaomi') {
      // 先停掉音箱再清除 serviceToken，避免登出后残留云端播放且无法下发停止。
      await current.activateLocal('user');
    }
    await getXiaomiRuntime().logout();
    return current.sessionView();
  });
  ipcRegistry.registerHandler('output:xiaomi-get-prefs', () => getXiaomiRuntime().getPrefs());
  ipcRegistry.registerHandler(
    'output:xiaomi-set-prefs',
    (_event, prefs: Partial<XiaomiCastPrefs>) => getXiaomiRuntime().setPrefs(prefs),
  );
}
