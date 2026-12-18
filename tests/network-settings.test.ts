import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addProxyCredentialsToUrl,
  DEFAULT_NETWORK_SETTINGS,
  getNetworkProxyValidationError,
  getNetworkSettingsDohError,
  getNetworkSettingsValidationError,
  isKugouHost,
  isKugouRequestUrl,
  normalizeDohUrl,
  normalizeNetworkSettings,
  normalizeProxyPacScript,
  normalizeProxyRules,
  normalizeUserAgent,
  parseElectronResolvedProxy,
  resolveNetworkDohUrl,
  resolveNetworkDohUrls,
  writeUserAgentHeader,
  type NetworkSettings,
} from '../src/shared/network.ts';

test('defaults to direct connection and keeps timeouts independent', () => {
  assert.deepEqual(normalizeNetworkSettings(undefined), DEFAULT_NETWORK_SETTINGS);
  assert.deepEqual(
    normalizeNetworkSettings({ kugouApiTimeoutSecs: 17, playerNetworkTimeoutSecs: 41 }),
    { ...DEFAULT_NETWORK_SETTINGS, kugouApiTimeoutSecs: 17, playerNetworkTimeoutSecs: 41 },
  );
});

test('安全 DNS 仅接受 HTTPS DoH 地址并解析内置服务商', () => {
  assert.equal(DEFAULT_NETWORK_SETTINGS.dohProvider, 'system');
  assert.equal(DEFAULT_NETWORK_SETTINGS.dohCustomUrl, '');
  assert.deepEqual(resolveNetworkDohUrls(DEFAULT_NETWORK_SETTINGS), []);
  assert.equal(resolveNetworkDohUrl(DEFAULT_NETWORK_SETTINGS), null);
  const alidns = normalizeNetworkSettings({ dohProvider: 'alidns' });
  assert.equal(alidns.dohProvider, 'alidns');
  // 内置地址刻意把 IP 字面量排在域名前：首个地址不依赖系统 DNS 做引导解析。
  assert.deepEqual(resolveNetworkDohUrls(alidns), [
    'https://223.5.5.5/dns-query',
    'https://dns.alidns.com/dns-query',
    'https://223.6.6.6/dns-query',
  ]);
  assert.equal(resolveNetworkDohUrl(alidns), 'https://223.5.5.5/dns-query');
  assert.equal(
    normalizeDohUrl('https://dns.example.com/dns-query'),
    'https://dns.example.com/dns-query',
  );
  assert.equal(normalizeDohUrl('http://dns.example.com/dns-query'), '');
  assert.equal(normalizeDohUrl('https://user:pass@dns.example.com/dns-query'), '');
  assert.equal(normalizeDohUrl('https://dns.example.com/dns-query#fragment'), '');
  assert.equal(normalizeDohUrl('https://dns.example.com/dns-query{?dns}'), '');
  assert.equal(normalizeDohUrl('not a url'), '');

  const cloudflare = normalizeNetworkSettings({ dohProvider: 'cloudflare' });
  assert.equal(cloudflare.dohProvider, 'cloudflare');
  assert.deepEqual(resolveNetworkDohUrls(cloudflare), [
    'https://1.1.1.1/dns-query',
    'https://cloudflare-dns.com/dns-query',
    'https://1.0.0.1/dns-query',
  ]);
  assert.deepEqual(resolveNetworkDohUrls(normalizeNetworkSettings({ dohProvider: 'system' })), []);
  const disabled = normalizeNetworkSettings({ dohProvider: 'off' });
  assert.equal(disabled.dohProvider, 'off');
  assert.deepEqual(resolveNetworkDohUrls(disabled), []);

  const custom = normalizeNetworkSettings({
    dohProvider: 'custom',
    dohCustomUrl: ' https://dns.example.com/dns-query ',
  });
  assert.equal(custom.dohCustomUrl, 'https://dns.example.com/dns-query');
  assert.deepEqual(resolveNetworkDohUrls(custom), ['https://dns.example.com/dns-query']);
  assert.equal(getNetworkSettingsValidationError(custom), null);

  const invalidCustom = normalizeNetworkSettings({
    dohProvider: 'custom',
    dohCustomUrl: 'http://x',
  });
  assert.ok(getNetworkSettingsValidationError(invalidCustom)?.includes('HTTPS'));
  assert.equal(normalizeNetworkSettings({ dohProvider: 'unknown' }).dohProvider, 'system');
});

test('preserves all Electron proxy modes and mode-specific fields', () => {
  const settings = normalizeNetworkSettings({
    proxyMode: 'fixed_servers',
    proxyPacScript: 'https://config.example/proxy.pac?tenant=echo',
    proxyRules:
      'http=proxy.example:80;https=https://secure.example:443;socks=socks5://127.0.0.1:1080',
    proxyUsername: ' user ',
    proxyBypassRules: ' <local>; localhost, *.lan ',
  });
  assert.equal(settings.proxyMode, 'fixed_servers');
  assert.equal(settings.proxyPacScript, 'https://config.example/proxy.pac?tenant=echo');
  assert.equal(
    settings.proxyRules,
    'http=proxy.example:80;https=https://secure.example:443;socks=socks5://127.0.0.1:1080',
  );
  assert.equal(settings.proxyUsername, 'user');
  assert.equal(settings.proxyBypassRules, '<local>,localhost,*.lan');
  assert.equal(normalizeProxyRules('proxy:80,direct://'), 'proxy:80,direct://');
  assert.equal(
    normalizeProxyRules('http=proxy:80;https=https://secure:443'),
    'http=proxy:80;https=https://secure:443',
  );
  assert.equal(normalizeProxyRules('invalid=proxy:80'), '');
  assert.equal(normalizeProxyRules('http://user:pass@proxy:80'), '');
  assert.equal(normalizeProxyRules('http://proxy:80/path'), '');
  assert.equal(normalizeProxyPacScript('file:///tmp/proxy.pac'), 'file:///tmp/proxy.pac');
});

test('unknown modes fall back to direct without inferring a configuration', () => {
  const settings = normalizeNetworkSettings({ proxyMode: 'unsupported', arbitrary: 'proxy:80' });
  assert.equal(settings.proxyMode, 'direct');
  assert.equal(settings.proxyRules, '');
});

test('normalizes custom user agent and rejects values unsafe for request headers', () => {
  assert.equal(DEFAULT_NETWORK_SETTINGS.userAgent, '');
  assert.equal(DEFAULT_NETWORK_SETTINGS.kugouUserAgent, '');
  assert.equal(DEFAULT_NETWORK_SETTINGS.playerUserAgent, '');
  const normalized = normalizeNetworkSettings({
    userAgent: '  GlobalUA/1.0  ',
    kugouUserAgent: ' KugouUA/2.0 ',
    playerUserAgent: ' PlayerUA/3.0 ',
  });
  assert.equal(normalized.userAgent, 'GlobalUA/1.0');
  assert.equal(normalized.kugouUserAgent, 'KugouUA/2.0');
  assert.equal(normalized.playerUserAgent, 'PlayerUA/3.0');
  assert.equal(
    normalizeNetworkSettings({ userAgent: '  EchoTest/1.0 (Windows NT 10.0)  ' }).userAgent,
    'EchoTest/1.0 (Windows NT 10.0)',
  );
  assert.equal(normalizeUserAgent(''), '');
  assert.equal(normalizeUserAgent('bad\nagent'), '');
  assert.equal(normalizeUserAgent('中文 UA'), '');
  assert.equal(normalizeUserAgent('a'.repeat(1025)), '');
  assert.equal(normalizeUserAgent('a'.repeat(1024)), 'a'.repeat(1024));
  assert.equal(getNetworkSettingsValidationError(DEFAULT_NETWORK_SETTINGS), null);
});

test('writes custom user agent into plain and axios-style header objects', () => {
  const plain: Record<string, string> = {};
  writeUserAgentHeader(plain, 'EchoTest/1.0');
  assert.equal(plain['User-Agent'], 'EchoTest/1.0');

  const axiosLike = {
    'User-Agent': 'Android15-default',
    set(key: string, value: string) {
      this[key] = value;
    },
  };
  writeUserAgentHeader(axiosLike, 'EchoTest/2.0');
  assert.equal(axiosLike['User-Agent'], 'EchoTest/2.0');

  // 空 UA 不得写入，保持上游默认行为
  const untouched: Record<string, string> = { 'User-Agent': 'Android15-default' };
  writeUserAgentHeader(untouched, '');
  assert.equal(untouched['User-Agent'], 'Android15-default');
  writeUserAgentHeader(undefined, 'EchoTest/3.0');
});

test('requires the mode-specific PAC URL or manual rules', () => {
  assert.equal(
    getNetworkSettingsValidationError({
      ...DEFAULT_NETWORK_SETTINGS,
      proxyMode: 'pac_script',
    }),
    'PAC 脚本地址无效',
  );
  assert.equal(
    getNetworkSettingsValidationError({
      ...DEFAULT_NETWORK_SETTINGS,
      proxyMode: 'fixed_servers',
    }),
    '手动代理规则无效',
  );
  assert.equal(
    getNetworkSettingsValidationError({
      ...DEFAULT_NETWORK_SETTINGS,
      proxyMode: 'auto_detect',
    }),
    null,
  );
});

test('代理与安全 DNS 的校验可以分别获取，组合校验仍以代理问题优先', () => {
  const invalidBoth: NetworkSettings = {
    ...DEFAULT_NETWORK_SETTINGS,
    proxyMode: 'pac_script',
    dohProvider: 'custom',
  };
  assert.equal(getNetworkProxyValidationError(invalidBoth), 'PAC 脚本地址无效');
  assert.equal(
    getNetworkSettingsDohError(invalidBoth),
    '自定义 DoH 地址无效：仅支持 HTTPS 的 RFC 8484 地址，不支持明文 DNS',
  );
  assert.equal(getNetworkSettingsValidationError(invalidBoth), 'PAC 脚本地址无效');
  const dohOnly: NetworkSettings = { ...DEFAULT_NETWORK_SETTINGS, dohProvider: 'custom' };
  assert.equal(getNetworkProxyValidationError(dohOnly), null);
  assert.equal(
    getNetworkSettingsValidationError(dohOnly),
    '自定义 DoH 地址无效：仅支持 HTTPS 的 RFC 8484 地址，不支持明文 DNS',
  );
  assert.equal(getNetworkSettingsDohError(DEFAULT_NETWORK_SETTINGS), null);
});

test('parses Chromium PAC results into ordered native proxy candidates', () => {
  assert.deepEqual(
    parseElectronResolvedProxy(
      'HTTPS secure.example:443; PROXY proxy.example:80; SOCKS4 old.example:1080; SOCKS5 socks.example:1080; DIRECT',
    ),
    [
      'https://secure.example:443',
      'http://proxy.example:80',
      'socks4://old.example:1080',
      'socks5h://socks.example:1080',
      '',
    ],
  );
});

test('adds safely encoded credentials to native proxy schemes that support authentication', () => {
  const credentials = { username: 'user@corp', password: 'p:a/ss?#' };
  assert.equal(
    addProxyCredentialsToUrl('http://proxy.example:8080', credentials),
    'http://user%40corp:p%3Aa%2Fss%3F%23@proxy.example:8080/',
  );
  assert.equal(
    addProxyCredentialsToUrl('https://proxy.example:8443', credentials),
    'https://user%40corp:p%3Aa%2Fss%3F%23@proxy.example:8443/',
  );
  assert.equal(
    addProxyCredentialsToUrl('socks5h://proxy.example:1080', credentials),
    'socks5h://user%40corp:p%3Aa%2Fss%3F%23@proxy.example:1080',
  );
  assert.equal(
    addProxyCredentialsToUrl('socks5://proxy.example:1080', credentials),
    'socks5://user%40corp:p%3Aa%2Fss%3F%23@proxy.example:1080',
  );
  assert.equal(
    addProxyCredentialsToUrl('socks4://proxy.example:1080', credentials),
    'socks4://proxy.example:1080',
  );
});

test('limits kugou user agent injection to kugou-owned hosts', () => {
  assert.equal(isKugouHost('gateway.kugou.com'), true);
  assert.equal(isKugouHost('kugou.com'), true);
  assert.equal(isKugouHost('C1.KGIMG.COM'), true);
  assert.equal(isKugouHost('kugou.com.'), true);

  // 同实例上的第三方 OAuth 请求不得被酷狗 UA 覆盖
  assert.equal(isKugouRequestUrl('https://api.weixin.qq.com/cgi-bin/token'), false);
  assert.equal(isKugouRequestUrl('https://xui.ptlogin2.qq.com/ssl/ptqrlogin'), false);
  assert.equal(isKugouRequestUrl('https://openmobile.qq.com/oauth2.0/authorize'), false);
  // 相似域名不能被后缀匹配误判
  assert.equal(isKugouRequestUrl('https://notkugou.com/song'), false);
  assert.equal(isKugouRequestUrl('https://kugou.com.evil.test/song'), false);

  // 相对 URL 用 baseURL 解析
  assert.equal(isKugouRequestUrl('/song/url', 'https://gateway.kugou.com'), true);
  assert.equal(isKugouRequestUrl('/song/url', 'https://api.weixin.qq.com'), false);
  // 无法解析的地址按非酷狗处理，避免误注入
  assert.equal(isKugouRequestUrl(undefined, undefined), false);
  assert.equal(isKugouRequestUrl('/relative-only'), false);
});
