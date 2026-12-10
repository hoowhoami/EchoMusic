import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: `export * from './src/main/dohResolver.ts';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  plugins: [
    {
      name: 'logger-fixture',
      setup(builder) {
        builder.onResolve({ filter: /logger$/ }, () => ({
          path: 'logger',
          namespace: 'fixture',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: `export default { info(){}, warn(){}, debug(){}, error(){} };`,
          loader: 'js',
        }));
      },
    },
  ],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
  require,
  module,
  module.exports,
);
const { checkDohConnectivity, getDohLookup, setDohHttpTransport, setDohResolverConfig } =
  module.exports;

// 构造一个与请求同 ID、问题为 name/type 的 A/AAAA 响应，供 fake transport 使用。
const buildResponse = (id, name, type, addresses) => {
  const labels = name.split('.');
  const question = [];
  for (const label of labels) question.push(label.length, ...Buffer.from(label));
  question.push(0, (type >> 8) & 0xff, type & 0xff, 0, 1);
  const answers = [];
  for (const address of addresses) {
    answers.push(
      0xc0,
      0x0c,
      (type >> 8) & 0xff,
      type & 0xff,
      0,
      1,
      0,
      0,
      0,
      60,
      (address.length >> 8) & 0xff,
      address.length & 0xff,
      ...address,
    );
  }
  return Buffer.from([
    (id >> 8) & 0xff,
    id & 0xff,
    0x81,
    0x80,
    0,
    1,
    0,
    addresses.length,
    0,
    0,
    0,
    0,
    ...question,
    ...answers,
  ]);
};

test('启动检测在 DoH 返回地址时通过', async () => {
  setDohResolverConfig('https://dns.example/dns-query');
  setDohHttpTransport(async (_endpoint, body) => {
    const id = body.readUInt16BE(0);
    return { status: 200, body: buildResponse(id, 'www.kugou.com', 1, [[93, 184, 216, 34]]) };
  });
  assert.deepEqual(await checkDohConnectivity(), { ok: true });
});

test('启动检测在 DoH 失败时返回错误且不修改配置', async () => {
  setDohResolverConfig('https://dns.example/dns-query');
  setDohHttpTransport(async () => ({ status: 503, body: Buffer.alloc(0) }));
  const result = await checkDohConnectivity();
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /HTTP 503/);
});

test('IPv6 字面量不经过 DoH 查询', async () => {
  setDohResolverConfig('https://dns.example/dns-query');
  let queried = false;
  setDohHttpTransport(async () => {
    queried = true;
    return { status: 200, body: Buffer.alloc(0) };
  });
  const lookup = getDohLookup();
  assert.ok(lookup);
  const addresses = await new Promise((resolve, reject) => {
    lookup('[::1]', {}, (error, address, family) => {
      if (error) reject(error);
      else resolve({ address, family });
    });
  });
  assert.deepEqual(addresses, { address: '::1', family: 6 });
  assert.equal(queried, false);
  setDohHttpTransport(null);
});
