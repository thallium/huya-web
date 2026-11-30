// Minimal TARS/JCE framing for Huya's public, receive-only chat connection.
// Protocol field references: github.com/BacooTang/huya-danmu and yjqiang/danmu.
// No upstream runtime or generated client code is bundled.
const LIMIT = 2 * 1024 * 1024;
export class JceReader {
  constructor(input) {
    this.buffer = Buffer.from(input);
    if (this.buffer.length > LIMIT) throw Error('Chat frame is too large');
    this.offset = 0;
    this.fields = 0;
  }
  take(size) {
    if (!Number.isInteger(size) || size < 0 || this.offset + size > this.buffer.length) throw Error('Truncated chat frame');
    const data = this.buffer.subarray(this.offset, this.offset + size);
    this.offset += size;
    return data;
  }
  head() {
    const byte = this.take(1)[0];
    return {type: byte & 15, tag: byte >> 4 === 15 ? this.take(1)[0] : byte >> 4};
  }
  length(depth) {
    const count = this.value(this.head().type, depth);
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > LIMIT) throw Error('Invalid chat collection size');
    return count;
  }
  value(type, depth = 0) {
    if (depth > 24 || ++this.fields > 50000) throw Error('Chat frame nesting limit');
    switch (type) {
      case 0: return this.take(1).readInt8();
      case 1: return this.take(2).readInt16BE();
      case 2: return this.take(4).readInt32BE();
      case 3: return this.take(8).readBigInt64BE();
      case 4: return this.take(4).readFloatBE();
      case 5: return this.take(8).readDoubleBE();
      case 6: return this.take(this.take(1)[0]).toString('utf8');
      case 7: return this.take(this.take(4).readUInt32BE()).toString('utf8');
      case 8: {
        const count = this.length(depth + 1);
        if (count > 10000) throw Error('Chat map is too large');
        const entries = [];
        for (let i = 0; i < count; i++) entries.push([this.value(this.head().type, depth + 1), this.value(this.head().type, depth + 1)]);
        return entries;
      }
      case 9: {
        const count = this.length(depth + 1);
        if (count > 10000) throw Error('Chat list is too large');
        return Array.from({length: count}, () => this.value(this.head().type, depth + 1));
      }
      case 10: return this.record(true, depth + 1);
      case 12: return 0;
      case 13:
        if (this.head().type !== 0) throw Error('Invalid chat byte array');
        return this.take(this.length(depth + 1));
      default: throw Error('Unsupported chat field');
    }
  }
  record(nested = false, depth = 0) {
    const fields = Object.create(null);
    while (this.offset < this.buffer.length) {
      const head = this.head();
      if (head.type === 11) {
        if (!nested) throw Error('Unexpected chat struct end');
        return fields;
      }
      fields[head.tag] = this.value(head.type, depth);
    }
    if (nested) throw Error('Unterminated chat struct');
    return fields;
  }
}
const header = (tag, type) => tag < 15 ? Buffer.from([(tag << 4) | type]) : Buffer.from([240 | type, tag]);
export function jceInt(tag, input) {
  const value = BigInt(input);
  if (value === 0n) return header(tag, 12);
  const size = value >= -128n && value <= 127n ? 1 : value >= -32768n && value <= 32767n ? 2 : value >= -2147483648n && value <= 2147483647n ? 4 : 8;
  const bytes = Buffer.alloc(size);
  if (size === 8) bytes.writeBigInt64BE(value); else bytes.writeIntBE(Number(value), 0, size);
  return Buffer.concat([header(tag, {1: 0, 2: 1, 4: 2, 8: 3}[size]), bytes]);
}
export function jceString(tag, input) {
  const bytes = Buffer.from(input, 'utf8');
  if (bytes.length < 256) return Buffer.concat([header(tag, 6), Buffer.from([bytes.length]), bytes]);
  const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
  return Buffer.concat([header(tag, 7), length, bytes]);
}
export const jceBytes = (tag, value) => Buffer.concat([header(tag, 13), header(0, 0), jceInt(0, value.length), value]);
export const jceStruct = (tag, value) => Buffer.concat([header(tag, 10), value, header(0, 11)]);
export const jceList = (tag, values) => Buffer.concat([header(tag, 9), jceInt(0, values.length), ...values]);
export const command = (type, payload = Buffer.alloc(0)) => Buffer.concat([jceInt(0, type), jceBytes(1, payload)]);
export function registration(info) {
  return command(1, Buffer.concat([
    jceInt(0, info.uid), jceInt(1, 1), jceString(2, ''), jceString(3, ''),
    jceInt(4, info.tid), jceInt(5, info.sid), jceInt(6, info.uid), jceInt(7, 3),
  ]));
}
export function groupRegistration(uid) {
  return command(16, Buffer.concat([jceList(0, ['chat:' + uid, 'live:' + uid].map(value => jceString(0, value))), jceString(1, '')]));
}
function notice(input) {
  if (!Buffer.isBuffer(input)) return null;
  const fields = new JceReader(input).record();
  const user = fields[0];
  if (!user || typeof user !== 'object' || typeof fields[3] !== 'string' || !fields[3].trim()) return null;
  return {author: typeof user[2] === 'string' ? user[2].slice(0, 200) : 'Viewer', text: fields[3].slice(0, 2000)};
}
export function decodeChatFrame(input) {
  const frame = new JceReader(input).record();
  const messages = [];
  if (!Buffer.isBuffer(frame[1])) return {type: frame[0], messages};
  const payload = new JceReader(frame[1]).record();
  if (frame[0] === 7 && Number(payload[1]) === 1400) {
    const item = notice(payload[2]); if (item) messages.push(item);
  } else if (frame[0] === 22 && Array.isArray(payload[1])) {
    // WSPushMessage_V2 contains a vector of WSMsgItem structs.
    for (const push of payload[1]) {
      if (Number(push?.[0]) !== 1400) continue;
      const item = notice(push[1]); if (item) messages.push(item);
    }
  }
  return {type: frame[0], code: payload[0], messages};
}
