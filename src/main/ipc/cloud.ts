import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import type { OpenDialogOptions, WebContents } from 'electron';
import { ipcRegistry } from './registry';
import { showOpenDialogSafely } from './dialogHost';
import log from '../logger';
import type {
  CloudPickFilesResult,
  CloudUploadCheckFileResult,
  CloudUploadFileSnapshot,
  CloudUploadReadPartResult,
  CloudUploadScanFile,
  CloudUploadScanResult,
} from '../../shared/cloud';
import {
  CLOUD_UPLOAD_EXTENSIONS,
  CLOUD_UPLOAD_MAX_PARTS,
  CLOUD_UPLOAD_MAX_SIZE,
  CLOUD_UPLOAD_PART_SIZE,
} from '../../shared/cloud';
import { readAudioMetadata } from '../media/audioMetadata';

const UPLOAD_EXTENSION_SET = new Set(CLOUD_UPLOAD_EXTENSIONS.map((ext) => ext.toLowerCase()));
const SCAN_FILE_LIMIT = 10000;
const HASH_CHUNK_SIZE = 512 * 1024;

/** 当前进行中的扫描任务：取消标志供 cloud:cancel-upload-scan 置位 */
interface ScanState {
  jobId: string;
  canceled: boolean;
}
const scanStates = new WeakMap<WebContents, ScanState>();

/** 单个 WebContents 本次上传选择的白名单 */
interface UploadSelection {
  /** 原生对话框选中的规范路径（文件模式为文件、文件夹模式为目录），仅用于校验扫描请求 */
  selected: Set<string>;
  /** 扫描产出的规范音频文件路径，read-upload-part / check-upload-file 只允许读取这些文件 */
  files: Set<string>;
  /** 每次选择或扫描递增，异步流程据此判断选择是否已过期 */
  generation: number;
}
const uploadSelections = new WeakMap<WebContents, UploadSelection>();

const getUploadSelection = (webContents: WebContents): UploadSelection | null => {
  if (webContents.isDestroyed()) return null;
  let selection = uploadSelections.get(webContents);
  if (!selection) {
    const created: UploadSelection = { selected: new Set(), files: new Set(), generation: 0 };
    selection = created;
    uploadSelections.set(webContents, created);
    if (typeof webContents.once === 'function') {
      webContents.once('destroyed', () => {
        created.selected.clear();
        created.files.clear();
        uploadSelections.delete(webContents);
      });
    }
  }
  return selection;
};

const isSenderAlive = (sender: WebContents | undefined): sender is WebContents =>
  Boolean(sender) && typeof sender!.isDestroyed === 'function' && !sender!.isDestroyed();

/**
 * 校验路径属于本次上传选择扫描出的文件，并返回 realpath 规范路径；
 * 不在白名单内或无法解析时返回 null。
 */
const resolveAllowedUploadPath = async (
  sender: WebContents | undefined,
  rawPath: string,
): Promise<string | null> => {
  if (!isSenderAlive(sender) || !rawPath) return null;
  const selection = uploadSelections.get(sender);
  if (!selection || selection.files.size === 0) return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  try {
    const resolved = await fs.realpath(trimmed);
    return selection.files.has(resolved) ? resolved : null;
  } catch {
    // 文件已删除或无法访问时仍以白名单中的规范路径为准，交由后续读取返回“无法读取上传文件”
    return selection.files.has(trimmed) ? trimmed : null;
  }
};

const isSupportedExtension = (filePath: string): boolean => {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return UPLOAD_EXTENSION_SET.has(ext);
};

const showPickDialog = (
  mode: 'file' | 'folder',
  multi: boolean,
): Promise<Electron.OpenDialogReturnValue> => {
  const options: OpenDialogOptions =
    mode === 'folder'
      ? {
          title: '选择上传的音乐文件夹',
          properties: ['openDirectory'],
        }
      : {
          title: multi ? '选择上传的音频' : '选择匹配上传的音频',
          properties: multi ? ['openFile', 'multiSelections'] : ['openFile'],
          filters: [{ name: '音频文件', extensions: [...CLOUD_UPLOAD_EXTENSIONS] }],
        };
  return showOpenDialogSafely(options);
};

/**
 * 收集待扫描的音频文件（对齐 Next QDirIterator 规则）：
 * - 文件模式逐个检查规范路径、扩展名与去重
 * - 文件夹模式递归子目录，跳过隐藏项与符号链接目录，最多收集 10000 个
 */
const collectScanPaths = async (
  urls: string[],
  folder: boolean,
  canceled: () => boolean,
): Promise<{ paths: string[]; truncated: boolean }> => {
  const paths: string[] = [];
  const seen = new Set<string>();
  let truncated = false;

  const collect = async (filePath: string): Promise<void> => {
    if (!isSupportedExtension(filePath)) return;
    let canonical = '';
    try {
      canonical = await fs.realpath(filePath);
    } catch {
      return;
    }
    if (!canonical || seen.has(canonical)) return;
    seen.add(canonical);
    paths.push(canonical);
  };

  if (folder) {
    const root = urls[0];
    const stack: string[] = [root];
    let limitHit = false;
    while (stack.length > 0 && !canceled() && !limitHit) {
      const directory = stack.pop()!;
      let entries: Array<{
        name: string;
        isDirectory: () => boolean;
        isFile: () => boolean;
        isSymbolicLink: () => boolean;
      }>;
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (canceled()) break;
        // Qt QDir::Files 默认不包含隐藏项
        if (entry.name.startsWith('.')) continue;
        if (paths.length >= SCAN_FILE_LIMIT) {
          limitHit = true;
          break;
        }
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          stack.push(fullPath);
          continue;
        }
        if (entry.isSymbolicLink()) {
          // 不跟随目录符号链接；指向文件的符号链接按文件处理
          try {
            const stats = await fs.stat(fullPath);
            if (!stats.isFile()) continue;
          } catch {
            continue;
          }
        } else if (!entry.isFile()) {
          continue;
        }
        await collect(fullPath);
      }
    }
    if (limitHit && !canceled()) truncated = true;
  } else {
    for (const url of urls) {
      if (canceled()) break;
      await collect(url);
    }
  }

  return { paths, truncated };
};

/** 读取并校验单个文件：失败行保留在结果里，扫描被取消时返回 null */
const scanUploadFile = async (
  filePath: string,
  canceled: () => boolean,
): Promise<CloudUploadScanFile | null> => {
  const name = path.basename(filePath);
  const ext = path.extname(name).slice(1).toLowerCase();
  const baseName = ext ? name.slice(0, -(ext.length + 1)) : name;
  let stats: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stats = await fs.stat(filePath);
  } catch {
    return {
      path: filePath,
      name,
      title: baseName.trim(),
      artist: '',
      album: '',
      ext,
      size: 0,
      modified: 0,
      duration: 0,
      hash: '',
      state: 'failed',
      error: '无法读取文件',
    };
  }
  const row: CloudUploadScanFile = {
    path: filePath,
    name,
    title: baseName.trim(),
    artist: '',
    album: '',
    ext,
    size: stats.size,
    modified: Math.trunc(stats.mtimeMs),
    duration: 0,
    hash: '',
    state: 'pending',
    error: '',
  };
  if (row.size <= 0 || row.size > CLOUD_UPLOAD_MAX_SIZE) {
    row.state = 'failed';
    row.error = '文件为空或超过 100 MB';
    return row;
  }

  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(filePath, 'r');
  } catch {
    row.state = 'failed';
    row.error = '无法读取文件';
    return row;
  }

  let readFailed = false;
  const digest = crypto.createHash('md5');
  try {
    const chunk = Buffer.alloc(HASH_CHUNK_SIZE);
    let position = 0;
    while (position < row.size) {
      if (canceled()) return null;
      const length = Math.min(HASH_CHUNK_SIZE, row.size - position);
      let bytesRead = 0;
      try {
        const result = await handle.read(chunk, 0, length, position);
        bytesRead = result.bytesRead;
      } catch {
        readFailed = true;
        break;
      }
      if (bytesRead <= 0) break;
      digest.update(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await handle.close().catch(() => {});
  }
  if (canceled()) return null;

  // 对齐 Next 扫描线程：元数据解析后再做一次文件大小/修改时间校验
  let metadata: Awaited<ReturnType<typeof readAudioMetadata>> | undefined;
  try {
    metadata = await readAudioMetadata(filePath);
  } catch {
    metadata = undefined;
  }
  if (canceled()) return null;

  let after: Awaited<ReturnType<typeof fs.stat>> | null = null;
  try {
    after = await fs.stat(filePath);
  } catch {
    after = null;
  }
  if (
    readFailed ||
    !after ||
    after.size !== row.size ||
    Math.trunc(after.mtimeMs) !== row.modified
  ) {
    row.state = 'failed';
    row.error = '文件读取失败或读取期间发生变化';
    return row;
  }

  row.hash = digest.digest('hex');

  const tagTitle = String(metadata?.title ?? '').trim();
  const tagArtist = String(metadata?.artist ?? '').trim();
  if (tagTitle) row.title = tagTitle;
  row.artist = tagArtist;
  row.album = String(metadata?.album ?? '');
  const durationSeconds = Number(metadata?.duration ?? 0);
  row.duration =
    Number.isFinite(durationSeconds) && durationSeconds > 0
      ? Math.round(durationSeconds * 1000)
      : 0;
  // 没有标签歌名与歌手时，才尝试从文件名按 "歌手 - 歌名" 拆分
  if (!row.artist && !tagTitle) {
    const split = row.title.indexOf(' - ');
    if (split > 0 && split < row.title.length - 3) {
      row.artist = row.title.slice(0, split).trim();
      row.title = row.title.slice(split + 3).trim();
    }
  }
  return row;
};

/** 读取同时校验文件句柄与路径均未变化（对齐 QFileInfo 双检查） */
const isFileUnchanged = async (
  handle: Awaited<ReturnType<typeof fs.open>>,
  filePath: string,
  snapshot: CloudUploadFileSnapshot,
): Promise<boolean> => {
  try {
    const opened = await handle.stat();
    const current = await fs.stat(filePath);
    return (
      opened.isFile() &&
      current.isFile() &&
      opened.size === snapshot.size &&
      current.size === snapshot.size &&
      Math.trunc(opened.mtimeMs) === snapshot.modified &&
      Math.trunc(current.mtimeMs) === snapshot.modified
    );
  } catch {
    return false;
  }
};

const readUploadPart = async (
  sender: WebContents | undefined,
  request: Partial<CloudUploadFileSnapshot> & { part?: number },
): Promise<CloudUploadReadPartResult> => {
  const requestedPath = String(request?.path ?? '');
  const filePath = await resolveAllowedUploadPath(sender, requestedPath);
  if (!filePath) return { ok: false, error: '文件不在本次上传选择范围内' };
  const size = Number(request?.size);
  const modified = Number(request?.modified);
  const part = Number(request?.part);
  if (
    !Number.isInteger(part) ||
    part < 1 ||
    part > CLOUD_UPLOAD_MAX_PARTS ||
    !Number.isFinite(size) ||
    size <= 0 ||
    size > CLOUD_UPLOAD_MAX_PARTS * CLOUD_UPLOAD_PART_SIZE
  ) {
    return { ok: false, error: '上传文件大小或分片无效' };
  }
  const snapshot: CloudUploadFileSnapshot = { path: filePath, size, modified };
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(filePath, 'r');
  } catch {
    return { ok: false, error: '无法读取上传文件' };
  }
  try {
    if (!(await isFileUnchanged(handle, filePath, snapshot))) {
      return { ok: false, error: '上传文件已变化，请重新选择' };
    }
    const offset = (part - 1) * CLOUD_UPLOAD_PART_SIZE;
    if (offset >= size) return { ok: false, error: '无效的上传分片' };
    const expected = Math.min(CLOUD_UPLOAD_PART_SIZE, size - offset);
    const data = Buffer.alloc(expected);
    let read = 0;
    while (read < expected) {
      const result = await handle.read(data, read, expected - read, offset + read);
      if (result.bytesRead <= 0) break;
      read += result.bytesRead;
    }
    if (read !== expected || !(await isFileUnchanged(handle, filePath, snapshot))) {
      return { ok: false, error: '上传文件已变化或读取失败，请重新选择' };
    }
    return { ok: true, data: data.toString('base64') };
  } catch {
    return { ok: false, error: '无法读取上传文件' };
  } finally {
    await handle.close().catch(() => {});
  }
};

export const registerCloudHandlers = () => {
  ipcRegistry.registerHandler(
    'cloud:pick-upload-files',
    async (event, mode: 'file' | 'folder', multi = true): Promise<CloudPickFilesResult> => {
      if (mode !== 'file' && mode !== 'folder') return { canceled: true, paths: [] };
      const sender = event.sender;
      if (!isSenderAlive(sender)) return { canceled: true, paths: [] };
      const selection = getUploadSelection(sender);
      const canceledResult = (): CloudPickFilesResult => ({ canceled: true, paths: [] });
      if (!selection) return canceledResult();
      const generation = ++selection.generation;
      selection.selected = new Set();
      selection.files.clear();
      const isCurrent = () =>
        !sender.isDestroyed() &&
        uploadSelections.get(sender) === selection &&
        selection.generation === generation;
      let result: Electron.OpenDialogReturnValue;
      try {
        result = await showPickDialog(mode, multi !== false);
      } catch (error) {
        log.debug('[CloudUpload] 打开文件对话框失败:', { error });
        if (!isCurrent()) return canceledResult();
        throw error;
      }
      if (!isCurrent()) return canceledResult();
      if (result.canceled || result.filePaths.length === 0) return canceledResult();
      // 记录本次选择的规范路径；后续 scan-upload-files 只接受这些路径
      const selected = new Set<string>();
      for (const filePath of result.filePaths) {
        try {
          selected.add(await fs.realpath(filePath));
        } catch {
          // 无法解析的路径不进入白名单，扫描时会被拒绝
        }
      }
      if (!isCurrent()) return canceledResult();
      selection.selected = selected;
      return { canceled: false, paths: result.filePaths };
    },
  );

  ipcRegistry.registerHandler(
    'cloud:scan-upload-files',
    async (
      event,
      pathsArg: string[],
      folderArg: boolean,
      manualArg: boolean,
      jobIdArg: string,
    ): Promise<CloudUploadScanResult> => {
      const urls = Array.isArray(pathsArg)
        ? pathsArg.filter((value): value is string => typeof value === 'string' && value.length > 0)
        : [];
      const folder = folderArg === true;
      const manual = manualArg === true;
      const jobId = typeof jobIdArg === 'string' ? jobIdArg : '';
      const sender = event.sender;
      const canceledResult = (): CloudUploadScanResult => ({
        canceled: true,
        files: [],
        truncated: false,
      });
      if (!isSenderAlive(sender) || urls.length === 0) return canceledResult();

      const selection = getUploadSelection(sender);
      if (!selection) return canceledResult();
      const selectionGeneration = ++selection.generation;
      selection.files.clear();
      const selectionCurrent = () =>
        uploadSelections.get(sender) === selection && selection.generation === selectionGeneration;

      const state: ScanState = { jobId, canceled: false };
      scanStates.set(sender, state);
      const canceled = () => state.canceled || !isSenderAlive(sender);
      const cleanup = () => {
        if (scanStates.get(sender) === state) scanStates.delete(sender);
      };

      // 只接受本次文件选择中出现的规范路径，防止渲染进程凭空指定任意路径
      const verifiedUrls: string[] = [];
      for (const url of urls) {
        let resolved: string;
        try {
          resolved = await fs.realpath(url);
        } catch {
          cleanup();
          return canceledResult();
        }
        if (canceled()) {
          cleanup();
          return canceledResult();
        }
        if (!selection.selected.has(resolved)) {
          log.debug('[CloudUpload] 拒绝扫描未选择的路径:', { filePath: url });
          cleanup();
          return canceledResult();
        }
        verifiedUrls.push(resolved);
      }
      if (!selectionCurrent() || canceled()) {
        cleanup();
        return canceledResult();
      }

      const { paths, truncated } = await collectScanPaths(verifiedUrls, folder, canceled);
      if (canceled()) {
        cleanup();
        return canceledResult();
      }
      if (manual && paths.length > 1) paths.length = 1;

      const files: CloudUploadScanFile[] = [];
      for (const filePath of paths) {
        if (canceled()) {
          cleanup();
          return canceledResult();
        }
        try {
          const row = await scanUploadFile(filePath, canceled);
          if (row) files.push(row);
        } catch (error) {
          log.debug('[CloudUpload] 扫描文件失败:', { filePath, error });
        }
      }
      cleanup();
      if (canceled() || !selectionCurrent()) return canceledResult();
      // 扫描产出的规范文件路径即本次上传允许读取/校验的白名单
      selection.files = new Set(files.map((row) => row.path));
      return { canceled: false, files, truncated };
    },
  );

  ipcRegistry.registerHandler('cloud:cancel-upload-scan', (event, jobIdArg: string) => {
    const sender = event.sender;
    if (!isSenderAlive(sender)) return { ok: false };
    const state = scanStates.get(sender);
    const jobId = typeof jobIdArg === 'string' ? jobIdArg : '';
    if (!state || (jobId && state.jobId !== jobId)) return { ok: false };
    state.canceled = true;
    return { ok: true };
  });

  ipcRegistry.registerHandler(
    'cloud:read-upload-part',
    (event, request: Partial<CloudUploadFileSnapshot> & { part?: number }) =>
      readUploadPart(event.sender, request ?? {}),
  );

  ipcRegistry.registerHandler(
    'cloud:check-upload-file',
    async (
      event,
      request: Partial<CloudUploadFileSnapshot>,
    ): Promise<CloudUploadCheckFileResult> => {
      const filePath = await resolveAllowedUploadPath(event.sender, String(request?.path ?? ''));
      if (!filePath) return { ok: false };
      const size = Number(request?.size);
      const modified = Number(request?.modified);
      try {
        const stats = await fs.stat(filePath);
        return {
          ok: stats.size === size && Math.trunc(stats.mtimeMs) === modified,
        };
      } catch {
        return { ok: false };
      }
    },
  );
};
