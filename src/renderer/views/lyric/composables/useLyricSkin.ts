import { computed } from 'vue';
import type { ComputedRef, Ref } from 'vue';
import { useSettingStore } from '@/stores/setting';
import type { LyricsSkinSettings } from '@/plugins/lyricsPage';
import { HOST_SKIN_PREFIX, normalizeLyricSkinSettings } from '../skins/config';

const sameSkinValue = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (left === null || right === null) return false;
  if (typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameSkinValue(item, right[index]))
    );
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  return (
    leftKeys.length === Object.keys(rightRecord).length &&
    leftKeys.every((itemKey) => sameSkinValue(leftRecord[itemKey], rightRecord[itemKey]))
  );
};

/**
 * 仅在 `preserveExtraFields: true` 时调用：保留未在本次 defaults 中声明的已存字段。
 * 文本样式设置组件只传 LYRIC_TEXT_STYLE_DEFAULTS，而同一皮肤还存有封面轮播、
 * 动态封面等其它字段；读写时透传这些字段，避免局部设置组件覆盖掉同皮肤其它配置。
 * 注意：此处不区分字段来源，存储中未知的历史脏键也会一并透传回运行态配置与持久化存储。
 */
const mergePreservedFields = <T extends Record<string, unknown>>(
  defaults: T,
  normalized: T,
  source: Record<string, unknown> | undefined,
): T => {
  if (!source || typeof source !== 'object') return normalized;
  const extra: Record<string, unknown> = {};
  for (const [itemKey, itemValue] of Object.entries(source)) {
    if (!(itemKey in defaults)) extra[itemKey] = itemValue;
  }
  return { ...extra, ...normalized } as T;
};

/**
 * 第三方插件皮肤的配置合并：只按 defaults 声明的键合并已存值（跳过 undefined），
 * 不套用宿主内置皮肤的数值范围钳制、字重/档位取整、颜色格式白名单或 __cover__ 哨兵迁移。
 * 插件的同名字段可能有不同单位与范围（如 fontScale 为百分比 50–200、alignPosition 为 0–100）
 * 或自定义颜色格式，取值解释与合法性校验交给插件的 defaults / validate 与自身归一化。
 */
const normalizePluginLyricSkinSettings = <T extends Record<string, unknown>>(
  defaults: T,
  stored: Record<string, unknown> | undefined,
): T => {
  const result: Record<string, unknown> = { ...defaults };
  if (!stored || typeof stored !== 'object') return result as T;
  for (const key of Object.keys(defaults)) {
    if (!(key in stored) || stored[key] === undefined) continue;
    result[key] = stored[key];
  }
  return result as T;
};

const normalizeForSkinKey = <T extends Record<string, unknown>>(
  skinKey: string,
  defaults: T,
  source: Record<string, unknown> | undefined,
): T =>
  skinKey.startsWith(HOST_SKIN_PREFIX)
    ? normalizeLyricSkinSettings(defaults, source)
    : normalizePluginLyricSkinSettings(defaults, source);

export interface UseLyricSkinOptions {
  validate?: LyricsSkinSettings['validate'];
  /**
   * 局部设置子组件（如 LyricTextStyleSettings）只声明皮肤字段的子集，
   * 显式开启后读写时透传同皮肤的其它已存字段（含未知历史脏键，亦会原样透传）；
   * 默认 false：settings 与 patch 仅保留 defaults 声明的键，用于全量皮肤清理未知脏键。
   */
  preserveExtraFields?: boolean;
}

export interface LyricSkinHandle<T extends Record<string, unknown> = Record<string, unknown>> {
  key: Ref<string>;
  settings: ComputedRef<T>;
  patch: (patch: Partial<T>) => { ok: boolean; errors?: string[] };
  reset: () => void;
}

/**
 * 单个歌词页皮肤的配置句柄。
 * 配置按皮肤隔离存储在设置 store，宿主负责持久化，
 * 页面组件与设置组件共享同一实例，通过 inject(lyricsPageSkinKey) 提供。
 */
export function useLyricSkin<T extends Record<string, unknown> = Record<string, unknown>>(
  skinKey: string | Ref<string>,
  defaults: T,
  options?: UseLyricSkinOptions,
): LyricSkinHandle<T> {
  const settingStore = useSettingStore();
  const validate = options?.validate;
  const preserveExtraFields = Boolean(options?.preserveExtraFields);
  const key = computed(() => (typeof skinKey === 'string' ? skinKey : skinKey.value));
  const settings = computed<T>(() => {
    const activeKey = key.value;
    const stored = settingStore.lyricsPageSkinConfigs[activeKey];
    const normalized = normalizeForSkinKey(activeKey, defaults, stored);
    return preserveExtraFields ? mergePreservedFields(defaults, normalized, stored) : normalized;
  });

  const patch = (patchData: Partial<T>): { ok: boolean; errors?: string[] } => {
    const rawNext = { ...settings.value, ...patchData } as T;
    const result = validate ? validate(rawNext) : true;
    if (result === false) return { ok: false, errors: ['配置校验失败'] };
    if (result && typeof result === 'object' && 'errors' in result) {
      const errors = (result as { errors?: string[] }).errors;
      if (errors?.length) return { ok: false, errors };
    }
    const normalized = normalizeForSkinKey(key.value, defaults, rawNext);
    const next = preserveExtraFields
      ? mergePreservedFields(defaults, normalized, rawNext)
      : normalized;
    const overrides: Record<string, unknown> = {};
    for (const [itemKey, itemValue] of Object.entries(next)) {
      if (!sameSkinValue(itemValue, defaults[itemKey as keyof T])) {
        overrides[itemKey] = itemValue;
      }
    }
    if (Object.keys(overrides).length === 0) {
      settingStore.resetLyricSkinConfig(key.value);
    } else {
      settingStore.patchLyricSkinConfig(key.value, overrides);
    }
    return { ok: true };
  };

  const reset = () => settingStore.resetLyricSkinConfig(key.value);

  return { key, settings, patch, reset };
}
