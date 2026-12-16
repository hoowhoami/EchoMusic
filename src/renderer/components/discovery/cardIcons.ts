import type { IconifyIcon } from '@iconify/types';
import {
  iconCalendar,
  iconDiamond,
  iconGift,
  iconHeadphones,
  iconHeart,
  iconMusic,
  iconMusicDiscount,
  iconMusicShare,
  iconRadio,
  iconShuffle,
  iconSlidersHorizontal,
  iconSparkles,
  iconStar,
  iconVinyl,
} from '@/icons';

/** 推荐卡片图标（对齐 Next RecommendationConfigPopup 的 cardGlyphs）。 */
const DISCOVERY_CARD_ICONS: Record<string, IconifyIcon> = {
  daily: iconCalendar,
  fm: iconRadio,
  style: iconSlidersHorizontal,
  3001: iconHeadphones,
  3004: iconDiamond,
  3005: iconSparkles,
  3006: iconGift,
  3014: iconHeart,
  3101: iconStar,
  3102: iconMusicShare,
  3103: iconShuffle,
  new: iconVinyl,
  3107: iconMusicDiscount,
};

export const discoveryCardIcon = (key: string): IconifyIcon =>
  DISCOVERY_CARD_ICONS[key] ?? iconMusic;

/** 卡片信息行图标（对齐 Next RecommendationPanel.informationGlyph）。 */
export const discoveryInformationIcon = (key: string): IconifyIcon => {
  if (key === 'daily' || key === '3101') return iconCalendar;
  if (key === '3014') return iconMusic;
  if (key === '3102' || key === '3103') return iconSlidersHorizontal;
  return iconHeadphones;
};
