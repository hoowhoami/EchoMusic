import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeDohQuery, normalizeDohHost, parseDohResponse } from '../src/main/dohProtocol.ts';

const buildResponse = (records: Array<{ type: number; ttl: number; data: number[] }>) => {
  const buffer: number[] = [0, 0, 0x81, 0x80, 0, 1, 0, records.length, 0, 0, 0, 0];
  buffer.push(7, ...Buffer.from('example'), 3, ...Buffer.from('com'), 0);
  buffer.push(0, 1, 0, 1);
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

test('构造单问题 A 查询报文', () => {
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

test('NXDOMAIN 返回空地址与负缓存 TTL', () => {
  const response = Buffer.from([0, 0, 0x81, 0x83, 0, 0, 0, 0, 0, 0, 0, 0]);
  const parsed = parseDohResponse(response);
  assert.deepEqual(parsed.addresses, []);
  assert.equal(parsed.ttlSeconds, 15);
});

test('IPv6 字面量剥离方括号并识别为字面量而非域名', () => {
  assert.deepEqual(normalizeDohHost('[::1]'), { name: '::1', literalFamily: 6 });
  assert.deepEqual(normalizeDohHost('::1'), { name: '::1', literalFamily: 6 });
  assert.deepEqual(normalizeDohHost('127.0.0.1'), { name: '127.0.0.1', literalFamily: 4 });
  assert.deepEqual(normalizeDohHost('Example.COM.'), { name: 'example.com', literalFamily: 0 });
});
