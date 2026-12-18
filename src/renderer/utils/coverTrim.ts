/**
 * 封面自动裁边：识别封面图上下两侧的留白边（纯色 / 平滑渐变条带）并裁掉。
 *
 * 部分封面图会把画面放在方图中间，上下（或左右）留出纯色、渐变或近似纯色的边。
 * 全屏封面皮肤用整页封面大图时这些边会非常显眼，因此在展示前自动检测并裁切。
 * 按产品口径只处理上下两侧，左右不做裁切。
 */

export interface CoverTrimOptions {
  /** 单侧最多裁掉的高度比例（相对图片高度），默认 0.3，可覆盖 16:9 画面放进方图约 21.9% 的黑边。 */
  maxTrimRatio?: number;
  /** 留白条带内相邻两行的平均像素差上限（0~255），超过即认为已进入画面内容。 */
  smoothTolerance?: number;
  /** 留白与内容边界需达到的相邻行差，低于它视为封面自身的描边 / 平滑渐变，不算留白。 */
  boundaryThreshold?: number;
  /** 边界之后的内容行相对最外侧行的平均差下限，低于它同样不算留白。 */
  contentThreshold?: number;
  /** 校验内容差异时采样的行数。 */
  contentWindow?: number;
  /** 至少连续这么多行留白才裁切。 */
  minEdgePx?: number;
}

export interface CoverTrimResult {
  top: number;
  bottom: number;
}

const DEFAULT_MAX_TRIM_RATIO = 0.3;
const DEFAULT_SMOOTH_TOLERANCE = 15;
const DEFAULT_BOUNDARY_THRESHOLD = 14;
const DEFAULT_CONTENT_THRESHOLD = 15;
const DEFAULT_CONTENT_WINDOW = 8;

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));

/**
 * 检测图片上下留白边厚度。
 * data 为 RGBA 像素（与 Canvas ImageData.data 一致），返回需要裁掉的上下像素行数；
 * 没有可裁的留白时返回 null。
 */
export function detectCoverTopBottomTrim(
  data: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  options: CoverTrimOptions = {},
): CoverTrimResult | null {
  if (width <= 0 || height <= 0 || data.length < width * height * 4) return null;
  const maxTrimRatio = clamp(options.maxTrimRatio ?? DEFAULT_MAX_TRIM_RATIO, 0, 0.45);
  const smoothTolerance = options.smoothTolerance ?? DEFAULT_SMOOTH_TOLERANCE;
  const boundaryThreshold = options.boundaryThreshold ?? DEFAULT_BOUNDARY_THRESHOLD;
  const contentThreshold = options.contentThreshold ?? DEFAULT_CONTENT_THRESHOLD;
  const contentWindow = Math.max(1, options.contentWindow ?? DEFAULT_CONTENT_WINDOW);
  const minEdgePx = Math.max(2, options.minEdgePx ?? Math.round(height * 0.004));
  const maxTrim = Math.floor(height * maxTrimRatio);
  if (maxTrim < minEdgePx) return null;

  // 离边缘的距离：0 表示最外侧一行（顶部第 0 行 / 底部最后一行）。
  const rowOffset = (side: 'top' | 'bottom', line: number) =>
    (side === 'top' ? line : height - 1 - line) * width * 4;

  const lineDiff = (side: 'top' | 'bottom', a: number, b: number) => {
    const baseA = rowOffset(side, a);
    const baseB = rowOffset(side, b);
    let sum = 0;
    for (let x = 0; x < width; x++) {
      const i = baseA + x * 4;
      const j = baseB + x * 4;
      sum +=
        Math.abs(data[i] - data[j]) +
        Math.abs(data[i + 1] - data[j + 1]) +
        Math.abs(data[i + 2] - data[j + 2]);
    }
    return sum / (width * 3);
  };

  const scanSide = (side: 'top' | 'bottom'): number => {
    let boundary = 0;
    for (let line = 1; line <= maxTrim; line++) {
      const adjacent = lineDiff(side, line - 1, line);
      if (adjacent > smoothTolerance) {
        // 只有边界反差足够强才认为是留白条带的结束；封面自身的描边 / 细线会被过滤掉。
        if (adjacent >= boundaryThreshold) boundary = line;
        break;
      }
    }
    if (boundary < minEdgePx) return 0;
    // 边界之后必须确实是画面内容：若依然与最外侧行近似（如平滑渐变背景），不算留白。
    let sum = 0;
    let samples = 0;
    for (let line = boundary; line < Math.min(height, boundary + contentWindow); line++) {
      sum += lineDiff(side, 0, line);
      samples++;
    }
    if (samples === 0 || sum / samples < contentThreshold) return 0;
    return boundary;
  };

  const top = scanSide('top');
  const bottom = scanSide('bottom');
  if (top <= 0 && bottom <= 0) return null;
  // 裁切后至少保留图片高度的 1/3，异常结果整体放弃。
  if (height - top - bottom < height / 3) return null;
  return { top, bottom };
}

export interface TrimmedCoverResult {
  url: string;
  /** url 是本次新建的对象 URL（需要会释放）；为 false 时表示直接沿用原地址。 */
  objectUrl: boolean;
  /**
   * 实际裁掉的上下留白比例（相对原图高度，0~1）。
   * 动态封面视频需要按相同比例裁切，才能与裁切后的静态封面保持一致的缩放大小。
   */
  trim?: { top: number; bottom: number };
}

const COVER_TRIM_TIMEOUT_MS = 5000;
/** 与 EchoMusicNext 的封面解码上限一致，避免超大原图占用过多内存。 */
const COVER_TRIM_MAX_SIZE = 1600;

function loadTrimImage(url: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const image = new Image();
    // 需要读取像素做留白检测，必须走 CORS 请求；跨域失败的图会退回原图展示。
    image.crossOrigin = 'anonymous';
    image.decoding = 'async';
    let timer: number | null = null;
    const cleanup = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      image.onload = null;
      image.onerror = null;
      signal?.removeEventListener('abort', handleAbort);
    };
    const fail = (message: string) => {
      cleanup();
      image.src = '';
      reject(new Error(message));
    };
    const handleAbort = () => fail('aborted');
    signal?.addEventListener('abort', handleAbort, { once: true });
    timer = window.setTimeout(() => fail('timeout'), COVER_TRIM_TIMEOUT_MS);
    image.onload = () => {
      cleanup();
      resolve(image);
    };
    image.onerror = () => fail('load failed');
    image.src = url;
  });
}

/**
 * 加载封面图并裁掉上下留白边，返回可直接用于 <img> 的地址。
 * 任何失败（跨域受限、超时、画布不可用等）都会回退为原图地址，不影响封面正常显示。
 */
export async function resolveTrimmedCoverUrl(
  sourceUrl: string,
  options: { signal?: AbortSignal; maxSize?: number } = {},
): Promise<TrimmedCoverResult> {
  if (!sourceUrl || typeof Image === 'undefined' || typeof document === 'undefined') {
    return { url: sourceUrl, objectUrl: false };
  }
  let image: HTMLImageElement;
  try {
    image = await loadTrimImage(sourceUrl, options.signal);
  } catch {
    return { url: sourceUrl, objectUrl: false };
  }
  if (options.signal?.aborted) return { url: sourceUrl, objectUrl: false };
  try {
    const naturalWidth = image.naturalWidth || image.width;
    const naturalHeight = image.naturalHeight || image.height;
    if (naturalWidth < 8 || naturalHeight < 8) return { url: sourceUrl, objectUrl: false };
    const maxSize = options.maxSize ?? COVER_TRIM_MAX_SIZE;
    const scale = Math.min(1, maxSize / Math.max(naturalWidth, naturalHeight));
    const width = Math.max(1, Math.round(naturalWidth * scale));
    const height = Math.max(1, Math.round(naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return { url: sourceUrl, objectUrl: false };
    context.drawImage(image, 0, 0, width, height);
    const imageData = context.getImageData(0, 0, width, height);
    const trim = detectCoverTopBottomTrim(imageData.data, width, height);
    if (!trim) {
      canvas.width = canvas.height = 0;
      return { url: sourceUrl, objectUrl: false };
    }
    const output = document.createElement('canvas');
    output.width = width;
    output.height = height - trim.top - trim.bottom;
    const outputContext = output.getContext('2d');
    if (!outputContext) {
      canvas.width = canvas.height = 0;
      return { url: sourceUrl, objectUrl: false };
    }
    outputContext.drawImage(canvas, 0, trim.top, width, output.height, 0, 0, width, output.height);
    const blob = await new Promise<Blob | null>((resolve) => {
      output.toBlob(resolve, 'image/jpeg', 0.92);
    });
    canvas.width = canvas.height = 0;
    output.width = output.height = 0;
    if (!blob || options.signal?.aborted) return { url: sourceUrl, objectUrl: false };
    return {
      url: URL.createObjectURL(blob),
      objectUrl: true,
      trim: { top: trim.top / height, bottom: trim.bottom / height },
    };
  } catch {
    return { url: sourceUrl, objectUrl: false };
  }
}
