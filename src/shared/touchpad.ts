/**
 * 插件原生触控板输入（capability: nativeTouchpad）的共享类型。
 *
 * 数据来自 Windows Raw Input 读取的精确式触控板 HID 报告，绕过 Chromium 的
 * DirectManipulation 轴向锁定（RAILS_X / RAILS_Y），因此能拿到斜向与细微位移。
 * 只在 Windows 上可用，且只在 EchoMusic 处于前台时推送。
 */

/** 单个触点。坐标按设备逻辑范围归一化到 0..1，原点在触控板左上角。 */
export interface TouchpadContact {
  /** 设备分配的触点 ID：同一根手指在抬起前保持不变。 */
  id: number;
  x: number;
  y: number;
  /** 手指是否仍接触表面；为 false 表示该手指在本帧抬起（设备以此标记抬手，之后不再上报该触点）。 */
  tip: boolean;
  /** 设备认为是有意触摸（手掌误触时为 false）；设备不报告时恒为 true。 */
  confident: boolean;
}

/** 一帧完整的触点集合。 */
export interface TouchpadFrame {
  /** 设备句柄（十进制字符串），多块触控板时区分来源。 */
  device: string;
  /**
   * 本帧全部触点，抬起中的手指以 tip:false 出现在最后一帧。手势结束应以「没有 tip 为真的触点」判断：
   * 设备在全部抬手后通常直接停止上报，不保证发送空帧；空数组只由宿主在失焦、隐藏或停用时补发。
   */
  contacts: TouchpadContact[];
  /** 设备扫描时间，单位 100 微秒，16 位回绕；设备不报告时缺省。 */
  scanTime?: number;
  /** 触控板物理宽度（毫米）；描述符没给物理单位时缺省。 */
  widthMm?: number;
  /** 触控板物理高度（毫米）；描述符没给物理单位时缺省。 */
  heightMm?: number;
}

export interface TouchpadStatus {
  /** 当前平台与原生模块是否支持（仅 Windows 且原生模块已加载）。 */
  supported: boolean;
  /** 本机是否接有精确式触控板。 */
  present: boolean;
  /** 不可用时的原因。 */
  reason?: string;
}

export type TouchpadSubscribeResult = { ok: true } | { ok: false; error: string };

export interface TouchpadSubscribePayload {
  pluginId: string;
  subscriptionId: string;
}

export interface TouchpadUnsubscribePayload {
  subscriptionId: string;
}

export interface TouchpadSetPausedPayload {
  subscriptionId: string;
  paused: boolean;
}

/** preload 返回给渲染层的订阅句柄。 */
export interface TouchpadSubscriptionHandle {
  /** 订阅结果：失败时（未声明能力、平台不支持等）给出原因。 */
  ready: Promise<TouchpadSubscribeResult>;
  setPaused: (paused: boolean) => void;
  dispose: () => void;
}

/** 插件侧 ctx.input.touchpad 的接口。 */
export interface PluginTouchpadApi {
  /** 查询可用性；未声明 nativeTouchpad 能力时抛错。 */
  getStatus: () => Promise<TouchpadStatus>;
  /**
   * 订阅原始触点帧，返回退订函数；未声明 nativeTouchpad 能力时抛错。
   * 订阅失败（平台不支持、原生模块缺失等）不会抛错，结果经 options.onError 回报，
   * 插件应据此回退到普通 wheel / pointer 事件。
   */
  subscribe: (
    handler: (frame: TouchpadFrame) => void,
    options?: { onError?: (error: string) => void },
  ) => () => void;
}
