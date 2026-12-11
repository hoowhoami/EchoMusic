/**
 * 动态壁纸配色自带的歌词颜色：命中时覆盖皮肤给出的字色，
 * 未播字用同色半透明，保留「已播 / 未播」的层次。
 */
import { hexToRgb, rgba } from '@/utils/color';

/** 已播字色：配色命中就直接用配色色，否则沿用皮肤/全局设置。 */
export const resolvePlayedColor = (override: string | undefined, fallback: string): string =>
  override ? override : fallback;

/** 未播字色：配色命中时用同色半透明，非十六进制色值原样返回。 */
export const resolveUnplayedColor = (override: string | undefined, fallback: string): string => {
  if (!override) return fallback;
  const rgb = hexToRgb(override);
  return rgb ? rgba(rgb, 0.55) : override;
};
