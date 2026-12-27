import { randomInt } from 'node:crypto';
import net from 'node:net';
import { domainToASCII } from 'node:url';

// RFC 8484 DNS 报文的编解码。保持纯函数，便于 node --test 直接验证。

const DNS_TYPE_A = 1;
const DNS_TYPE_AAAA = 28;
export const DNS_TYPE_HTTPS = 65;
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
  /** HTTPS(SVCB) ServiceMode 记录中按优先级排序的首个可用 ECHConfigList；仅在非空时携带。 */
  echConfig?: Buffer;
  /** 同一 origin 下全部候选 ECHConfigList（priority 升序），供底层不支持首选项时按序回退。 */
  echConfigs?: Buffer[];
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
const readDnsName = (
  buffer: Buffer,
  offset: number,
  allowCompression = true,
): { name: string; nextOffset: number } => {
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
      if (!allowCompression || cursor + 2 > buffer.length) throw new Error('DNS 响应截断');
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

/**
 * 解析 RFC 9460/9848 HTTPS ServiceMode 的 SvcParams，提取 ECHConfigList。
 * 只接受本 origin 在 443 端口的 ServiceMode 绑定：target 非空（别名形式）或端口/ALPN/mandatory
 * 不满足条件时视为不可用（清空 config），不将其当作切换路由或回退其它域名的许可。
 * 报文结构非法时抛错；owner 需为原始小写域名（根目标名为空字符串）。
 */
const readHttpsService = (
  buffer: Buffer,
  dataOffset: number,
  end: number,
  owner: string,
): { priority: number; config: Buffer | null } => {
  if (end - dataOffset < 3) throw new Error('DoH 响应报文无效');
  const priority = buffer.readUInt16BE(dataOffset);
  let cursor = dataOffset + 2;
  const target = readDnsName(buffer, cursor, false);
  cursor = target.nextOffset;
  if (cursor > end) throw new Error('DoH 响应报文无效');

  let usable = priority !== 0 && (target.name === '' || target.name === owner);
  let http11 = false;
  let config: Buffer | null = null;
  let lastKey = -1;
  const keys = new Set<number>();
  const mandatory = new Set<number>();

  while (cursor < end) {
    if (end - cursor < 4) throw new Error('DoH 响应报文无效');
    const key = buffer.readUInt16BE(cursor);
    const size = buffer.readUInt16BE(cursor + 2);
    cursor += 4;
    if (key <= lastKey || key === 65535 || cursor + size > end) {
      throw new Error('DoH 响应报文无效');
    }
    lastKey = key;
    keys.add(key);
    const paramsEnd = cursor + size;
    switch (key) {
      case 0: {
        // mandatory：内部键必须严格递增且成对出现
        if (size === 0 || size % 2 !== 0) throw new Error('DoH 响应报文无效');
        let previous = 0;
        for (let pos = cursor; pos < paramsEnd; pos += 2) {
          const required = buffer.readUInt16BE(pos);
          if (required <= previous) throw new Error('DoH 响应报文无效');
          previous = required;
          mandatory.add(required);
          if (required > 3 && required !== 5) usable = false;
        }
        break;
      }
      case 1: {
        // alpn：非空协议列表，确认是否包含 http/1.1
        if (size === 0) throw new Error('DoH 响应报文无效');
        for (let pos = cursor; pos < paramsEnd;) {
          const length = buffer[pos];
          pos += 1;
          if (length === 0 || pos + length > paramsEnd) throw new Error('DoH 响应报文无效');
          if (buffer.subarray(pos, pos + length).toString('ascii') === 'http/1.1') http11 = true;
          pos += length;
        }
        break;
      }
      case 2:
        // no-default-alpn：必须为空值且配合 alpn 使用
        if (size !== 0 || !keys.has(1)) throw new Error('DoH 响应报文无效');
        usable = usable && http11;
        break;
      case 3:
        // port：必须为 443
        if (size !== 2) throw new Error('DoH 响应报文无效');
        usable = usable && buffer.readUInt16BE(cursor) === 443;
        break;
      case 5: {
        // ech：保留带长度前缀的 ECHConfigList 供 rustls 使用
        if (size < 6 || buffer.readUInt16BE(cursor) !== size - 2) {
          throw new Error('DoH 响应报文无效');
        }
        for (let pos = cursor + 2; pos < paramsEnd;) {
          if (pos + 4 > paramsEnd) throw new Error('DoH 响应报文无效');
          pos += 4 + buffer.readUInt16BE(pos + 2);
          if (pos > paramsEnd) throw new Error('DoH 响应报文无效');
        }
        config = buffer.subarray(cursor, paramsEnd);
        break;
      }
      default:
        break;
    }
    cursor = paramsEnd;
  }

  for (const required of mandatory) {
    if (!keys.has(required)) throw new Error('DoH 响应报文无效');
  }
  return { priority, config: usable ? config : null };
};

/** 解析 HTTPS(65) 响应：按 CNAME 链归属挑选 priority 最小且可用的 ECH 配置。 */
const parseHttpsResponse = (
  buffer: Buffer,
  answerCount: number,
  offsetAfterQuestions: number,
  questionName: string,
): ParsedDnsResponse => {
  interface HttpsRecord {
    owner: string;
    alias: string | null;
    ttl: number;
    priority: number;
    config: Buffer | null;
  }
  const records: HttpsRecord[] = [];
  let cursor = offsetAfterQuestions;
  const totalRecords = answerCount + buffer.readUInt16BE(8) + buffer.readUInt16BE(10);
  for (let index = 0; index < totalRecords; index += 1) {
    const ownerInfo = readDnsName(buffer, cursor);
    cursor = ownerInfo.nextOffset;
    if (cursor + 10 > buffer.length) throw new Error('DNS 响应截断');
    const recordType = buffer.readUInt16BE(cursor);
    const recordClass = buffer.readUInt16BE(cursor + 2);
    const ttl = buffer.readUInt32BE(cursor + 4);
    const size = buffer.readUInt16BE(cursor + 8);
    const dataOffset = cursor + 10;
    const end = dataOffset + size;
    if (end > buffer.length) throw new Error('DNS 响应截断');
    if (index < answerCount && recordClass === DNS_CLASS_IN) {
      if (recordType === 5) {
        const alias = readDnsName(buffer, dataOffset);
        if (alias.nextOffset !== end) throw new Error('DoH 响应报文无效');
        records.push({
          owner: ownerInfo.name,
          alias: alias.name,
          ttl,
          priority: 0,
          config: null,
        });
      } else if (recordType === DNS_TYPE_HTTPS) {
        const service = readHttpsService(buffer, dataOffset, end, ownerInfo.name);
        records.push({
          owner: ownerInfo.name,
          alias: null,
          ttl,
          priority: service.priority,
          config: service.config,
        });
      }
      // Answer 段中 RRSIG(46) 等合法附加记录（如 DNSSEC 签名）直接跳过，与 A/AAAA 解析口径一致。
    }
    cursor = end;
  }
  if (cursor !== buffer.length) throw new Error('DoH 响应报文无效');

  const owners = new Set<string>([questionName]);
  for (let step = 0; step < records.length; step += 1) {
    let added = false;
    for (const record of records) {
      if (!record.alias || !owners.has(record.owner) || owners.has(record.alias)) continue;
      owners.add(record.alias);
      added = true;
    }
    if (!added) break;
  }

  let aliasTtlSeconds = CACHE_MAX_TTL_SECONDS;
  const candidates: Array<{ priority: number; config: Buffer; ttl: number }> = [];
  for (const record of records) {
    if (!owners.has(record.owner)) continue;
    if (record.alias) {
      aliasTtlSeconds = Math.min(aliasTtlSeconds, record.ttl);
    } else if (record.config) {
      candidates.push({ priority: record.priority, config: record.config, ttl: record.ttl });
    }
  }
  if (candidates.length === 0) {
    return { addresses: [], ttlSeconds: NEGATIVE_CACHE_TTL_SECONDS };
  }
  // sort 在现代 JS 中为稳定排序：同 priority 保持报文原始顺序。
  candidates.sort((a, b) => a.priority - b.priority);
  const echConfigs = candidates.map((item) => item.config);
  const ttlSeconds = candidates.reduce(
    (minTtl, item) => Math.min(minTtl, item.ttl),
    aliasTtlSeconds,
  );
  return { addresses: [], ttlSeconds, echConfig: echConfigs[0], echConfigs };
};

/** 解析 DoH 响应，提取 A/AAAA 或 HTTPS ECH 记录与 TTL；传入 expected 时严格校验事务 ID 与问题段。 */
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
  if (firstQuestion?.type === DNS_TYPE_HTTPS) {
    return parseHttpsResponse(buffer, answerCount, offset, firstQuestion.name);
  }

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
