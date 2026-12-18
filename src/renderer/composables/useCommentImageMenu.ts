import { ref } from 'vue';
import type { CommentImage } from '@/models/comment';
import { useToastStore } from '@/stores/toast';

const MAX_RENDERER_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_COPY_IMAGE_SIDE = 8192;
const MAX_COPY_IMAGE_PIXELS = 16 * 1024 * 1024;

/** 渲染层兜底：通过 CORS 抓图并转成 PNG dataURL，交给已有的剪贴板通道。 */
const copyImageViaRenderer = async (url: string): Promise<boolean> => {
  const copy = window.electron?.share?.copyImageToClipboard;
  if (!copy || typeof fetch !== 'function' || typeof createImageBitmap !== 'function') return false;
  try {
    const response = await fetch(url, { credentials: 'omit' });
    if (!response.ok) return false;
    const blob = await response.blob();
    if (!blob.size || blob.size > MAX_RENDERER_IMAGE_BYTES) return false;
    if (blob.type && !blob.type.startsWith('image/')) return false;
    const bitmap = await createImageBitmap(blob);
    try {
      const width = bitmap.width;
      const height = bitmap.height;
      if (!width || !height) return false;
      const scale = Math.min(
        1,
        MAX_COPY_IMAGE_SIDE / width,
        MAX_COPY_IMAGE_SIDE / height,
        Math.sqrt(MAX_COPY_IMAGE_PIXELS / (width * height)),
      );
      const targetWidth = Math.max(1, Math.round(width * scale));
      const targetHeight = Math.max(1, Math.round(height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = targetWidth;
      canvas.height = targetHeight;
      const context = canvas.getContext('2d');
      if (!context) return false;
      context.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
      const dataUrl = canvas.toDataURL('image/png');
      if (
        !dataUrl.startsWith('data:image/png;base64,') ||
        dataUrl.length > MAX_RENDERER_IMAGE_BYTES
      ) {
        return false;
      }
      return await copy(dataUrl);
    } finally {
      bitmap.close();
    }
  } catch {
    return false;
  }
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

const blobToDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(blob);
  });

/** 复制「文字 + 图片」混合内容；HTML 中内嵌图片保证富文本粘贴时两者都在。 */
export const copyCommentTextAndImage = async (text: string, imageUrl: string): Promise<boolean> => {
  const value = text.trim();
  if (!value) return false;
  const bridge = window.electron?.share?.copyCommentContentToClipboard;
  if (bridge) {
    try {
      if (await bridge({ text: value, imageUrl })) return true;
    } catch {
      // 主进程不可用时继续尝试 Web Clipboard
    }
  }
  if (
    typeof ClipboardItem === 'undefined' ||
    typeof navigator === 'undefined' ||
    !navigator.clipboard?.write ||
    typeof fetch !== 'function'
  ) {
    return false;
  }
  try {
    const response = await fetch(imageUrl, { credentials: 'omit' });
    if (!response.ok) return false;
    const blob = await response.blob();
    if (!blob.size || blob.size > MAX_RENDERER_IMAGE_BYTES) return false;
    if (blob.type && !blob.type.startsWith('image/')) return false;
    const dataUrl = await blobToDataUrl(blob);
    if (!dataUrl.startsWith('data:image/')) return false;
    const html = `<div style="white-space:pre-wrap">${escapeClipboardHtml(value).replace(/\n/g, '<br>')}</div><div><img src="${dataUrl}" alt="评论图片" /></div>`;
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/plain': new Blob([value], { type: 'text/plain' }),
        'text/html': new Blob([html], { type: 'text/html' }),
      }),
    ]);
    return true;
  } catch {
    return false;
  }
};

/** 复制评论图片：优先主进程抓图，失败后回落到渲染层 CORS 抓图。 */
export const copyCommentImage = async (url: string): Promise<boolean> => {
  const bridge = window.electron?.share;
  if (bridge?.copyImageUrlToClipboard) {
    try {
      if (await bridge.copyImageUrlToClipboard(url)) return true;
    } catch {
      // 主进程抓取失败时继续走渲染层兜底
    }
  }
  return copyImageViaRenderer(url);
};

/**
 * 评论图片的右键菜单与复制动作。
 * 复制优先由主进程抓取并写入系统剪贴板；主进程抓取不可用时回退到渲染层 CORS 抓图。
 */
export function useCommentImageMenu(getImage: () => CommentImage | null | undefined) {
  const toastStore = useToastStore();
  const menuOpen = ref(false);
  const menuX = ref(0);
  const menuY = ref(0);

  const openMenu = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    menuX.value = event.clientX;
    menuY.value = event.clientY;
    menuOpen.value = true;
  };
  const closeMenu = () => {
    menuOpen.value = false;
  };

  const copyImage = async () => {
    const image = getImage();
    closeMenu();
    if (!image?.url) return;
    if (await copyCommentImage(image.url)) {
      toastStore.actionSucceeded('复制图片');
      return;
    }
    toastStore.actionFailed('复制图片');
  };

  const copyImageAddress = async () => {
    const image = getImage();
    closeMenu();
    if (!image?.url) return;
    const copy = window.electron?.share?.copy;
    if (!copy) {
      toastStore.actionFailed('复制图片地址');
      return;
    }
    try {
      const ok = await copy(image.url);
      if (ok) toastStore.success('图片地址已复制');
      else toastStore.actionFailed('复制图片地址');
    } catch {
      toastStore.actionFailed('复制图片地址');
    }
  };

  return {
    menuOpen,
    menuX,
    menuY,
    openMenu,
    closeMenu,
    copyImage,
    copyImageAddress,
  };
}
