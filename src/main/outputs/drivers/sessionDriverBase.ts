/**
 * 协议会话驱动公共基类：为三个驱动提供统一生命周期钩子的默认空实现与能力默认值，
 * 使 OutputHost 可通过统一接口遍历驱动而不依赖具体类。
 */
import type {
  OutputCapability,
  OutputInitialMedia,
  OutputTargetEntry,
} from '../../../shared/playbackOutput';
import type { RouteMode, SessionDriverContext, SessionProtocolDriver } from './types';

export abstract class SessionDriverBase implements SessionProtocolDriver {
  constructor(protected readonly ctx: SessionDriverContext) {}

  abstract readonly protocol: RouteMode;
  abstract stopTimers(): void;
  abstract stopSession(): Promise<void>;

  get scanningActive(): boolean {
    return false;
  }

  get actualFormat(): string | null {
    return null;
  }

  get seekCapability(): OutputCapability['seek'] {
    return 'by-time';
  }

  get relayedSupported(): boolean {
    return false;
  }

  targetEntries(): OutputTargetEntry[] {
    return [];
  }

  async connectTarget(
    targetId: string,
    options: { pin?: string; initialMedia?: OutputInitialMedia },
  ): Promise<{ ok: boolean; error?: string } | null> {
    void targetId;
    void options;
    return null;
  }

  async pollOnce(): Promise<void> {}

  onPublished(): void {}

  async onLoseLink(): Promise<void> {}

  onShutdown(): void {}

  diagnosticsOnEmptyScan(requester: RouteMode): string | null {
    void requester;
    return null;
  }
}
