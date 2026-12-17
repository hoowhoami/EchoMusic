// 云盘上传专用请求通道：直接走主进程 IPC，不经过全局 request.ts 的验证码自动重放，
// 支持通过 requestId 中途取消，并把接口错误体（kind/code/message/...）原样交给上传状态机。
import type { CloudApiFailureLike } from '@/utils/cloudUploadMatching';
import { buildAuthHeader } from '@/utils/request';

export type CloudUploadRawResult =
  { ok: true; body: any } | { ok: false; error: CloudApiFailureLike };

let requestSequence = 0;

export const createCloudRequestId = (): string => {
  requestSequence += 1;
  return `cloud-upload-${Date.now().toString(36)}-${requestSequence}`;
};

export const cancelCloudRequest = (requestId: string): void => {
  void window.electron.api.cancel(requestId).catch(() => undefined);
};

const cloudAuthHeaders = (): Record<string, string> => {
  const auth = buildAuthHeader(false, false);
  return auth ? { Authorization: auth } : {};
};

const requestUploadEndpoint = async (
  url: string,
  params: Record<string, unknown>,
  requestId: string,
): Promise<CloudUploadRawResult> => {
  let response: { status: number; body: any };
  try {
    response = await window.electron.api.request({
      method: 'POST',
      url,
      params,
      headers: cloudAuthHeaders(),
      requestId,
    });
  } catch {
    return { ok: false, error: { kind: 'transport', message: '网络请求失败' } };
  }
  if (response.status === 200) return { ok: true, body: response.body };
  const body = response.body;
  if (body && typeof body === 'object' && typeof (body as { kind?: unknown }).kind === 'string') {
    return { ok: false, error: body as CloudApiFailureLike };
  }
  return { ok: false, error: { kind: 'decode', message: '无法解码接口返回的数据' } };
};

/** 上传前歌曲搜索（对齐 Next search song 接口，页大小 3 / 30） */
export const searchCloudUploadSongs = (
  keyword: string,
  pageSize: number,
  requestId: string,
): Promise<CloudUploadRawResult> =>
  requestUploadEndpoint('/user/cloud/search', { keyword, page: 1, page_size: pageSize }, requestId);

/** 上传前 hash 曲库匹配（对齐 Next user_cloud_match） */
export const matchCloudUploadHash = (
  hash: string,
  requestId: string,
): Promise<CloudUploadRawResult> => requestUploadEndpoint('/user/cloud/match', { hash }, requestId);

/** 上传五阶段之一（auth / initiate / part / complete / add） */
export const requestCloudUploadStage = (
  params: Record<string, unknown>,
  requestId: string,
): Promise<CloudUploadRawResult> => requestUploadEndpoint('/user/cloud/upload', params, requestId);

/**
 * 云盘上传触发安全验证时的校验接口调用器（供 requestKugouVerification 使用）。
 * 行为对齐 request.ts：HTTP 失败时抛出带 response 的错误，成功时返回响应体。
 */
export const requestCloudUploadVerificationApi = async (
  url: string,
  params: Record<string, string | number>,
): Promise<any> => {
  const response = await window.electron.api.request({
    method: 'GET',
    url,
    params,
    headers: cloudAuthHeaders(),
  });
  if (response.status >= 400) {
    const error = new Error(`API Error: ${response.status}`) as Error & { response?: unknown };
    error.response = response;
    throw error;
  }
  return response.body;
};
