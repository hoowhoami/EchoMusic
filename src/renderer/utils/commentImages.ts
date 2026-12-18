import type { CommentImageUpload } from '@/models/comment';

/** 单条评论最多可选择 9 张图片 */
export const COMMENT_IMAGE_MAX_COUNT = 9;
/** 单张图片最终上传大小上限（与服务端校验保持一致） */
export const COMMENT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** 原始文件大小上限，超过后仍会尝试压缩 */
export const COMMENT_IMAGE_MAX_SOURCE_BYTES = 15 * 1024 * 1024;
const COMMENT_IMAGE_MAX_DIMENSION = 2048;

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export interface CommentImageDraft {
  id: string;
  /** 输入框预览地址（与 dataUrl 一致，避免额外释放 object URL） */
  previewUrl: string;
  /** 上传接口使用的 dataURL */
  dataUrl: string;
  width: number;
  height: number;
  ext: 'jpg' | 'png' | 'webp';
  mime: string;
  /** 已上传成功的结果缓存，发送失败重试时无需重复上传 */
  remote?: CommentImageUpload;
}

let imageSequence = 0;

const decodeImageSource = async (file: File): Promise<ImageBitmap | HTMLImageElement> => {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      // 个别格式 createImageBitmap 不支持，回退到 Image 解码
    }
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('无法解析该图片'));
    };
    image.src = url;
  });
};

const dataUrlBytes = (dataUrl: string, mime: string) => {
  const prefix = `data:${mime};base64,`;
  if (!dataUrl.startsWith(prefix)) return 0;
  const base64 = dataUrl.slice(prefix.length);
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
};

const encodeImage = (
  source: ImageBitmap | HTMLImageElement,
  width: number,
  height: number,
  sourceMime: string,
) => {
  const scale = Math.min(1, COMMENT_IMAGE_MAX_DIMENSION / Math.max(width, height));
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('图片处理失败');

  // 只复制解码后的像素，不传递原文件中的 EXIF、XMP 等元数据。
  // PNG 和 WebP 可能含透明像素，不能统一铺白再转 JPEG。
  context.drawImage(source, 0, 0, targetWidth, targetHeight);
  const formats =
    sourceMime === 'image/jpeg'
      ? [{ ext: 'jpg', mime: 'image/jpeg' } as const]
      : [
          { ext: 'png', mime: 'image/png' } as const,
          { ext: 'webp', mime: 'image/webp' } as const,
        ];
  for (const { ext, mime } of formats) {
    for (const quality of ext === 'png' ? [undefined] : [0.9, 0.75, 0.6, 0.45]) {
      const dataUrl = canvas.toDataURL(mime, quality);
      const bytes = dataUrlBytes(dataUrl, mime);
      if (bytes > 0 && bytes <= COMMENT_IMAGE_MAX_BYTES) {
        return { dataUrl, width: targetWidth, height: targetHeight, ext, mime };
      }
    }
  }
  throw new Error('图片处理失败，请更换较小的图片');
};

/** 读取、校验并压缩本地图片为评论上传草稿 */
export async function prepareCommentImage(file: File): Promise<CommentImageDraft> {
  const mime = file.type === 'image/jpg' ? 'image/jpeg' : file.type;
  if (!ALLOWED_MIME_TYPES.has(mime)) {
    throw new Error('仅支持 JPG、PNG、WebP 图片');
  }
  if (!file.size) throw new Error('图片文件为空');
  if (file.size > COMMENT_IMAGE_MAX_SOURCE_BYTES) {
    throw new Error('图片不能超过 15MB');
  }
  const source = await decodeImageSource(file);
  const width = Number(source.width);
  const height = Number(source.height);
  if (!width || !height) {
    if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) source.close();
    throw new Error('无法解析该图片');
  }
  try {
    const encoded = encodeImage(source, width, height, mime);
    return {
      id: `comment-image-${Date.now().toString(36)}-${++imageSequence}`,
      previewUrl: encoded.dataUrl,
      ...encoded,
    };
  } finally {
    if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) source.close();
  }
}
