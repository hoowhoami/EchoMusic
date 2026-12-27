import type { AudioLaneOptions } from '../../shared/audio';
import { ipcRegistry } from './registry';
import { showOpenDialogSafely } from './dialogHost';
import { app } from 'electron';
import fs from 'fs';
import path from 'path';
import type { PlayerController, PlayerTransitionMode } from '../player/controller';
import type { AudioEffectPlaybackOptions, DspProviderInspection } from '../../shared/audio';
import type {
  PlayerAudioGraphParameterPatch,
  PlayerAudioGraphPlanPatch,
} from '../../shared/playerAudioGraph';
import { restartPlayer } from '../player';
import { getOutputHost } from '../outputs/outputHost';
import { setPlayerAudioEffect } from '../player/audioEffectCommand';
import { DspProviderRegistry } from '../player/dspProviderRegistry';
import log from '../logger';
import { createPlayerSessionCache } from '../player/session';
import type { PlayerRuntimeSession } from '../../shared/playerSession';
import type { EmbeddedMetadataRequest } from '../../shared/embeddedMetadata';
import { registerEmbeddedCoverProtocol } from '../player/embeddedMetadata';

export type PlayerRef = { current: PlayerController | null };

/** 允许透传给原生层的过渡模式白名单，与 PlayerTransitionMode 保持一致。 */
const TRANSITION_MODES: readonly string[] = [
  'none',
  'gapless',
  'fade',
  'automix-basic',
  'automix-pro',
];

export function registerPlayerIpc(ref: PlayerRef): void {
  registerEmbeddedCoverProtocol();
  ipcRegistry.registerHandler(
    'player:get-embedded-metadata',
    async (_event, request: EmbeddedMetadataRequest) => {
      if (getOutputHost()?.ownsTransport) return null;
      if (!Number.isSafeInteger(request?.seq) || request.seq <= 0) return null;
      return ref.current?.getEmbeddedMetadata(request.seq, request.includeCover === true) ?? null;
    },
  );
  const sessions = createPlayerSessionCache();
  let sessionRevision = 0;
  const getSessionOwner = () => {
    const output = getOutputHost();
    return output?.ownsTransport ? output : ref.current;
  };
  const getPlaybackState = async () => {
    const output = getOutputHost();
    if (output?.ownsTransport) return output.getState();
    const state = ref.current?.getState() ?? null;
    if (output?.airplayActive && state && typeof state.timePos === 'number') {
      return { ...state, timePos: Math.max(0, state.timePos - output.airplayDelaySec()) };
    }
    return state;
  };
  ipcRegistry.registerHandler(
    'player:sync-runtime-session',
    async (_event, session: PlayerRuntimeSession | null) => {
      const revision = ++sessionRevision;
      if (!session) sessions.clear();
      else {
        const owner = getSessionOwner();
        const transport = await getPlaybackState();
        if (revision === sessionRevision && owner === getSessionOwner()) {
          sessions.sync(session, owner, transport);
        }
      }
    },
  );
  ipcRegistry.registerHandler('player:get-runtime-session', async () => {
    const owner = getSessionOwner();
    if (!sessions.get(owner, await getPlaybackState())) return null;
    // A reloaded renderer cannot accept the previous renderer's prepared transition.
    if (!getOutputHost()?.ownsTransport) ref.current?.clearPreparedNextSource();
    const transport = await getPlaybackState();
    return owner === getSessionOwner() ? sessions.get(owner, transport) : null;
  });
  const providerRoot = path.join(app.getPath('userData'), 'dsp-providers');
  const providerRegistry = new DspProviderRegistry(
    providerRoot,
    async (providerPath) => {
      const controller = ref.current;
      if (!controller) throw new Error('播放器未初始化');
      return (await controller.inspectDspProvider(providerPath)) as DspProviderInspection;
    },
    (message, error) => log.warn(`[DspProviderRegistry] ${message}`, error),
  );
  ipcRegistry.registerHandler(
    'player:load-lanes',
    async (
      _e,
      urls: string[],
      requestId?: number,
      startPosition?: number,
      options?: AudioLaneOptions,
    ) => {
      const load = async () =>
        (await ref.current?.loadLanes(urls, requestId, startPosition, options)) ?? null;
      return getOutputHost()?.runLocalPlayback(load) ?? load();
    },
  );
  const laneAttachments = new Map<
    number | undefined,
    { controller: PlayerController | null; requestId?: number }
  >();
  ipcRegistry.registerHandler(
    'player:attach-lanes',
    (_e, urls: string[], requestId?: number, options?: AudioLaneOptions) => {
      const controller = ref.current;
      const attachment = { controller, requestId };
      laneAttachments.set(requestId, attachment);
      const attach = async () => {
        // 按换源请求隔离排队令牌，旧歌曲请求不能覆盖新歌曲；同曲取消仍即时生效。
        if (laneAttachments.get(requestId) !== attachment || ref.current !== controller)
          return false;
        return (await controller?.attachLanes(urls, requestId, options)) ?? false;
      };
      return (getOutputHost()?.runLocalPlayback(attach) ?? attach()).finally(() => {
        if (laneAttachments.get(requestId) === attachment) laneAttachments.delete(requestId);
      });
    },
  );
  ipcRegistry.registerHandler('player:cancel-lane-attachment', (_e, requestId?: number) => {
    const cancel = () => {
      for (const [id, attachment] of laneAttachments) {
        if (attachment.controller === ref.current && (requestId === undefined || id === requestId))
          laneAttachments.delete(id);
      }
      ref.current?.cancelLaneAttachment(requestId);
    };
    // 只做本地门禁，取消不排在网络附加或路由连接之后。
    const output = getOutputHost();
    if (output) return output.beginLocalSourceChange(cancel);
    return cancel();
  });
  ipcRegistry.registerHandler('player:replace-lane', (_e, slot: number, url: string) =>
    ref.current?.replaceLane(slot, url),
  );
  ipcRegistry.registerHandler('player:set-stem-balance', (_e, position: number) =>
    ref.current?.setStemBalance(position),
  );
  ipcRegistry.registerHandler('player:set-lane-volume', (_e, slot: number, volume: number) =>
    ref.current?.setLaneVolume(slot, volume),
  );
  ipcRegistry.registerHandler(
    'player:lane-volume',
    (_e, slot: number) => ref.current?.laneVolume(slot) ?? null,
  );
  ipcRegistry.registerHandler(
    'player:lane-state',
    (_e, slot: number) => ref.current?.getLaneState(slot) ?? null,
  );
  ipcRegistry.registerHandler('player:begin-source-change', (_e, lanes = false) => {
    if (lanes) {
      const begin = () => {
        if (!ref.current) throw new Error('播放器未初始化');
        return ref.current.beginSourceChange();
      };
      // 取消必须即时送达原生层，不能排在被取消的慢装载之后。
      return getOutputHost()?.beginLocalSourceChange(begin) ?? begin();
    }
    const output = getOutputHost();
    if (output?.ownsTransport) return output.beginSourceChange();
    if (!ref.current) throw new Error('播放器未初始化');
    return ref.current.beginSourceChange();
  });

  ipcRegistry.registerHandler(
    'player:load',
    async (_e, url: string, requestId?: number, startPosition?: number) => {
      const output = getOutputHost();
      if (output?.airplayActive) await output.prepareAirplayTrack();
      if (output?.ownsTransport) return output.load(url, requestId, undefined, startPosition);
      return (await ref.current?.loadFile(url, requestId, startPosition)) ?? null;
    },
  );

  ipcRegistry.registerHandler(
    'player:load-mkv-track',
    async (_e, url: string, trackId: number, requestId?: number, startPosition?: number) => {
      const output = getOutputHost();
      if (output?.airplayActive) await output.prepareAirplayTrack();
      if (output?.ownsTransport) return output.load(url, requestId, trackId);
      return (await ref.current?.loadMkvTrack(url, trackId, requestId, startPosition)) ?? null;
    },
  );
  ipcRegistry.registerHandler(
    'player:switch-source',
    async (_e, url: string, trackId?: number | null) => {
      const output = getOutputHost();
      if (output?.airplayActive) await output.prepareAirplayTrack();
      if (output?.ownsTransport) return output.switchSource(url, trackId);
      if (!ref.current) throw new Error('播放器未初始化');
      return await ref.current.switchSource(url, trackId);
    },
  );

  ipcRegistry.registerHandler('player:begin-next-source-preparation', async () =>
    getOutputHost()?.ownsTransport ? null : (ref.current?.beginNextSourcePreparation() ?? null),
  );

  ipcRegistry.registerHandler(
    'player:set-audio-effect',
    async (_e, options: AudioEffectPlaybackOptions | null) => {
      await setPlayerAudioEffect(ref.current, options);
    },
  );

  ipcRegistry.registerHandler(
    'player:select-dsp-provider',
    async (_event, mode: 'headphone' | 'speaker' = 'speaker') => {
      const result = await showOpenDialogSafely({
        properties: ['openFile'],
        filters: [{ name: 'EchoMusic 音效引擎', extensions: ['dll', 'dylib', 'so'] }],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      const sourcePath = await fs.promises.realpath(result.filePaths[0]);
      return await providerRegistry.runExclusive(async () => {
        const candidate = await providerRegistry.prepareImport(sourcePath);
        const previous = await providerRegistry.current(candidate.providerId);
        const controller = ref.current;
        if (!controller) throw new Error('播放器未初始化');
        if (previous?.contentHash === candidate.contentHash) {
          await controller.setAudioEffect({ providerPath: previous.path, providerMode: mode });
          return previous;
        }
        try {
          const committed = await providerRegistry.commit(candidate, false);
          await controller.setAudioEffect({ providerPath: candidate.path, providerMode: mode });
          await providerRegistry.collect(candidate.providerId);
          return committed;
        } catch (error) {
          await providerRegistry.rollback(candidate, previous);
          throw error;
        }
      });
    },
  );

  ipcRegistry.registerHandler('player:list-dsp-providers', async () => {
    return await providerRegistry.runExclusive(() => providerRegistry.list());
  });
  ipcRegistry.registerHandler('player:inspect-dsp-provider', async (_e, providerPath: string) => {
    return (await ref.current?.inspectDspProvider(providerPath)) ?? null;
  });
  ipcRegistry.registerHandler('player:delete-dsp-provider', async (_e, providerId: string) => {
    await providerRegistry.runExclusive(async () => {
      const normalizedId = typeof providerId === 'string' ? providerId.trim() : '';
      if (!normalizedId) throw new Error('Provider ID 无效');
      const controller = ref.current;
      const installed = await providerRegistry.current(normalizedId);
      if (controller) {
        let graph = null;
        try {
          graph = await controller.getAudioGraph();
        } catch (error) {
          log.warn('[DspProviderRegistry] 无法读取当前音频图，继续删除逻辑记录', error);
        }
        if (
          graph &&
          (graph.providerId === normalizedId ||
            (installed && graph.providerPath === installed.path))
        ) {
          await controller.setAudioEffect(null);
        }
      }
      await providerRegistry.delete(normalizedId);
    });
  });

  ipcRegistry.registerHandler(
    'player:cancel-next-source-preparation',
    async (_e, requestId: number) => ref.current?.cancelNextSourcePreparation(requestId) ?? false,
  );

  ipcRegistry.registerHandler(
    'player:prepare-next-source',
    async (
      _e,
      url: string,
      requestId: number,
      trackId?: number | null,
      normalizationGainDb?: number,
      auxUrls?: string[],
      auxTrackIds?: number[],
      auxiliaryCandidateUrls?: string[][],
    ) => {
      if (getOutputHost()?.ownsTransport) return null;
      return (
        (await ref.current?.prepareNextSource(
          url,
          requestId,
          trackId,
          normalizationGainDb,
          auxUrls,
          auxTrackIds,
          ...(auxiliaryCandidateUrls !== undefined ? [auxiliaryCandidateUrls] : []),
        )) ?? null
      );
    },
  );

  ipcRegistry.registerHandler('player:clear-prepared-next-source', async () => {
    ref.current?.clearPreparedNextSource();
  });

  ipcRegistry.registerHandler(
    'player:commit-prepared-next-source',
    async (_e, transitionMs?: number) =>
      getOutputHost()?.ownsTransport
        ? false
        : ((await ref.current?.commitPreparedNextSource(transitionMs)) ?? false),
  );

  ipcRegistry.registerHandler('player:get-track-list', async (_e, url?: string) => {
    return (await ref.current?.getTrackList(url)) ?? [];
  });

  ipcRegistry.registerHandler('player:play', async (_e, requestId?: number) => {
    const output = getOutputHost();
    if (output?.ownsTransport) return output.play();
    if (output?.airplayActive) await output.resumeAirplay();
    await ref.current?.play(requestId);
    if (output?.airplayActive) output.probeAirplayPlayback('播放开始');
  });

  ipcRegistry.registerHandler('player:pause', async () => {
    const output = getOutputHost();
    if (output?.ownsTransport) return output.pause();
    await ref.current?.pause();
    if (output?.airplayActive) await output.pauseAirplay();
  });

  ipcRegistry.registerHandler('player:stop', async () => {
    sessionRevision++;
    sessions.clear();
    const output = getOutputHost();
    if (output?.ownsTransport) return output.stop();
    await ref.current?.stop();
    if (output?.airplayActive) await output.stopAirplay();
  });

  ipcRegistry.registerHandler('player:seek', async (_e, time: number) => {
    const output = getOutputHost();
    if (output?.ownsTransport) return output.seek(time);
    if (output?.airplayActive) await output.seekAirplay(time);
    await ref.current?.seek(time);
  });

  ipcRegistry.registerHandler('player:set-volume', async (_e, volume: number) => {
    const output = getOutputHost();
    const clamped = Math.max(0, Math.min(100, volume));
    if (output?.ownsTransport || output?.airplayActive) return output.setVolume(clamped);
    await ref.current?.setVolume(clamped);
  });

  ipcRegistry.registerHandler('player:set-speed', async (_e, speed: number) => {
    if (getOutputHost()?.ownsTransport) throw new Error('当前输出不支持倍速');
    await ref.current?.setSpeed(speed);
  });

  ipcRegistry.registerHandler('player:set-equalizer', async (_e, gains: number[]) => {
    await ref.current?.setEq(gains);
  });

  ipcRegistry.registerHandler('player:get-audio-graph', async () => {
    return (await ref.current?.getAudioGraph()) ?? null;
  });

  ipcRegistry.registerHandler(
    'player:set-audio-graph-parameter',
    async (_e, patch: PlayerAudioGraphParameterPatch) => {
      await ref.current?.setAudioGraphParameter(patch);
    },
  );

  ipcRegistry.registerHandler(
    'player:set-audio-graph-plan',
    async (_e, plan: PlayerAudioGraphPlanPatch) => {
      await ref.current?.setAudioGraphPlan(plan);
    },
  );

  ipcRegistry.registerHandler(
    'player:set-audio-output',
    async (_e, deviceName: string, exclusive: boolean) => {
      await ref.current?.setAudioOutput(deviceName || 'auto', Boolean(exclusive));
    },
  );

  ipcRegistry.registerHandler('player:get-audio-devices', async () => {
    return (await ref.current?.getAudioDevices()) ?? [];
  });

  ipcRegistry.registerHandler('player:set-normalization-gain', async (_e, gainDb: number) => {
    await ref.current?.applyNormalizationGain(gainDb);
  });

  // 只作用于本机 PCM 输出补偿，不转发给投屏/远程音量路由。
  ipcRegistry.registerHandler('player:set-output-gain-db', (_e, db: number) => {
    ref.current?.setOutputGainDb(db);
  });

  ipcRegistry.registerHandler(
    'player:fade',
    async (_e, from: number, to: number, durationMs: number) => {
      await ref.current?.fade(from, to, durationMs);
    },
  );

  ipcRegistry.registerHandler('player:cancel-fade', () => {
    ref.current?.cancelFade();
  });

  ipcRegistry.registerHandler(
    'player:pause-with-fade',
    async (_e, savedVolume: number, durationMs: number) => {
      const output = getOutputHost();
      if (output?.ownsTransport) return output.pause();
      await ref.current?.pauseWithFade(savedVolume, durationMs);
      if (output?.airplayActive) await output.pauseAirplay();
    },
  );

  ipcRegistry.registerHandler(
    'player:play-with-fade',
    async (_e, targetVolume: number, durationMs: number, requestId?: number) => {
      const output = getOutputHost();
      if (output?.ownsTransport) return output.play();
      if (output?.airplayActive) await output.resumeAirplay();
      await ref.current?.playWithFade(targetVolume, durationMs, requestId);
      if (output?.airplayActive) output.probeAirplayPlayback('淡入播放开始');
    },
  );

  ipcRegistry.registerHandler('player:get-state', getPlaybackState);

  ipcRegistry.registerHandler('player:available', () => {
    return ref.current?.available ?? false;
  });

  ipcRegistry.registerHandler('player:restart', async () => {
    sessionRevision++;
    sessions.clear();
    const instance = await restartPlayer();
    ref.current = instance;
    return !!instance;
  });

  ipcRegistry.registerHandler(
    'player:set-pause-on-device-disconnect',
    async (_e, enabled: boolean) => {
      await ref.current?.setPauseOnDeviceDisconnect(Boolean(enabled));
    },
  );

  ipcRegistry.registerHandler('player:set-media-title', async () => {
    // Native media session metadata is handled by media controls.
  });

  ipcRegistry.registerHandler('player:set-loop-file', async (_e, loop: boolean) => {
    await ref.current?.setLoopFile(loop);
  });

  ipcRegistry.registerHandler('player:set-stall-timeout', (_e, seconds: number) => {
    ref.current?.setStallTimeout(Number(seconds) || 0);
  });

  ipcRegistry.registerHandler(
    'player:set-transition-settings',
    (_e, options: { mode?: string; fadeSecs?: number; matchTempo?: boolean } | undefined) => {
      // mode 来自渲染进程，必须收敛到已知枚举后再透传 native，
      // 避免任意字符串进入原生过渡逻辑。fadeSecs 由 controller 侧夹取。
      const mode = TRANSITION_MODES.includes(options?.mode as PlayerTransitionMode)
        ? (options?.mode as PlayerTransitionMode)
        : undefined;
      return (
        ref.current?.setTransitionSettings({
          mode,
          fadeSecs: options?.fadeSecs,
          matchTempo: options?.matchTempo,
        }) ?? null
      );
    },
  );

  ipcRegistry.registerHandler(
    'player:get-transition-settings',
    () => ref.current?.getTransitionSettings() ?? null,
  );

  ipcRegistry.registerHandler(
    'player:get-transition-diagnostics',
    () => ref.current?.getTransitionDiagnostics() ?? null,
  );
}
