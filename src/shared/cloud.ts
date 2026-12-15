// 云盘上传相关的 IPC 类型定义（主进程选择文件/扫描/读取分片 → 渲染进程上传）

import { LOCAL_AUDIO_EXTENSIONS } from './localMusic';

export type CloudPickMode = 'file' | 'folder';

export interface CloudPickFilesResult {
  canceled: boolean;
  /** 原生对话框选中的本地路径；文件夹模式为目录路径 */
  paths: string[];
}

/** 扫描阶段只可能产出待上传行或失败行 */
export type CloudUploadScanState = 'pending' | 'failed';

export interface CloudUploadScanFile {
  /** 规范化后的绝对路径（canonicalPath） */
  path: string;
  /** 文件名（含扩展名） */
  name: string;
  /** 标签歌名；缺失时回退为文件名去扩展名 */
  title: string;
  artist: string;
  album: string;
  /** 小写扩展名（不含点号） */
  ext: string;
  /** 文件大小（字节） */
  size: number;
  /** 最后修改时间（毫秒，整数） */
  modified: number;
  /** 标签时长（毫秒，缺失为 0） */
  duration: number;
  /** 文件内容 MD5（小写 hex）；失败行为空 */
  hash: string;
  state: CloudUploadScanState;
  error: string;
}

export interface CloudUploadScanResult {
  canceled: boolean;
  files: CloudUploadScanFile[];
  /** 文件夹内音频文件数量超过扫描上限被截断 */
  truncated: boolean;
}

export interface CloudUploadFileSnapshot {
  path: string;
  size: number;
  modified: number;
}

export interface CloudUploadReadPartResult {
  ok: boolean;
  /** 分片内容的 base64 编码（ok 为 true 时存在） */
  data?: string;
  error?: string;
}

export interface CloudUploadCheckFileResult {
  ok: boolean;
}

/** 云盘上传单文件大小上限（100MB，与分片上限 100 × 1MiB 一致） */
export const CLOUD_UPLOAD_MAX_SIZE = 100 * 1024 * 1024;
export const CLOUD_UPLOAD_MAX_PARTS = 100;
/** 单个上传分片大小（1MiB） */
export const CLOUD_UPLOAD_PART_SIZE = 1024 * 1024;

const CLOUD_UPLOAD_EXCLUDED_LOCAL_EXTENSIONS = new Set(['alac', 'webm', 'wv']);
const CLOUD_UPLOAD_EXTRA_EXTENSIONS = ['amr'];

/** 云盘上传支持的音频扩展名：基于本地播放格式派生，排除云盘业务暂不接收的格式。 */
export const CLOUD_UPLOAD_EXTENSIONS = [
  ...LOCAL_AUDIO_EXTENSIONS.filter(
    (extension) => !CLOUD_UPLOAD_EXCLUDED_LOCAL_EXTENSIONS.has(extension),
  ),
  ...CLOUD_UPLOAD_EXTRA_EXTENSIONS,
];
