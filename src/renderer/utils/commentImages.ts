import type { CommentImageUpload } from '@/models/comment';

/** 单条评论最多可选择 9 张图片 */
export const COMMENT_IMAGE_MAX_COUNT = 9;
/** 单张图片最终上传大小上限（与服务端校验保持一致） */
export const COMMENT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** 原始文件大小上限，超过后仍会尝试压缩 */
export const COMMENT_IMAGE_MAX_SOURCE_BYTES = 15 * 1024 * 1024;
const COMMENT_IMAGE_MAX_DIMENSION = 2048;
const COMMENT_IMAGE_KEEP_ORIGINAL_BYTES = 3 * 1024 * 1024;

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const EXT_BY_MIME: Record<string, 'jpg' | 'png' | 'webp'> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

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

const readFileAsDataUrl = (file: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(file);
  });

const decodeImageSource = async (file: File): Promise<ImageBitmap | HTMLImageElement> => {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(file);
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

const approximateDataUrlBytes = (dataUrl: string) => {
  const comma = dataUrl.indexOf(',');
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  return Math.floor((base64.length * 3) / 4);
};

const compressImage = async (
  source: ImageBitmap | HTMLImageElement,
  width: number,
  height: number,
) => {
  const scale = Math.min(1, COMMENT_IMAGE_MAX_DIMENSION / Math.max(width, height));
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('图片处理失败');
  // 统一转 JPEG 时铺白底，避免透明 PNG 变黑
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, targetWidth, targetHeight);
  context.drawImage(source, 0, 0, targetWidth, targetHeight);
  let dataUrl = '';
  let quality = 0.9;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    dataUrl = canvas.toDataURL('image/jpeg', quality);
    if (approximateDataUrlBytes(dataUrl) <= COMMENT_IMAGE_MAX_BYTES) break;
    quality -= 0.15;
  }
  const bytes = approximateDataUrlBytes(dataUrl);
  if (bytes === 0 || bytes > COMMENT_IMAGE_MAX_BYTES) {
    throw new Error('图片过大，请更换较小的图片');
  }
  return {
    dataUrl,
    width: targetWidth,
    height: targetHeight,
    ext: 'jpg' as const,
    mime: 'image/jpeg',
  };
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
    const ext = EXT_BY_MIME[mime];
    if (
      file.size <= COMMENT_IMAGE_KEEP_ORIGINAL_BYTES &&
      Math.max(width, height) <= COMMENT_IMAGE_MAX_DIMENSION
    ) {
      const dataUrl = await readFileAsDataUrl(file);
      if (!dataUrl.startsWith('data:')) throw new Error('图片读取失败');
      const bytes = approximateDataUrlBytes(dataUrl);
      if (bytes > COMMENT_IMAGE_MAX_BYTES) throw new Error('图片过大，请更换较小的图片');
      return {
        id: `comment-image-${Date.now().toString(36)}-${++imageSequence}`,
        previewUrl: dataUrl,
        dataUrl,
        width,
        height,
        ext,
        mime,
      };
    }
    const compressed = await compressImage(source, width, height);
    return {
      id: `comment-image-${Date.now().toString(36)}-${++imageSequence}`,
      previewUrl: compressed.dataUrl,
      dataUrl: compressed.dataUrl,
      width: compressed.width,
      height: compressed.height,
      ext: compressed.ext,
      mime: compressed.mime,
    };
  } finally {
    if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) source.close();
  }
}
