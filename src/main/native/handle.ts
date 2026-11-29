import type { BrowserWindow } from 'electron';

/**
 * 把 BrowserWindow 的原生句柄转成十进制字符串，几个原生接口都用这个格式。
 *
 * Windows 上句柄是 8 字节指针，Linux/macOS 侧是 4 字节；两者都按「有几个字节读几个」处理，
 * 免得各调用点各写一份、迟早有一处读错位。
 */
export const nativeWindowHandle = (win: Pick<BrowserWindow, 'getNativeWindowHandle'>): string => {
  const buffer = win.getNativeWindowHandle();
  return buffer.length >= 8 ? buffer.readBigUInt64LE(0).toString() : String(buffer.readUInt32LE(0));
};
