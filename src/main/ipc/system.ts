import os from 'node:os';
import { ipcRegistry } from './registry';
import { AUTO_START_ARG } from '../../shared/system';

export const registerSystemHandlers = () => {
  ipcRegistry.registerHandler('system:get-boot-info', () => {
    const uptimeSec = Math.floor(os.uptime());
    const autoStartArgSupported = process.platform === 'win32';
    return {
      uptimeSec,
      bootTimeMs: Date.now() - uptimeSec * 1000,
      autoStartArgSupported,
      autoStarted: autoStartArgSupported && process.argv.includes(AUTO_START_ARG),
    };
  });
};
