import { randomInt } from 'node:crypto';
import net from 'node:net';
import { domainToASCII } from 'node:url';

// RFC 8484 DNS 报文的编解码。保持纯函数，便于 node --test 直接验证。

const DNS_TYPE_A = 1;
const DNS_TYPE_AAAA = 28;
const DNS_CLASS_IN = 1;
const DNS_RCODE_NXDOMAIN = 3;
const DNS_FLAG_TRUNCATED = 0x0200;
const CACHE_MAX_TTL_SECONDS = 3600;
export const NEGATIVE_CACHE_TTL_SECONDS = 15;

export interface DohAddress {
  address: string;
  family: number;
}

export interface ParsedDnsResponse {
  addresses: DohAddress[];
  ttlSeconds: number;
}

/** 响应必须匹配的查询信息；encodeDohQuery 的随机事务 ID 用 buffer.readUInt16BE(0) 获取。 */
export interface DohResponseExpectation {
  id?: number;
  name?: string;
  type?: number;
}

export interface NormalizedDohHost {
  /** 统一为小写 ASCII/Punycode 的域名；IP 字面量时为其规范化文本。 */
  name: string;
  /** 0 表示域名；4/6 表示 IPv4/IPv6 字面量。 */
  literalFamily: number;
}

/** 归一化 DoH 查询目标：先剥离 IPv6 方括号，避免把 [::1] 当成域名查询。 */
export const normalizeDohHost = (hostname: string): NormalizedDohHost => {
  const raw = String(hostname ?? '')
    .trim()
    .replace(/\.$/, '');
  const unbracketed = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  const literalFamily = net.isIP(unbracketed);
  if (literalFamily) return { name: unbracketed, literalFamily };
  return { name: domainToASCII(raw).toLowerCase(), literalFamily: 0 };
};

const writeDnsName = (buffer: Buffer, offset: number, name: string): number => {
  let cursor = offset;
  for (const label of name.split('.')) {
    const bytes = Buffer.from(label, 'ascii');
    if (!bytes.length || bytes.length > 63) throw new Error(`DNS 标签非法：${name}`);
    buffer[cursor++] = bytes.length;
    bytes.copy(buffer, cursor);
    cursor += bytes.length;
  }
  buffer[cursor++] = 0;
  return cursor;
};

/** 构造单问题 DNS 查询报文（A/AAAA）。 */
export const encodeDohQuery = (hostname: string, type: number): Buffer => {
  const name = domainToASCII(hostname.replace(/\.$/, '')).toLowerCase();
  if (!name || name.length > 253) throw new Error(`DNS 域名非法：${hostname}`);
  const labels = name.split('.');
  const nameLength = labels.reduce((total, label) => total + label.length + 1, 1);
  const buffer = Buffer.alloc(12 + nameLength + 4);
  buffer.writeUInt16BE(randomInt(0, 0x10000), 0);
  buffer.writeUInt16BE(0x0100, 2); // RD=1：递归查询
  buffer.writeUInt16BE(1, 4); // QDCOUNT
  let offset = writeDnsName(buffer, 12, name);
  buffer.writeUInt16BE(type, offset);
  offset += 2;
  buffer.writeUInt16BE(DNS_CLASS_IN, offset);
  return buffer;
};

const skipDnsName = (buffer: Buffer, offset: number): number => {
  let cursor = offset;
  for (;;) {
    if (cursor >= buffer.length) throw new Error('DNS 响应截断');
    const length = buffer[cursor];
    if (length === 0) return cursor + 1;
    if ((length & 0xc0) === 0xc0) {
      if (cursor + 2 > buffer.length) throw new Error('DNS 响应截断');
      return cursor + 2;
    }
    cursor += 1 + length;
  }
};

/** 读取完整域名并解压压缩指针，返回小写域名与问题段之后的位置。 */
const readDnsName = (buffer: Buffer, offset: number): { name: string; nextOffset: number } => {
  const labels: string[] = [];
  let cursor = offset;
  let nextOffset = -1;
  let jumps = 0;
  const visited = new Set<number>();
  for (;;) {
    if (cursor >= buffer.length) throw new Error('DNS 响应截断');
    const length = buffer[cursor];
    if (length === 0) {
      if (nextOffset < 0) nextOffset = cursor + 1;
      break;
    }
    if ((length & 0xc0) === 0xc0) {
      if (cursor + 2 > buffer.length) throw new Error('DNS 响应截断');
      const pointer = ((length & 0x3f) << 8) | buffer[cursor + 1];
      if (nextOffset < 0) nextOffset = cursor + 2;
      jumps += 1;
      if (jumps > 32 || pointer >= buffer.length || visited.has(pointer)) {
        throw new Error('DNS 响应指针非法');
      }
      visited.add(pointer);
      cursor = pointer;
      continue;
    }
    if ((length & 0xc0) !== 0) throw new Error('DNS 响应标签非法');
    if (cursor + 1 + length > buffer.length) throw new Error('DNS 响应截断');
    labels.push(buffer.subarray(cursor + 1, cursor + 1 + length).toString('ascii'));
    cursor += 1 + length;
  }
  return { name: labels.join('.').toLowerCase(), nextOffset };
};

const normalizeQuestionName = (name: string): string =>
  domainToASCII(String(name).replace(/\.$/, '')).toLowerCase();

const formatIpv6 = (bytes: Buffer): string => {
  const groups: number[] = [];
  for (let index = 0; index < 16; index += 2) groups.push(bytes.readUInt16BE(index));
  let bestStart = -1;
  let bestLength = 0;
  for (let index = 0; index < groups.length; index += 1) {
    if (groups[index] !== 0) continue;
    let length = 0;
    while (index + length < groups.length && groups[index + length] === 0) length += 1;
    if (length > bestLength) {
      bestStart = index;
      bestLength = length;
    }
    index += length - 1;
  }
  if (bestLength < 2) return groups.map((group) => group.toString(16)).join(':');
  const left = groups
    .slice(0, bestStart)
    .map((group) => group.toString(16))
    .join(':');
  const right = groups
    .slice(bestStart + bestLength)
    .map((group) => group.toString(16))
    .join(':');
  return `${left}::${right}`;
};

/** 解析 DoH 响应，提取 A/AAAA 记录与最小 TTL；传入 expected 时会严格校验事务 ID 与问题段。 */
export const parseDohResponse = (
  buffer: Buffer,
  expected?: DohResponseExpectation,
): ParsedDnsResponse => {
  if (buffer.length < 12) throw new Error('DNS 响应过短');
  const id = buffer.readUInt16BE(0);
  if (expected?.id !== undefined && id !== expected.id) {
    throw new Error(`DoH 响应事务 ID 不匹配（期望 ${expected.id}，实际 ${id}）`);
  }
  const flags = buffer.readUInt16BE(2);
  if ((flags & 0x8000) === 0) throw new Error('DNS 响应缺少 QR 标志');
  if ((flags & DNS_FLAG_TRUNCATED) !== 0) throw new Error('DNS 响应被截断（TC 标志）');

  const questionCount = buffer.readUInt16BE(4);
  const answerCount = buffer.readUInt16BE(6);
  let offset = 12;
  let firstQuestion: { name: string; type: number } | null = null;
  for (let index = 0; index < questionCount; index += 1) {
    const question = readDnsName(buffer, offset);
    if (question.nextOffset + 4 > buffer.length) throw new Error('DNS 响应截断');
    const questionType = buffer.readUInt16BE(question.nextOffset);
    if (index === 0) firstQuestion = { name: question.name, type: questionType };
    offset = question.nextOffset + 4;
  }
  if (expected && (expected.name !== undefined || expected.type !== undefined)) {
    if (!firstQuestion) throw new Error('DNS 响应缺少问题段');
    if (expected.name !== undefined) {
      const expectedName = normalizeQuestionName(expected.name);
      if (firstQuestion.name !== expectedName) {
        throw new Error(
          `DoH 响应问题域名不匹配（期望 ${expectedName}，实际 ${firstQuestion.name}）`,
        );
      }
    }
    if (expected.type !== undefined && firstQuestion.type !== expected.type) {
      throw new Error(
        `DoH 响应问题类型不匹配（期望 ${expected.type}，实际 ${firstQuestion.type}）`,
      );
    }
  }

  const rcode = flags & 0x000f;
  if (rcode === DNS_RCODE_NXDOMAIN) {
    return { addresses: [], ttlSeconds: NEGATIVE_CACHE_TTL_SECONDS };
  }
  if (rcode !== 0) throw new Error(`DoH 查询失败（RCODE ${rcode}）`);

  const addresses: DohAddress[] = [];
  let ttlSeconds = CACHE_MAX_TTL_SECONDS;
  for (let index = 0; index < answerCount; index += 1) {
    offset = skipDnsName(buffer, offset);
    if (offset + 10 > buffer.length) throw new Error('DNS 响应截断');
    const type = buffer.readUInt16BE(offset);
    const recordClass = buffer.readUInt16BE(offset + 2);
    const ttl = buffer.readUInt32BE(offset + 4);
    const dataLength = buffer.readUInt16BE(offset + 8);
    const dataOffset = offset + 10;
    if (dataOffset + dataLength > buffer.length) throw new Error('DNS 响应截断');
    if (recordClass === DNS_CLASS_IN) {
      if (type === DNS_TYPE_A && dataLength === 4) {
        addresses.push({
          address: Array.from(buffer.subarray(dataOffset, dataOffset + 4)).join('.'),
          family: 4,
        });
        ttlSeconds = Math.min(ttlSeconds, ttl);
      } else if (type === DNS_TYPE_AAAA && dataLength === 16) {
        addresses.push({
          address: formatIpv6(buffer.subarray(dataOffset, dataOffset + 16)),
          family: 6,
        });
        ttlSeconds = Math.min(ttlSeconds, ttl);
      }
    }
    offset = dataOffset + dataLength;
  }
  return { addresses, ttlSeconds };
};
