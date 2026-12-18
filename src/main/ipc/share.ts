import { clipboard, nativeImage, net, screen, BrowserWindow, type NativeImage } from 'electron';
import type { ShareCaptureRect } from '../../shared/share';
import { ipcRegistry } from './registry';

const toFiniteNumber = (value: unknown) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
};

const normalizeCaptureRect = (rect: ShareCaptureRect | undefined) => {
  if (!rect || typeof rect !== 'object') return null;

  const x = toFiniteNumber(rect.x);
  const y = toFiniteNumber(rect.y);
  const width = toFiniteNumber(rect.width);
  const height = toFiniteNumber(rect.height);
  if (x === null || y === null || width === null || height === null) return null;
  if (width <= 0 || height <= 0) return null;

  return {
    x: Math.max(0, Math.floor(x)),
    y: Math.max(0, Math.floor(y)),
    width: Math.min(4096, Math.ceil(width)),
    height: Math.min(4096, Math.ceil(height)),
  };
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * 粘贴前回读校验：尺寸与压缩后的像素内容必须和刚写入的图完全一致。
 * 比较 toPNG() 而不是 toBitmap()，避免 16MP 图片每次校验各分配约 64MB 位图；
 * 期望图片的 PNG 只编码一次，重试与最终补读都复用同一份数据。
 */
const createImageMatcher = (expected: NativeImage) => {
  const expectedSize = expected.getSize();
  const expectedPng = expected.toPNG();
  return (written: NativeImage) => {
    const writtenSize = written.getSize();
    if (writtenSize.width !== expectedSize.width || writtenSize.height !== expectedSize.height) {
      return false;
    }
    return written.toPNG().equals(expectedPng);
  };
};

const CLIPBOARD_WRITE_ATTEMPTS = 4;
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
const MAX_IMAGE_DATA_URL_LENGTH = 32 * 1024 * 1024;
const MAX_REMOTE_IMAGE_BYTES = 32 * 1024 * 1024;
const REMOTE_IMAGE_TIMEOUT_MS = 15000;
const MAX_IMAGE_SIDE = 8192;
const MAX_IMAGE_PIXELS = 16 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 评论图片只允许从酷狗图片域名抓取，避免复制接口被当作任意网络请求通道。 */
const isAllowedImageHost = (hostname: string) => {
  const host = hostname.toLowerCase();
  return (
    host === 'kugou.com' ||
    host.endsWith('.kugou.com') ||
    host === 'kgimg.com' ||
    host.endsWith('.kgimg.com')
  );
};

const escapeClipboardHtml = (value: string) =>
  value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });

/** 抓取并解码远程评论图片；失败返回 null，不向渲染层抛异常。 */
const loadRemoteCommentImage = async (imageUrl: unknown): Promise<NativeImage | null> => {
  if (typeof imageUrl !== 'string' || imageUrl.length > 4096) return null;
  let parsed: URL;
  try {
    parsed = new URL(imageUrl);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    !isAllowedImageHost(parsed.hostname)
  ) {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REMOTE_IMAGE_TIMEOUT_MS);
  try {
    const response = await net.fetch(parsed.toString(), {
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!response.ok) return null;
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (contentType && !contentType.startsWith('image/') && !contentType.includes('octet-stream')) {
      return null;
    }
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_REMOTE_IMAGE_BYTES) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_REMOTE_IMAGE_BYTES) return null;
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) return null;
    const size = image.getSize();
    if (
      size.width <= 0 ||
      size.height <= 0 ||
      size.width > MAX_IMAGE_SIDE ||
      size.height > MAX_IMAGE_SIDE ||
      size.width * size.height > MAX_IMAGE_PIXELS
    ) {
      return null;
    }
    return image;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * 混合内容包含大段 HTML（内嵌图片 dataURL），复用图片写入的重试与回读策略：
 * 仅当纯文本与 HTML 都能回读一致时才认为写入成功。
 */
const writeClipboardMixedVerified = async (text: string, html: string) => {
  for (let attempt = 0; attempt < CLIPBOARD_WRITE_ATTEMPTS; attempt += 1) {
    try {
      clipboard.write({ text, html });
    } catch {
      // 与图片复制一致：写入失败继续重试
    }
    try {
      if (clipboard.readText() === text && clipboard.readHTML().includes('<img')) return true;
    } catch {
      // 剪贴板被占用时读取可能抛错，按本次未确认处理
    }
    if (attempt < CLIPBOARD_WRITE_ATTEMPTS - 1) {
      await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
    }
  }
  return false;
};

/**
 * Windows 上剪贴板被其它进程短暂占用时，clipboard.writeImage 会静默失败且不抛错。
 * 若直接返回成功，用户粘贴到的其实是上一次的旧图（听歌统计分享曾因此偶尔粘贴出
 * 整窗截图等无关内容）。这里写入后回读校验，必要时重试；确认失败才报错。
 */
const writeClipboardImageVerified = async (image: NativeImage) => {
  const matches = createImageMatcher(image);
  const matchesClipboard = () => {
    try {
      const written = clipboard.readImage();
      return !written.isEmpty() && matches(written);
    } catch {
      // 剪贴板被占用时读取也可能抛错，按本次未确认处理
      return false;
    }
  };

  for (let attempt = 0; attempt < CLIPBOARD_WRITE_ATTEMPTS; attempt += 1) {
    try {
      clipboard.writeImage(image);
    } catch {
      // 写入抛错与静默失败同样按本次失败处理
    }
    if (matchesClipboard()) return true;
    if (attempt < CLIPBOARD_WRITE_ATTEMPTS - 1) {
      await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
    }
  }

  // 最后一次重试后剪贴板可能刚被其它进程（如剪贴板管理器）短暂接管：
  // 只补一次回读，不再重复写入，避免把已成功的图误报成失败。
  await new Promise((resolve) => setTimeout(resolve, 120));
  return matchesClipboard();
};

export const registerShareHandlers = (getMainWindow: () => BrowserWindow | null) => {
  ipcRegistry.registerHandler('share:copy', (_event, text: string) => {
    clipboard.writeText(String(text ?? ''));
    return true;
  });
  ipcRegistry.registerHandler('share:read-clipboard', () => clipboard.readText());
  ipcRegistry.registerHandler(
    'share:copy-image-to-clipboard',
    async (event, dataUrl: unknown): Promise<boolean> => {
      // 该通道会解码大图并写系统剪贴板，只允许主窗口调用，避免子窗口/插件滥用。
      const mainWindow = getMainWindow();
      if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        event.sender.id !== mainWindow.webContents.id
      ) {
        return false;
      }
      if (
        typeof dataUrl !== 'string' ||
        dataUrl.length > MAX_IMAGE_DATA_URL_LENGTH ||
        !dataUrl.startsWith(PNG_DATA_URL_PREFIX)
      ) {
        return false;
      }

      try {
        const encoded = dataUrl.slice(PNG_DATA_URL_PREFIX.length);
        const png = Buffer.from(encoded, 'base64');
        // 回编码校验避免宽松的 base64 解码静默忽略非法字符或填充。
        if (!encoded || png.toString('base64') !== encoded) return false;
        if (
          png.length < 33 ||
          !png.subarray(0, 8).equals(PNG_SIGNATURE) ||
          png.readUInt32BE(8) !== 13 ||
          png.toString('utf8', 12, 16) !== 'IHDR'
        ) {
          return false;
        }

        // 原生解码前检查 PNG 头部尺寸，避免压缩后很小的超大图片占用过多内存。
        const width = png.readUInt32BE(16);
        const height = png.readUInt32BE(20);
        if (
          width <= 0 ||
          height <= 0 ||
          width > MAX_IMAGE_SIDE ||
          height > MAX_IMAGE_SIDE ||
          width * height > MAX_IMAGE_PIXELS
        ) {
          return false;
        }

        const image = nativeImage.createFromBuffer(png);
        if (image.isEmpty()) return false;
        const size = image.getSize();
        if (size.width !== width || size.height !== height) return false;
        return await writeClipboardImageVerified(image);
      } catch {
        // 解码或图像读取失败时不写入剪贴板，也不向调用方抛出异常。
        return false;
      }
    },
  );
  ipcRegistry.registerHandler(
    'share:copy-image-url-to-clipboard',
    async (event, imageUrl: unknown): Promise<boolean> => {
      const mainWindow = getMainWindow();
      if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        event.sender.id !== mainWindow.webContents.id
      ) {
        return false;
      }
      const image = await loadRemoteCommentImage(imageUrl);
      if (!image) return false;
      return await writeClipboardImageVerified(image);
    },
  );
  ipcRegistry.registerHandler(
    'share:copy-comment-content-to-clipboard',
    async (event, payload: unknown): Promise<boolean> => {
      const mainWindow = getMainWindow();
      if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        event.sender.id !== mainWindow.webContents.id
      ) {
        return false;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
      const record = payload as { text?: unknown; imageUrl?: unknown };
      const text = typeof record.text === 'string' ? record.text.trim() : '';
      if (!text || text.length > 1000) return false;
      const image = await loadRemoteCommentImage(record.imageUrl);
      if (!image) return false;
      const dataUrl = image.toDataURL();
      if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX) || dataUrl.length > MAX_IMAGE_DATA_URL_LENGTH) {
        return false;
      }
      const html = `<div style="white-space:pre-wrap">${escapeClipboardHtml(text).replace(/\n/g, '<br>')}</div><div><img src="${dataUrl}" alt="评论图片" /></div>`;
      return await writeClipboardMixedVerified(text, html);
    },
  );
  ipcRegistry.registerHandler(
    'share:capture-rect-to-clipboard',
    async (event, rect: ShareCaptureRect | undefined) => {
      const captureRect = normalizeCaptureRect(rect);
      if (!captureRect || event.sender.isDestroyed()) return false;

      // capturePage(rect) 的 rect 裁剪在混合 DPI / 窗口跨屏等环境下坐标语义不稳定
      // （听歌统计分享曾因此错位截到页面其他区域）；这里改为视口快照后，
      // 由自己按「CSS 坐标 × zoomFactor × 屏幕缩放」换算物理像素再裁剪。
      // 快照仅覆盖可视视口：调用方舞台需为 fixed 定位且矩形已钳制在视口内。
      const image = await event.sender.capturePage();
      if (image.isEmpty()) return false;

      const win = BrowserWindow.fromWebContents(event.sender);
      // sender 恒为窗口 webContents，此分支实际不可达；宁可失败也不按 1 倍缩放静默产出错位截图
      if (!win) return false;
      const scale =
        event.sender.getZoomFactor() * screen.getDisplayMatching(win.getBounds()).scaleFactor;
      const size = image.getSize();
      const x = clamp(Math.round(captureRect.x * scale), 0, size.width);
      const y = clamp(Math.round(captureRect.y * scale), 0, size.height);
      const width = clamp(Math.round(captureRect.width * scale), 0, size.width - x);
      const height = clamp(Math.round(captureRect.height * scale), 0, size.height - y);
      if (width <= 0 || height <= 0) return false;

      return writeClipboardImageVerified(image.crop({ x, y, width, height }));
    },
  );
};
