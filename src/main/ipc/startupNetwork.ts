import { ipcRegistry } from './registry';
import { getStartupNetworkStatus } from '../startupNetwork';

export const registerStartupNetworkHandlers = () => {
  ipcRegistry.registerHandler('app:get-startup-network-status', () => getStartupNetworkStatus());
};
