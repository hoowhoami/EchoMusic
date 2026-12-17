import { ipcRegistry } from './registry';
import { getDeviceIdentity, handleApiRequest, isApiServerReady, initApiServer } from '../server';
import type { IpcMainInvokeEvent } from 'electron';

interface PendingRequest {
  controller: AbortController;
  canceled: boolean;
}

/** 按发送方与请求 ID 索引在途 API 请求，供 api:cancel 中止 */
const pendingRequests = new WeakMap<object, Map<string, PendingRequest>>();

const pendingMapFor = (sender: object): Map<string, PendingRequest> => {
  let map = pendingRequests.get(sender);
  if (!map) {
    map = new Map();
    pendingRequests.set(sender, map);
  }
  return map;
};

export const registerApiServerHandlers = () => {
  ipcRegistry.registerHandler('api:request', async (event: IpcMainInvokeEvent, request) => {
    const requestId =
      request && typeof request.requestId === 'string' && request.requestId
        ? request.requestId
        : '';
    if (!requestId) {
      return handleApiRequest(request);
    }
    const map = pendingMapFor(event.sender);
    let entry = map.get(requestId);
    if (!entry) {
      entry = { controller: new AbortController(), canceled: false };
      map.set(requestId, entry);
    }
    // 取消信号可能先于请求到达（极短时间内的取消），到达时立即中止
    if (entry.canceled) entry.controller.abort();
    try {
      return await handleApiRequest(request, { signal: entry.controller.signal });
    } finally {
      if (map.get(requestId) === entry) map.delete(requestId);
    }
  });

  ipcRegistry.registerHandler('api:cancel', (event: IpcMainInvokeEvent, requestId: unknown) => {
    if (typeof requestId !== 'string' || !requestId) return { ok: false };
    const map = pendingMapFor(event.sender);
    const existing = map.get(requestId);
    if (existing) {
      existing.canceled = true;
      existing.controller.abort();
      return { ok: true };
    }
    // 请求尚未进入主进程：登记取消墓碑，等待 api:request 到达时立刻中止
    map.set(requestId, { controller: new AbortController(), canceled: true });
    const timer = setTimeout(() => {
      const current = map.get(requestId);
      if (current && current.canceled) map.delete(requestId);
    }, 30000);
    (timer as { unref?: () => void }).unref?.();
    return { ok: true };
  });

  ipcRegistry.registerHandler('api-server:status', () => {
    return {
      state: isApiServerReady() ? 'ready' : 'idle',
      updatedAt: Date.now(),
    };
  });

  ipcRegistry.registerHandler('device:identity', () => {
    return getDeviceIdentity();
  });

  ipcRegistry.registerHandler('api-server:start', async () => {
    try {
      await initApiServer();
      return { success: true };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });
};
