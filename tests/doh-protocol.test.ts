import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeDohQuery, normalizeDohHost, parseDohResponse } from '../src/main/dohProtocol.ts';

interface BuildRecord {
  type: number;
  ttl: number;
  data: number[];
}

interface BuildOptions {
  id?: number;
  name?: string;
  questionType?: number;
  flags?: number;
}

const encodeNameBytes = (name: string): number[] => {
  const bytes: number[] = [];
  for (const label of name.split('.')) bytes.push(label.length, ...Buffer.from(label, 'ascii'));
  bytes.push(0);
  return bytes;
};

const buildResponse = (records: BuildRecord[], options: BuildOptions = {}) => {
  const id = options.id ?? 0;
  const name = options.name ?? 'example.com';
  const questionType = options.questionType ?? 1;
  const flags = options.flags ?? 0x8180;
  const buffer: number[] = [
    (id >> 8) & 0xff,
    id & 0xff,
    (flags >> 8) & 0xff,
    flags & 0xff,
    0,
    1,
    0,
    records.length,
    0,
    0,
    0,
    0,
  ];
  buffer.push(...encodeNameBytes(name));
  buffer.push((questionType >> 8) & 0xff, questionType & 0xff, 0, 1);
  for (const record of records) {
    buffer.push(0xc0, 0x0c);
    buffer.push((record.type >> 8) & 0xff, record.type & 0xff);
    buffer.push(0, 1);
    buffer.push(
      (record.ttl >>> 24) & 0xff,
      (record.ttl >>> 16) & 0xff,
      (record.ttl >>> 8) & 0xff,
      record.ttl & 0xff,
    );
    buffer.push((record.data.length >> 8) & 0xff, record.data.length & 0xff);
    buffer.push(...record.data);
  }
  return Buffer.from(buffer);
};

test('构造单问题 A 查询报文并携带随机事务 ID', () => {
  const query = encodeDohQuery('example.com', 1);
  assert.equal(query.readUInt16BE(2), 0x0100);
  assert.equal(query.readUInt16BE(4), 1);
  assert.equal(query[12], 7);
  assert.deepEqual([...query.subarray(13, 20)], [...Buffer.from('example')]);
  assert.equal(query[20], 3);
  assert.deepEqual([...query.subarray(21, 24)], [...Buffer.from('com')]);
  assert.equal(query[24], 0);
  assert.equal(query.readUInt16BE(25), 1);
  assert.equal(query.readUInt16BE(27), 1);
  // 事务 ID 位于报文头部，用查询 ID 构造响应后必须能通过解析校验。
  const id = query.readUInt16BE(0);
  const response = buildResponse([{ type: 1, ttl: 60, data: [1, 2, 3, 4] }], {
    id,
    name: 'example.com',
    questionType: 1,
  });
  assert.deepEqual(parseDohResponse(response, { id, name: 'example.com', type: 1 }).addresses, [
    { address: '1.2.3.4', family: 4 },
  ]);
});

test('解析 A/AAAA 记录并取最小 TTL', () => {
  const response = buildResponse([
    { type: 1, ttl: 60, data: [93, 184, 216, 34] },
    {
      type: 28,
      ttl: 120,
      data: [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    },
  ]);
  const parsed = parseDohResponse(response);
  assert.deepEqual(parsed.addresses, [
    { address: '93.184.216.34', family: 4 },
    { address: '2001:db8::1', family: 6 },
  ]);
  assert.equal(parsed.ttlSeconds, 60);
});

test('传入 expected 时校验事务 ID、问题域名与类型', () => {
  const response = buildResponse([{ type: 1, ttl: 60, data: [1, 2, 3, 4] }], {
    id: 0x1234,
    name: 'Example.COM',
    questionType: 1,
  });
  const parsed = parseDohResponse(response, { id: 0x1234, name: 'example.com.', type: 1 });
  assert.deepEqual(parsed.addresses, [{ address: '1.2.3.4', family: 4 }]);

  assert.throws(
    () => parseDohResponse(response, { id: 0x1235 }),
    /事务 ID 不匹配/,
    '响应 ID 与查询不一致时必须拒绝',
  );
  assert.throws(
    () => parseDohResponse(response, { id: 0x1234, name: 'other.example' }),
    /问题域名不匹配/,
    '响应 qname 与查询不一致时必须拒绝',
  );
  assert.throws(
    () => parseDohResponse(response, { id: 0x1234, name: 'example.com', type: 28 }),
    /问题类型不匹配/,
    '响应 qtype 与查询不一致时必须拒绝',
  );
});

test('缺少问题段时 expected 校验失败', () => {
  const response = Buffer.from([0, 0, 0x81, 0x80, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.throws(() => parseDohResponse(response, { id: 0, name: 'example.com' }), /缺少问题段/);
});

test('CNAME 链后的 A 记录仍能解析并计入最小 TTL', () => {
  const response = buildResponse(
    [
      { type: 5, ttl: 300, data: encodeNameBytes('cdn.example.net') },
      { type: 1, ttl: 45, data: [203, 0, 113, 7] },
      { type: 1, ttl: 90, data: [203, 0, 113, 8] },
    ],
    { id: 7, name: 'www.example.com', questionType: 1 },
  );
  const parsed = parseDohResponse(response, { id: 7, name: 'www.example.com', type: 1 });
  assert.deepEqual(parsed.addresses, [
    { address: '203.0.113.7', family: 4 },
    { address: '203.0.113.8', family: 4 },
  ]);
  assert.equal(parsed.ttlSeconds, 45);
});

test('截断与非法报文全部拒绝', () => {
  assert.throws(() => parseDohResponse(Buffer.from([0, 0, 0])), /响应过短/);
  assert.throws(
    () => parseDohResponse(Buffer.from([0, 0, 0x81, 0x80, 0, 1, 0, 0, 0, 0, 0, 0])),
    /响应截断/,
    '问题段缺失必须拒绝',
  );

  const response = buildResponse([{ type: 1, ttl: 60, data: [1, 2, 3, 4] }]);
  assert.throws(() => parseDohResponse(response.subarray(0, response.length - 6)), /响应截断/);
  assert.throws(
    () => parseDohResponse(buildResponse([], { flags: 0x8380 })),
    /TC 标志/,
    'TC 截断标志必须拒绝，避免把不完整答案当成可用结果',
  );
});

test('NXDOMAIN 在 expected 校验通过后返回空地址与负缓存 TTL', () => {
  const response = buildResponse([], { id: 9, name: 'missing.example', flags: 0x8183 });
  const parsed = parseDohResponse(response, { id: 9, name: 'missing.example', type: 1 });
  assert.deepEqual(parsed.addresses, []);
  assert.equal(parsed.ttlSeconds, 15);
});

test('IPv6 字面量剥离方括号并识别为字面量而非域名', () => {
  assert.deepEqual(normalizeDohHost('[::1]'), { name: '::1', literalFamily: 6 });
  assert.deepEqual(normalizeDohHost('::1'), { name: '::1', literalFamily: 6 });
  assert.deepEqual(normalizeDohHost('127.0.0.1'), { name: '127.0.0.1', literalFamily: 4 });
  assert.deepEqual(normalizeDohHost('Example.COM.'), { name: 'example.com', literalFamily: 0 });
});
