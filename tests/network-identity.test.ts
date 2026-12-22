import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  createNetworkIdentityGetter,
  createNetworkIdentityPermissionController,
  hashNetworkIdentity,
  MAC_LOCATION_SETTINGS_URL,
  registerMacNetworkIdentityProvider,
  registerWindowsNetworkIdentityReader,
  selectLinuxDefaultInterface,
  splitNmcliFields,
  type NetworkIdentitySnapshot,
} from '../src/main/networkIdentity.ts';

const adapterId = '11111111-2222-3333-4444-555555555555';
const networkId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const windowsSnapshot: NetworkIdentitySnapshot = {
  adapterId,
  networkId,
  networkKind: 'guid',
  connected: true,
};
const wifiSnapshot = {
  mac: '02:11:22:33:44:55',
  networkId: '家中 Wi-Fi',
  networkKind: 'ssid',
  connected: true,
};

test('同一网卡连接不同 Wi-Fi 独立，DHCP 地址变化不改变身份，输出仅 SHA256', () => {
  const identity = hashNetworkIdentity('linux', wifiSnapshot);
  assert.match(identity!, /^[a-f0-9]{64}$/);
  assert.notEqual(
    identity,
    hashNetworkIdentity('linux', { ...wifiSnapshot, networkId: '办公室 Wi-Fi' }),
  );
  assert.equal(
    identity,
    hashNetworkIdentity('linux', { ...wifiSnapshot, address: '192.168.1.20' }),
  );
  assert.equal(
    identity,
    hashNetworkIdentity('linux', { ...wifiSnapshot, address: '192.168.1.99' }),
  );
  assert.notEqual(
    identity,
    hashNetworkIdentity('linux', { ...wifiSnapshot, mac: '02:11:22:33:44:66' }),
  );
  assert.notEqual(
    identity,
    hashNetworkIdentity('linux', { ...wifiSnapshot, networkId: ' 家中 Wi-Fi' }),
  );
  assert.notEqual(
    identity,
    hashNetworkIdentity('linux', { ...wifiSnapshot, networkId: '家中 wi-fi' }),
  );
  assert.notEqual(identity, hashNetworkIdentity('darwin', wifiSnapshot));
});

test('Windows 使用稳定网卡 GUID 与网络 GUID，不因大小写、MAC 或 DHCP 改变而重置', () => {
  const identity = hashNetworkIdentity('win32', windowsSnapshot);
  assert.match(identity!, /^[a-f0-9]{64}$/);
  assert.equal(
    identity,
    hashNetworkIdentity('win32', {
      ...windowsSnapshot,
      adapterId: `{${adapterId.toUpperCase()}}`,
      networkId: `{${networkId.toUpperCase()}}`,
      mac: '02:99:88:77:66:55',
      address: '10.1.1.19',
    }),
  );
  assert.notEqual(
    identity,
    hashNetworkIdentity('win32', {
      ...windowsSnapshot,
      networkId: 'ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee',
    }),
  );
});

test('不可靠、断网、空签名、隐去 SSID 均为 null，绝不只用 MAC', () => {
  for (const value of [
    null,
    {},
    { ...wifiSnapshot, connected: false },
    { ...wifiSnapshot, mac: undefined },
    { ...wifiSnapshot, mac: '00:00:00:00:00:00' },
    { ...wifiSnapshot, mac: 'ff:ff:ff:ff:ff:ff' },
    { ...wifiSnapshot, networkId: '' },
    { ...wifiSnapshot, networkId: '<redacted>' },
    { ...wifiSnapshot, networkId: '--' },
    { ...wifiSnapshot, networkKind: 'mac' },
    { mac: wifiSnapshot.mac, connected: true },
    { ...windowsSnapshot, networkId: '00000000-0000-0000-0000-000000000000' },
  ]) {
    assert.equal(hashNetworkIdentity('win32', value), null);
  }
});

test('Windows 仅走系统原生读取器，不启动子进程，权限失败或无效快照返回 null', async () => {
  for (const output of [
    null,
    { mac: wifiSnapshot.mac, connected: true } as unknown as NetworkIdentitySnapshot,
    { ...windowsSnapshot, connected: false },
    { ...windowsSnapshot, networkId: '00000000-0000-0000-0000-000000000000' },
  ]) {
    let calls = 0;
    const get = createNetworkIdentityGetter({
      platform: 'win32',
      runCommand: async () => {
        assert.fail('Windows 不得回退到外部命令或 PowerShell');
      },
      readWindowsIdentity: async () => {
        calls++;
        return output;
      },
    });
    assert.equal(await get(), null);
    assert.equal(calls, 1);
  }
  const denied = createNetworkIdentityGetter({
    platform: 'win32',
    runCommand: async () => {
      assert.fail('Windows 不得回退到外部命令或 PowerShell');
    },
    readWindowsIdentity: async () => {
      throw new Error('COM access denied');
    },
  });
  assert.equal(await denied(), null);
});

test('Windows 原生读取器可被主进程统一注册并即时生效', async () => {
  try {
    let calls = 0;
    registerWindowsNetworkIdentityReader(async () => {
      calls++;
      return windowsSnapshot;
    });
    const get = createNetworkIdentityGetter({
      platform: 'win32',
      runCommand: async () => {
        assert.fail('不应执行子进程命令');
      },
    });
    assert.equal(await get(), hashNetworkIdentity('win32', windowsSnapshot));
    assert.equal(calls, 1);
  } finally {
    registerWindowsNetworkIdentityReader(null);
  }
});

test('只合并并发请求，完成后立即重新查询，切换 Wi-Fi 无秒级缓存', async () => {
  let calls = 0;
  let finish!: (value: NetworkIdentitySnapshot | null) => void;
  const get = createNetworkIdentityGetter({
    platform: 'win32',
    readWindowsIdentity: async () => {
      calls++;
      if (calls === 1)
        return new Promise<NetworkIdentitySnapshot | null>((resolve) => {
          finish = resolve;
        });
      return {
        ...windowsSnapshot,
        networkId: 'ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee',
      };
    },
  });
  const first = get();
  assert.equal(get(), first);
  assert.equal(calls, 1);
  finish(windowsSnapshot);
  const identity = await first;
  assert.notEqual(await get(), identity);
  assert.equal(calls, 2);
});

test(
  'Windows 默认原生接口无需 pwsh/PowerShell，并发合并且每次完成后重新读取网络',
  { skip: process.platform !== 'win32' },
  async () => {
    const get = createNetworkIdentityGetter();
    const first = get();
    assert.equal(get(), first);
    const identity = await first;
    assert.ok(identity === null || /^[a-f0-9]{64}$/.test(identity));
    const next = get();
    assert.notEqual(next, first, '不把上一轮网络结果当作缓存返回');
    const current = await next;
    assert.ok(current === null || /^[a-f0-9]{64}$/.test(current));
  },
);

test('超时请求返回 null，失败后可再查，未知平台不运行命令', async () => {
  let calls = 0;
  const get = createNetworkIdentityGetter({
    platform: 'win32',
    timeoutMs: 15,
    readWindowsIdentity: async () => {
      calls++;
      if (calls === 1) return new Promise<NetworkIdentitySnapshot | null>(() => {});
      return windowsSnapshot;
    },
  });
  assert.equal(await get(), null);
  assert.match((await get())!, /^[a-f0-9]{64}$/);
  const unsupported = createNetworkIdentityGetter({
    platform: 'freebsd',
    runCommand: async () => {
      assert.fail('不支持的平台不应查询');
    },
  });
  assert.equal(await unsupported(), null);
});

const links = [
  { ifname: 'wlan0', flags: ['UP', 'LOWER_UP'], address: wifiSnapshot.mac },
  { ifname: 'eth0', flags: ['UP', 'LOWER_UP'] },
  { ifname: 'virbr0', flags: ['UP'], address: '02:11:11:11:11:11' },
];

test('Linux 按 IPv4/IPv6 默认路由 metric 选接口，不选闲置虚拟网卡或合并多接口', () => {
  const routes = [
    { dst: 'default', dev: 'virbr0', metric: 1 },
    { dst: 'default', dev: 'eth0', metric: 90 },
    { dst: 'default', dev: 'wlan0', metric: 10, gateway: 'fe80::1' },
    { dst: '192.168.1.0/24', dev: 'eth0', metric: 0 },
  ];
  assert.equal(selectLinuxDefaultInterface(routes, links), 'wlan0');
  assert.equal(
    selectLinuxDefaultInterface([...routes, { dst: 'default', dev: 'eth0', metric: 10 }], links),
    null,
  );
  assert.equal(
    selectLinuxDefaultInterface([{ dst: 'default', nexthops: [{ dev: 'wlan0' }] }], links),
    null,
  );
  assert.equal(
    selectLinuxDefaultInterface([{ dst: 'default', dev: 'wlan0', flags: ['linkdown'] }], links),
    null,
  );
  assert.equal(selectLinuxDefaultInterface([], links), null);
});

test('nmcli 转义字段保留含冒号、反斜杠、中文和空格的 SSID', () => {
  assert.deepEqual(splitNmcliFields('*: 家\\:中\\\\Wi-Fi '), ['*', ' 家:中\\Wi-Fi ']);
});

const linuxRunner = (
  ssid: string,
  options: { denied?: boolean; ipv6?: boolean; changed?: boolean } = {},
) => {
  let wifiReads = 0;
  return async (file: string, args: readonly string[]) => {
    if (file === 'ip' && args.includes('link')) return JSON.stringify(links);
    if (file === 'ip') {
      return JSON.stringify(
        args.includes(options.ipv6 ? '-6' : '-4')
          ? [
              {
                dst: 'default',
                dev: 'wlan0',
                metric: 30,
                gateway: options.ipv6 ? 'fe80::1' : '192.168.1.1',
              },
            ]
          : [],
      );
    }
    if (options.denied) throw new Error('access denied');
    assert.equal(file, 'nmcli');
    assert.equal(args[args.indexOf('ifname') + 1], 'wlan0');
    wifiReads++;
    return `*: ${options.changed && wifiReads > 1 ? '切换后的网络' : ssid}`;
  };
};

test('Linux 查询只绑定实际出口，支持仅 IPv6，同接口换 Wi-Fi 区分、切换中返回 null', async () => {
  const getA = createNetworkIdentityGetter({ platform: 'linux', runCommand: linuxRunner('家中') });
  const getB = createNetworkIdentityGetter({
    platform: 'linux',
    runCommand: linuxRunner('办公室', { ipv6: true }),
  });
  assert.match((await getA())!, /^[a-f0-9]{64}$/);
  assert.notEqual(await getA(), await getB());
  const switching = createNetworkIdentityGetter({
    platform: 'linux',
    runCommand: linuxRunner('家中', { changed: true }),
  });
  assert.equal(await switching(), null);
  const denied = createNetworkIdentityGetter({
    platform: 'linux',
    runCommand: linuxRunner('家中', { denied: true }),
  });
  assert.equal(await denied(), null);
});

test('Linux 无 nmcli 时可用当前 iw 链路，查询失败、空 SSID 和未知路由均不降级', async () => {
  const base = linuxRunner('家中');
  const iw = createNetworkIdentityGetter({
    platform: 'linux',
    runCommand: async (file, args) => {
      if (file === 'nmcli') throw new Error('ENOENT');
      if (file === 'iw') return 'Connected to aa:bb:cc:dd:ee:ff (on wlan0)\n\tSSID: 当前网络\n';
      return base(file, args);
    },
  });
  assert.match((await iw())!, /^[a-f0-9]{64}$/);
  for (const response of ['*: ', '*:<redacted>', '', '*:first\n*:second']) {
    const get = createNetworkIdentityGetter({
      platform: 'linux',
      runCommand: async (file, args) => {
        if (file === 'nmcli') return response;
        return base(file, args);
      },
    });
    assert.equal(await get(), null);
  }
  const failedRoute = createNetworkIdentityGetter({
    platform: 'linux',
    runCommand: async (file, args) => {
      if (args.includes('-6')) throw new Error('failed');
      return base(file, args);
    },
  });
  assert.equal(await failedRoute(), null);
});

test('macOS 仅走系统原生读取器，不启动子进程，无权限或无效快照返回 null', async () => {
  for (const output of [
    null,
    { ...wifiSnapshot, connected: false },
    { ...wifiSnapshot, networkId: '<redacted>' },
    { ...wifiSnapshot, mac: undefined },
  ]) {
    let calls = 0;
    const get = createNetworkIdentityGetter({
      platform: 'darwin',
      runCommand: async () => {
        assert.fail('macOS 不得回退到 /sbin/route 或 /usr/sbin/networksetup 子进程');
      },
      readMacIdentity: async () => {
        calls++;
        return output as NetworkIdentitySnapshot | null;
      },
    });
    assert.equal(await get(), null);
    assert.equal(calls, 1);
  }
  const ok = createNetworkIdentityGetter({
    platform: 'darwin',
    runCommand: async () => {
      assert.fail('macOS 不得执行外部命令');
    },
    readMacIdentity: async () => wifiSnapshot,
  });
  assert.equal(await ok(), hashNetworkIdentity('darwin', wifiSnapshot));
  const denied = createNetworkIdentityGetter({
    platform: 'darwin',
    readMacIdentity: async () => {
      throw new Error('CoreWLAN error');
    },
  });
  assert.equal(await denied(), null);
});

test('macOS 原生权限控制器正确区分各定位授权状态与系统设置跳转，非 macOS 无需权限', async () => {
  const winCtrl = createNetworkIdentityPermissionController({ platform: 'win32' });
  assert.deepEqual(winCtrl.getPermissionState(), {
    status: 'not-required',
    requiresPermission: false,
    canRequest: false,
    canOpenSettings: false,
  });
  assert.equal(await winCtrl.openPermissionSettings(), false);

  let status = 'not-determined';
  let requestCalls = 0;
  const openedUrls: string[] = [];
  const macCtrl = createNetworkIdentityPermissionController({
    platform: 'darwin',
    getMacPermissionStatus: () => status,
    requestMacPermission: () => {
      requestCalls++;
      status = 'authorized';
      return status;
    },
    openSettingsUrl: async (url) => {
      openedUrls.push(url);
    },
  });
  assert.deepEqual(macCtrl.getPermissionState(), {
    status: 'not-determined',
    requiresPermission: true,
    canRequest: true,
    canOpenSettings: true,
  });
  assert.deepEqual(macCtrl.requestPermission(), {
    status: 'authorized',
    requiresPermission: false,
    canRequest: false,
    canOpenSettings: false,
  });
  assert.equal(requestCalls, 1);

  for (const deniedStatus of ['denied', 'disabled', 'restricted']) {
    status = deniedStatus;
    assert.deepEqual(macCtrl.getPermissionState(), {
      status: deniedStatus,
      requiresPermission: true,
      canRequest: false,
      canOpenSettings: true,
    });
  }
  status = 'unavailable';
  assert.deepEqual(macCtrl.getPermissionState(), {
    status: 'unavailable',
    requiresPermission: true,
    canRequest: false,
    canOpenSettings: false,
  });
  assert.equal(await macCtrl.openPermissionSettings(), true);
  assert.deepEqual(openedUrls, [MAC_LOCATION_SETTINGS_URL]);

  // 主进程注册 macOS 原生提供者后，默认 getter 与权限读取即时生效
  try {
    registerMacNetworkIdentityProvider({
      getIdentity: async () => wifiSnapshot,
      getPermissionStatus: () => 'authorized',
      requestPermission: () => 'authorized',
    });
    const get = createNetworkIdentityGetter({
      platform: 'darwin',
      runCommand: async () => {
        assert.fail('不应执行外部命令');
      },
    });
    assert.equal(await get(), hashNetworkIdentity('darwin', wifiSnapshot));
    const registeredCtrl = createNetworkIdentityPermissionController({ platform: 'darwin' });
    assert.equal(registeredCtrl.getPermissionState().status, 'authorized');
  } finally {
    registerMacNetworkIdentityProvider(null);
  }
});

test('Windows 与 macOS 网络识别均走系统原生接口，IPC、preload 与 Info.plist 权限声明齐备', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const networkSource = read('../src/main/networkIdentity.ts');
  assert.doesNotMatch(networkSource, /\bpwsh\b|powershell/i);
  assert.doesNotMatch(networkSource, /\/sbin\/route|\/usr\/sbin\/networksetup/);
  const settingsSource = read('../src/main/ipc/settings.ts');
  assert.match(settingsSource, /registerWindowsNetworkIdentityReader\(/);
  assert.match(settingsSource, /registerMacNetworkIdentityProvider\(/);
  assert.match(settingsSource, /getNativeNetworkIdentity\(\)/);
  assert.match(settingsSource, /getNativeMacNetworkIdentity\(\)/);
  assert.match(
    settingsSource,
    /registerHandler\('network:get-identity', \(\) => getCurrentNetworkIdentity\(\)\)/,
  );
  assert.match(settingsSource, /registerHandler\('network:get-identity-permission'/);
  assert.match(settingsSource, /registerHandler\('network:request-identity-permission'/);
  assert.match(settingsSource, /registerHandler\('network:open-identity-permission-settings'/);
  const preloadSource = read('../src/preload/index.ts');
  assert.match(
    preloadSource,
    /getIdentity: \(\) => ipcRenderer\.invoke\('network:get-identity'\) as Promise<string \| null>/,
  );
  assert.match(preloadSource, /getIdentityPermission:/);
  assert.match(preloadSource, /requestIdentityPermission:/);
  assert.match(preloadSource, /openIdentityPermissionSettings:/);
  const rendererTypes = read('../src/renderer/electron.d.ts');
  assert.match(rendererTypes, /network\?: \{\s*getIdentity: \(\) => Promise<string \| null>/);
  assert.match(rendererTypes, /getIdentityPermission\?:/);
  assert.match(rendererTypes, /requestIdentityPermission\?:/);
  assert.match(rendererTypes, /openIdentityPermissionSettings\?:/);
  const pkg = JSON.parse(read('../package.json'));
  assert.ok(
    typeof pkg.build?.mac?.extendInfo?.NSLocationUsageDescription === 'string' &&
      pkg.build.mac.extendInfo.NSLocationUsageDescription.length > 0,
    'macOS 打包清单必须声明 NSLocationUsageDescription 才能触发定位权限弹窗',
  );
});
