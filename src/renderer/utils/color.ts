import {
  normalizeAccent,
  getAccentPalette,
  createAccentPaletteFromPrimary,
  rgbToOklab,
  oklabToRgb,
} from '../../shared/accentPalette';
import type { ThemeImageCrop } from '@/theme/model';
export {
  normalizeAccent,
  getAccentPalette,
  createAccentPaletteFromPrimary,
} from '../../shared/accentPalette';
export type { AccentPalette } from '../../shared/accentPalette';
// 主题色工具：提取、归一化、派生 CSS 变量

// 默认主题色（与 style.css 默认值保持一致）
export const DEFAULT_ACCENT = '#0071e3';

// 预设主题色
export interface AccentPreset {
  id: string;
  name: string;
  color: string;
}

export const ACCENT_PRESETS: AccentPreset[] = [
  { id: 'default', name: '默认蓝', color: '#0071e3' },
  { id: 'crimson', name: '赤焰红', color: '#ef4444' },
  { id: 'rose', name: '玫瑰粉', color: '#ec4899' },
  { id: 'purple', name: '暮色紫', color: '#8b5cf6' },
  { id: 'indigo', name: '靛青', color: '#6366f1' },
  { id: 'sky', name: '天蓝', color: '#0ea5e9' },
  { id: 'teal', name: '薄荷', color: '#14b8a6' },
  { id: 'forest', name: '森绿', color: '#22c55e' },
  { id: 'amber', name: '琥珀', color: '#f59e0b' },
  { id: 'orange', name: '落日橙', color: '#f97316' },
];

// ─────────────── 颜色空间转换 ───────────────

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
const clamp255 = (value: number) => Math.min(255, Math.max(0, Math.round(value)));

export const hexToRgb = (hex: string): { r: number; g: number; b: number } | null => {
  const raw = String(hex ?? '').trim();
  if (!raw) return null;
  let value = raw.startsWith('#') ? raw.slice(1) : raw;
  if (value.length === 3) {
    value = value
      .split('')
      .map((c) => c + c)
      .join('');
  }
  if (!/^[0-9a-fA-F]{6}$/.test(value)) return null;
  return {
    r: Number.parseInt(value.slice(0, 2), 16),
    g: Number.parseInt(value.slice(2, 4), 16),
    b: Number.parseInt(value.slice(4, 6), 16),
  };
};

export const rgbToHex = (r: number, g: number, b: number): string => {
  const toHex = (v: number) => clamp255(v).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
};

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

/** 解析 #rgb / #rrggbb，解析不出来时返回兜底色（画布只认 rgba 字符串，这里统一做一次转换）。 */
export const parseHexColor = (value: string, fallback: RgbColor = { r: 0, g: 0, b: 0 }): RgbColor =>
  hexToRgb(value) ?? fallback;

/** 通道值拼回 #rrggbb，供 CSS 背景色使用。 */
export const hexColor = (color: RgbColor): string => rgbToHex(color.r, color.g, color.b);

/** 按比例把一种颜色混向另一种颜色（ratio 为后者的占比），用于派生配色的中间调。 */
export const mixRgbColor = (from: RgbColor, to: RgbColor, ratio: number): RgbColor => {
  const weight = Math.min(1, Math.max(0, ratio));
  return {
    r: Math.round(from.r + (to.r - from.r) * weight),
    g: Math.round(from.g + (to.g - from.g) * weight),
    b: Math.round(from.b + (to.b - from.b) * weight),
  };
};

/** 画布能直接用的 rgba 颜色。 */
export const rgba = (color: RgbColor, alpha: number): string =>
  `rgba(${color.r}, ${color.g}, ${color.b}, ${alpha})`;

interface Hsl {
  h: number; // [0, 360)
  s: number; // [0, 1]
  l: number; // [0, 1]
}

export const rgbToHsl = (r: number, g: number, b: number): Hsl => {
  const nr = r / 255;
  const ng = g / 255;
  const nb = b / 255;
  const max = Math.max(nr, ng, nb);
  const min = Math.min(nr, ng, nb);
  const delta = max - min;
  let h = 0;
  const l = (max + min) / 2;
  const s = delta === 0 ? 0 : delta / (1 - Math.abs(2 * l - 1));
  if (delta !== 0) {
    if (max === nr) h = ((ng - nb) / delta) % 6;
    else if (max === ng) h = (nb - nr) / delta + 2;
    else h = (nr - ng) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: clamp01(s), l: clamp01(l) };
};

export const hslToRgb = (h: number, s: number, l: number): { r: number; g: number; b: number } => {
  const sat = clamp01(s);
  const lit = clamp01(l);
  const c = (1 - Math.abs(2 * lit - 1)) * sat;
  const hue = ((h % 360) + 360) % 360;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lit - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) [r, g, b] = [c, x, 0];
  else if (hue < 120) [r, g, b] = [x, c, 0];
  else if (hue < 180) [r, g, b] = [0, c, x];
  else if (hue < 240) [r, g, b] = [0, x, c];
  else if (hue < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return {
    r: clamp255((r + m) * 255),
    g: clamp255((g + m) * 255),
    b: clamp255((b + m) * 255),
  };
};

// ─────────────── 封面取色 ───────────────

export const waitForAbortableDelay = (ms: number, signal?: AbortSignal): Promise<boolean> =>
  new Promise((resolve) => {
    if (!signal) {
      window.setTimeout(() => resolve(true), ms);
      return;
    }
    if (signal.aborted) {
      resolve(false);
      return;
    }

    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', handleAbort);
      resolve(true);
    }, ms);

    function handleAbort() {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', handleAbort);
      resolve(false);
    }

    signal.addEventListener('abort', handleAbort, { once: true });
  });

// 从图片 URL 中提取主色，失败或被取消时返回 null
const extractImageColor = (
  url: string,
  options: { signal?: AbortSignal; average?: boolean; crop?: ThemeImageCrop | null } = {},
): Promise<string | null> => {
  return new Promise((resolve) => {
    if (!url) {
      resolve(null);
      return;
    }
    if (options.signal?.aborted) {
      resolve(null);
      return;
    }

    const img = new Image();
    img.crossOrigin = 'anonymous';
    let done = false;
    let canvas: HTMLCanvasElement | null = null;
    let timeoutId: number | null = null;

    const cleanup = () => {
      options.signal?.removeEventListener('abort', handleAbort);
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
        timeoutId = null;
      }
      img.onload = null;
      img.onerror = null;
      img.src = '';
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
        canvas = null;
      }
    };

    const finish = (color: string | null) => {
      if (done) return;
      done = true;
      cleanup();
      resolve(color);
    };

    const handleAbort = () => finish(null);

    options.signal?.addEventListener('abort', handleAbort, { once: true });
    timeoutId = window.setTimeout(() => finish(null), 5000);

    img.onload = () => {
      try {
        const size = 64;
        canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          finish(null);
          return;
        }
        const crop = options.crop;
        if (crop) {
          const scaleX = img.naturalWidth / crop.sourceWidth;
          const scaleY = img.naturalHeight / crop.sourceHeight;
          ctx.drawImage(
            img,
            crop.x * scaleX,
            crop.y * scaleY,
            crop.width * scaleX,
            crop.height * scaleY,
            0,
            0,
            size,
            size,
          );
        } else ctx.drawImage(img, 0, 0, size, size);
        const data = ctx.getImageData(0, 0, size, size).data;
        if (options.average) {
          let r = 0,
            g = 0,
            b = 0,
            weight = 0;
          for (let i = 0; i < data.length; i += 4) {
            const alpha = data[i + 3] / 255;
            r += data[i] * alpha;
            g += data[i + 1] * alpha;
            b += data[i + 2] * alpha;
            weight += alpha;
          }
          finish(weight ? rgbToHex(r / weight, g / weight, b / weight) : null);
          return;
        }

        // 按色相分桶（每 20° 一桶，共 18 个桶）
        const BUCKET_COUNT = 18;
        const buckets = Array.from({ length: BUCKET_COUNT }, () => ({
          weight: 0,
          r: 0,
          g: 0,
          b: 0,
        }));
        let totalSat = 0;
        let sampleCount = 0;

        for (let i = 0; i < data.length; i += 4) {
          const a = data[i + 3];
          if (a < 200) continue;
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          const hsl = rgbToHsl(r, g, b);

          // 过滤近白、近黑、灰度像素
          if (hsl.l < 0.15 || hsl.l > 0.92) continue;
          if (hsl.s < 0.18) continue;

          sampleCount += 1;
          totalSat += hsl.s;

          // 评分：饱和度越高、亮度越接近 0.5 分数越高
          const lScore = 1 - Math.abs(hsl.l - 0.5) * 1.2;
          const score = hsl.s * Math.max(0.15, lScore);

          const bucketIdx = Math.min(BUCKET_COUNT - 1, Math.floor(hsl.h / (360 / BUCKET_COUNT)));
          const bucket = buckets[bucketIdx];
          bucket.weight += score;
          bucket.r += r * score;
          bucket.g += g * score;
          bucket.b += b * score;
        }

        // 没采到像素，或图片整体太灰，放弃
        if (sampleCount === 0 || totalSat / Math.max(1, sampleCount) < 0.15) {
          finish(null);
          return;
        }

        // 找出权重最高的桶
        let bestIdx = -1;
        let bestWeight = 0;
        for (let i = 0; i < buckets.length; i += 1) {
          if (buckets[i].weight > bestWeight) {
            bestWeight = buckets[i].weight;
            bestIdx = i;
          }
        }
        if (bestIdx < 0 || bestWeight <= 0) {
          finish(null);
          return;
        }

        const best = buckets[bestIdx];
        const r = best.r / best.weight;
        const g = best.g / best.weight;
        const b = best.b / best.weight;
        finish(rgbToHex(r, g, b));
      } catch {
        finish(null);
      }
    };

    img.onerror = () => finish(null);

    img.src = url;
  });
};

export const extractDominantColor = (url: string, options: { signal?: AbortSignal } = {}) =>
  extractImageColor(url, options);
export const extractAverageColor = (
  url: string,
  options: { signal?: AbortSignal; crop?: ThemeImageCrop | null } = {},
) => extractImageColor(url, { ...options, average: true });

// ─────────────── 写入 CSS 变量 ───────────────

// 上一次应用的 RGB（用于插值动画）
let lastAppliedRgb = { r: 0, g: 113, b: 227 };
let animationFrameId: number | null = null;
const brandPalettes = [
  getAccentPalette(DEFAULT_ACCENT, false),
  getAccentPalette(DEFAULT_ACCENT, true),
];

// 直接写入 CSS 变量（无动画）
const setAccentVars = (
  rgb: { r: number; g: number; b: number },
  isDark: boolean,
  surfaces?: string[],
) => {
  const hex = rgbToHex(rgb.r, rgb.g, rgb.b);
  const palette = createAccentPaletteFromPrimary(hex, isDark, surfaces);
  const hoverHex = palette.hover;
  const lightValue = `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.15)`;
  const darkValue = `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.36)`;
  const rgbValue = `${rgb.r}, ${rgb.g}, ${rgb.b}`;
  const atmosphereRgb = hexToRgb(palette.atmosphere)!;
  const atmosphereValue = `${atmosphereRgb.r}, ${atmosphereRgb.g}, ${atmosphereRgb.b}`;

  const root = document.documentElement;
  const brand = brandPalettes[isDark ? 1 : 0];
  const brandAtmosphere = hexToRgb(brand.atmosphere)!;
  root.style.setProperty(
    '--brand-atmosphere-rgb',
    `${brandAtmosphere.r}, ${brandAtmosphere.g}, ${brandAtmosphere.b}`,
  );
  root.style.setProperty('--color-atmosphere-rgb', atmosphereValue);
  root.style.setProperty('--color-atmosphere-rgb-root', atmosphereValue);
  const brandColors = {
    primary: brand.primary,
    'primary-text': brand.primaryText,
    'on-primary': brand.onPrimary,
    'primary-hover': brand.hover,
    'primary-pressed': brand.pressed,
    'on-primary-hover': brand.onHover,
    'on-primary-pressed': brand.onPressed,
    'primary-subtle': brand.subtle,
    'on-primary-subtle': brand.onSubtle,
    'focus-ring': brand.focusRing,
  };
  for (const [name, value] of Object.entries(brandColors))
    root.style.setProperty(`--brand-${name}`, value);
  const semanticColors = {
    'primary-pressed': palette.pressed,
    'on-primary-hover': palette.onHover,
    'on-primary-pressed': palette.onPressed,
    'primary-subtle': palette.subtle,
    'on-primary-subtle': palette.onSubtle,
    'focus-ring': palette.focusRing,
  };
  for (const [name, value] of Object.entries(semanticColors)) {
    root.style.setProperty(`--color-${name}`, value);
    root.style.setProperty(`--color-${name}-root`, value);
  }
  root.style.setProperty('--color-primary', hex);
  root.style.setProperty('--color-primary-text', palette.primaryText);
  root.style.setProperty('--color-on-primary', palette.onPrimary);
  root.style.setProperty('--color-primary-hover', hoverHex);
  root.style.setProperty('--color-primary-light', lightValue);
  root.style.setProperty('--color-primary-dark', darkValue);
  root.style.setProperty('--color-primary-rgb', rgbValue);
  root.style.setProperty('--color-primary-root', hex);
  root.style.setProperty('--color-primary-text-root', palette.primaryText);
  root.style.setProperty('--color-on-primary-root', palette.onPrimary);
  root.style.setProperty('--color-primary-hover-root', hoverHex);
  root.style.setProperty('--color-primary-light-root', lightValue);
  root.style.setProperty('--color-primary-dark-root', darkValue);
  root.style.setProperty('--color-primary-rgb-root', rgbValue);
};

// 带 600ms 插值动画的主题色应用
export const applyAccentToRoot = (
  hex: string,
  isDark: boolean,
  preservePrimary = false,
  surfaces?: string[],
) => {
  const normalized = preservePrimary ? hex : normalizeAccent(hex, isDark);
  const targetRgb = hexToRgb(normalized);
  if (!targetRgb) return;

  // 取消上一次未完成的动画
  if (animationFrameId !== null) {
    cancelAnimationFrame(animationFrameId);
    animationFrameId = null;
  }

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (
    reducedMotion.matches ||
    (targetRgb.r === lastAppliedRgb.r &&
      targetRgb.g === lastAppliedRgb.g &&
      targetRgb.b === lastAppliedRgb.b)
  ) {
    setAccentVars(targetRgb, isDark, surfaces);
    lastAppliedRgb = targetRgb;
    return;
  }

  const fromLab = rgbToOklab(lastAppliedRgb);
  const toLab = rgbToOklab(targetRgb);
  const duration = 600;
  const startTime = performance.now();

  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

  const animate = (now: number) => {
    const elapsed = now - startTime;
    const progress = reducedMotion.matches ? 1 : Math.min(1, elapsed / duration);
    // ease-out 缓动
    const eased = 1 - (1 - progress) * (1 - progress);

    const currentRgb =
      progress === 1
        ? targetRgb
        : oklabToRgb({
            l: lerp(fromLab.l, toLab.l, eased),
            a: lerp(fromLab.a, toLab.a, eased),
            b: lerp(fromLab.b, toLab.b, eased),
          });

    setAccentVars(currentRgb, isDark, surfaces);
    lastAppliedRgb = currentRgb;

    if (progress < 1) {
      animationFrameId = requestAnimationFrame(animate);
    } else {
      animationFrameId = null;
    }
  };

  animationFrameId = requestAnimationFrame(animate);
};

// 获取归一化后的主题色 hex（给外部使用，如歌词字色同步）
export const getNormalizedAccent = (hex: string, isDark: boolean): string => {
  return normalizeAccent(hex, isDark);
};

// 根据主题色生成 SVG 封面渐变色对（主色 + 亮色变体）
export const getAccentGradientPair = (sourceHex: string): { from: string; to: string } => {
  const rgb = hexToRgb(sourceHex);
  if (!rgb) return { from: '#0071E3', to: '#5AC8FA' };
  const { h, s, l } = rgbToHsl(rgb.r, rgb.g, rgb.b);
  // 主色：保持原色但确保在合理范围
  const fromL = Math.min(0.5, Math.max(0.35, l));
  const fromRgb = hslToRgb(h, Math.min(0.9, s), fromL);
  const from = rgbToHex(fromRgb.r, fromRgb.g, fromRgb.b);
  // 亮色变体：色相偏移 +20°，提高亮度和降低饱和度
  const toH = (h + 20) % 360;
  const toRgb = hslToRgb(toH, Math.min(0.7, s * 0.75), Math.min(0.7, fromL + 0.2));
  const to = rgbToHex(toRgb.r, toRgb.g, toRgb.b);
  return { from, to };
};
