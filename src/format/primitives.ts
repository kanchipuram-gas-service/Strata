/**
 * Low-level binary primitives for Strata:
 * - IEEE 802.3 CRC32 checksums
 * - Unsigned LEB128 varints & BigInt ZigZag encoding
 * - Bit packing for compact dictionary indices and booleans
 * - Deterministic Bloom filters for point-lookup skipping
 * - LZ-Fast (LZ4-style hash-table) block compression & decompression
 * - Growable ByteWriter & bounds-checked ByteReader
 */

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeUtf8(str: string): Uint8Array {
  return textEncoder.encode(str);
}

export function decodeUtf8(bytes: Uint8Array, start = 0, end = bytes.length): string {
  return textDecoder.decode(bytes.subarray(start, end));
}

/**
 * Fast string-to-UTF-8 helper that avoids TextEncoder overhead for short/medium ASCII strings.
 */
export function encodeStringFast(str: string): Uint8Array {
  const len = str.length;
  if (len <= 128) {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      const c = str.charCodeAt(i);
      if (c >= 0x80) return textEncoder.encode(str);
      out[i] = c;
    }
    return out;
  }
  return textEncoder.encode(str);
}

/**
 * Fast UTF-8-to-string helper that avoids TextDecoder overhead for ASCII byte slices.
 */
export function decodeStringFast(bytes: Uint8Array, start = 0, end = bytes.length): string {
  const len = end - start;
  if (len === 0) return '';
  if (len <= 64) {
    let allAscii = true;
    for (let i = start; i < end; i++) {
      if (bytes[i] >= 0x80) {
        allAscii = false;
        break;
      }
    }
    if (allAscii) {
      let s = '';
      for (let i = start; i < end; i++) {
        s += String.fromCharCode(bytes[i]);
      }
      return s;
    }
  }
  return textDecoder.decode(bytes.subarray(start, end));
}

export function zigzagEncodeBigInt(n: bigint): bigint {
  return n >= 0n ? n << 1n : ((-n) << 1n) - 1n;
}

export function zigzagDecodeBigInt(z: bigint): bigint {
  return (z & 1n) === 0n ? z >> 1n : -((z >> 1n) + 1n);
}

export class ByteWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCapacity = 1024) {
    this.buf = new Uint8Array(Math.max(64, initialCapacity));
    this.view = new DataView(this.buf.buffer);
  }

  get length(): number {
    return this.pos;
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.length) return;
    let newCap = this.buf.length * 2;
    while (newCap < needed) newCap *= 2;
    const next = new Uint8Array(newCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  writeUint8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  writeUint32LE(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  writeFloat64LE(v: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  writeBigInt64LE(v: bigint): void {
    this.ensure(8);
    this.view.setBigInt64(this.pos, v, true);
    this.pos += 8;
  }

  writeVaruint(value: number): void {
    let v = value >>> 0;
    this.ensure(5);
    while (v >= 0x80) {
      this.buf[this.pos++] = (v & 0x7f) | 0x80;
      v >>>= 7;
    }
    this.buf[this.pos++] = v;
  }

  writeVaruintBigInt(value: bigint): void {
    let v = value;
    this.ensure(10);
    while (v >= 0x80n) {
      this.buf[this.pos++] = Number(v & 0x7fn) | 0x80;
      v >>= 7n;
    }
    this.buf[this.pos++] = Number(v);
  }

  writeVarintBigInt(value: bigint): void {
    this.writeVaruintBigInt(zigzagEncodeBigInt(value));
  }

  writeVarint32(value: number): void {
    const zz = ((value << 1) ^ (value >> 31)) >>> 0;
    this.writeVaruint(zz);
  }

  crc32Range(start: number, end: number): number {
    return crc32(this.buf, start, end);
  }

  writeBytes(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  writeString(str: string): void {
    const encoded = encodeUtf8(str);
    this.writeVaruint(encoded.length);
    this.writeBytes(encoded);
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

export class ByteReader {
  private readonly buf: Uint8Array;
  private readonly view: DataView;
  public pos = 0;

  constructor(bytes: Uint8Array, start = 0, end = bytes.length) {
    this.buf = bytes.subarray(start, end);
    this.view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
  }

  get remaining(): number {
    return this.buf.length - this.pos;
  }

  readUint8(): number {
    if (this.pos + 1 > this.buf.length) throw new Error('Unexpected end of buffer (uint8)');
    return this.buf[this.pos++];
  }

  readUint32LE(): number {
    if (this.pos + 4 > this.buf.length) throw new Error('Unexpected end of buffer (uint32)');
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readFloat64LE(): number {
    if (this.pos + 8 > this.buf.length) throw new Error('Unexpected end of buffer (float64)');
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  readBigInt64LE(): bigint {
    if (this.pos + 8 > this.buf.length) throw new Error('Unexpected end of buffer (int64)');
    const v = this.view.getBigInt64(this.pos, true);
    this.pos += 8;
    return v;
  }

  readVaruint(): number {
    let result = 0;
    let shift = 0;
    while (true) {
      if (this.pos >= this.buf.length) throw new Error('Unexpected end of buffer (varuint)');
      const b = this.buf[this.pos++];
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result >>> 0;
      shift += 7;
      if (shift > 35) throw new Error('Varuint overflow');
    }
  }

  readVarint32(): number {
    const zz = this.readVaruint();
    return (zz >>> 1) ^ -(zz & 1);
  }

  readVaruintBigInt(): bigint {
    let result = 0n;
    let shift = 0n;
    while (true) {
      if (this.pos >= this.buf.length) throw new Error('Unexpected end of buffer (varuint64)');
      const b = this.buf[this.pos++];
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 70n) throw new Error('Varuint64 overflow');
    }
  }

  readVarintBigInt(): bigint {
    return zigzagDecodeBigInt(this.readVaruintBigInt());
  }

  readBytes(length: number): Uint8Array {
    if (this.pos + length > this.buf.length) throw new Error(`Unexpected end of buffer (${length} bytes)`);
    const slice = this.buf.subarray(this.pos, this.pos + length);
    this.pos += length;
    return slice;
  }

  readString(): string {
    const len = this.readVaruint();
    const bytes = this.readBytes(len);
    return decodeUtf8(bytes);
  }
}

export function packBits(values: number[], bitWidth: number): Uint8Array {
  if (bitWidth === 0 || values.length === 0) return new Uint8Array(0);
  const totalBits = values.length * bitWidth;
  const out = new Uint8Array(Math.ceil(totalBits / 8));
  let bitPos = 0;
  for (let i = 0; i < values.length; i++) {
    let v = values[i] >>> 0;
    let bitsLeft = bitWidth;
    while (bitsLeft > 0) {
      const byteIdx = bitPos >>> 3;
      const bitOffset = bitPos & 7;
      const take = Math.min(bitsLeft, 8 - bitOffset);
      const mask = (1 << take) - 1;
      out[byteIdx] |= (v & mask) << bitOffset;
      v >>>= take;
      bitPos += take;
      bitsLeft -= take;
    }
  }
  return out;
}

export function packBitsInt32(values: Int32Array, base: number, bitWidth: number): Uint8Array {
  const len = values.length;
  if (bitWidth === 0 || len === 0) return new Uint8Array(0);
  const out = new Uint8Array(Math.ceil((len * bitWidth) / 8));
  let bitPos = 0;
  for (let i = 0; i < len; i++) {
    let v = (values[i] - base) >>> 0;
    let bitsLeft = bitWidth;
    while (bitsLeft > 0) {
      const byteIdx = bitPos >>> 3;
      const bitOffset = bitPos & 7;
      const take = bitsLeft < 8 - bitOffset ? bitsLeft : 8 - bitOffset;
      out[byteIdx] |= (v & ((1 << take) - 1)) << bitOffset;
      v >>>= take;
      bitPos += take;
      bitsLeft -= take;
    }
  }
  return out;
}

export function unpackBitsInt32(
  bytes: Uint8Array,
  count: number,
  bitWidth: number,
  base: number
): Int32Array {
  const out = new Int32Array(count);
  if (bitWidth === 0) {
    if (base !== 0) out.fill(base);
    return out;
  }
  let bitPos = 0;
  for (let i = 0; i < count; i++) {
    let v = 0;
    let shift = 0;
    let bitsLeft = bitWidth;
    while (bitsLeft > 0) {
      const byteIdx = bitPos >>> 3;
      const bitOffset = bitPos & 7;
      const take = bitsLeft < 8 - bitOffset ? bitsLeft : 8 - bitOffset;
      v |= ((bytes[byteIdx] >>> bitOffset) & ((1 << take) - 1)) << shift;
      shift += take;
      bitPos += take;
      bitsLeft -= take;
    }
    out[i] = base + v;
  }
  return out;
}

export function unpackBits(bytes: Uint8Array, count: number, bitWidth: number): number[] {
  const out = new Array<number>(count);
  if (bitWidth === 0) {
    out.fill(0);
    return out;
  }
  let bitPos = 0;
  for (let i = 0; i < count; i++) {
    let v = 0;
    let shift = 0;
    let bitsLeft = bitWidth;
    while (bitsLeft > 0) {
      const byteIdx = bitPos >>> 3;
      const bitOffset = bitPos & 7;
      const take = Math.min(bitsLeft, 8 - bitOffset);
      const mask = (1 << take) - 1;
      v |= ((bytes[byteIdx] >>> bitOffset) & mask) << shift;
      shift += take;
      bitPos += take;
      bitsLeft -= take;
    }
    out[i] = v >>> 0;
  }
  return out;
}

// Fast deterministic string hashing for Bloom filters (FNV-1a + Murmur finalizer)
function hashStringPair(key: string): [number, number] {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < key.length; i++) {
    const ch = key.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i << 1);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h1 = Math.imul(h1, 0xc2b2ae35);
  h1 ^= h1 >>> 16;

  h2 ^= h2 >>> 15;
  h2 = Math.imul(h2, 0x2c1b3c6d);
  h2 ^= h2 >>> 12;
  return [h1 >>> 0, (h2 | 1) >>> 0];
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export class BloomFilter {
  public readonly bitCount: number;
  public readonly hashCount: number;
  private readonly bits: Uint8Array;

  constructor(bitCount: number, hashCount: number, bits?: Uint8Array) {
    this.bitCount = Math.max(64, Math.ceil(bitCount / 8) * 8);
    this.hashCount = Math.max(1, Math.min(8, hashCount));
    this.bits = bits ? bits : new Uint8Array(this.bitCount >>> 3);
  }

  static create(expectedItems: number, bitsPerKey = 10): BloomFilter {
    const n = Math.max(1, expectedItems);
    const bitCount = Math.max(64, Math.ceil((n * bitsPerKey) / 8) * 8);
    const hashCount = Math.max(1, Math.min(8, Math.round((bitCount / n) * Math.LN2)));
    return new BloomFilter(bitCount, hashCount);
  }

  add(key: string): void {
    const [h1, h2] = hashStringPair(key);
    for (let i = 0; i < this.hashCount; i++) {
      const bitIdx = ((h1 + Math.imul(i, h2)) >>> 0) % this.bitCount;
      this.bits[bitIdx >>> 3] |= 1 << (bitIdx & 7);
    }
  }

  mightContain(key: string): boolean {
    const [h1, h2] = hashStringPair(key);
    for (let i = 0; i < this.hashCount; i++) {
      const bitIdx = ((h1 + Math.imul(i, h2)) >>> 0) % this.bitCount;
      if ((this.bits[bitIdx >>> 3] & (1 << (bitIdx & 7))) === 0) {
        return false;
      }
    }
    return true;
  }

  serialize(): { bitCount: number; hashCount: number; bits: Uint8Array } {
    return {
      bitCount: this.bitCount,
      hashCount: this.hashCount,
      bits: this.bits,
    };
  }

  static deserialize(data: { bitCount: number; hashCount: number; bits: Uint8Array }): BloomFilter {
    return new BloomFilter(data.bitCount, data.hashCount, data.bits);
  }
}

/**
 * LZ-Fast: LZ4-inspired byte-stream block compressor.
 * Stream format:
 *   [flag: uint8] (0x00 = raw uncompressed payload follows, 0x01 = LZ token stream follows)
 *   If 0x01:
 *     [rawLen: varuint]
 *     Sequence of tokens:
 *       [token: uint8] -> high nibble = litLen (0..15, 15 means add varuint),
 *                         low nibble  = matchLen - 4 (0..15, 15 means add varuint)
 *       [literals: litLen bytes]
 *       (if more bytes remain after literals)
 *       [offset: uint16 LE] (1..65535)
 */
const HASH_BITS = 14;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MIN_MATCH = 4;
const MAX_OFFSET = 65535;

const LZ_HASH_TABLE = new Int32Array(HASH_SIZE);

export function lzFastCompress(input: Uint8Array): Uint8Array {
  const n = input.length;
  if (n < 24) {
    const out = new Uint8Array(n + 1);
    out[0] = 0;
    out.set(input, 1);
    return out;
  }

  LZ_HASH_TABLE.fill(-1);
  const hashTable = LZ_HASH_TABLE;
  const writer = new ByteWriter(n + 16);
  writer.writeUint8(1);
  writer.writeVaruint(n);

  let anchor = 0;
  let pos = 0;
  const limit = n - MIN_MATCH;

  const writeLiteralsAndMatch = (litStart: number, litEnd: number, offset: number, matchLen: number) => {
    const litLen = litEnd - litStart;
    const matchCode = matchLen - MIN_MATCH;
    const litNibble = litLen >= 15 ? 15 : litLen;
    const matchNibble = matchCode >= 15 ? 15 : matchCode;
    writer.writeUint8((litNibble << 4) | matchNibble);
    if (litLen >= 15) writer.writeVaruint(litLen - 15);
    if (litLen > 0) writer.writeBytes(input.subarray(litStart, litEnd));
    if (matchLen > 0) {
      if (matchCode >= 15) writer.writeVaruint(matchCode - 15);
      writer.writeUint8(offset & 0xff);
      writer.writeUint8((offset >>> 8) & 0xff);
    }
  };

  while (pos <= limit) {
    const seq =
      input[pos] |
      (input[pos + 1] << 8) |
      (input[pos + 2] << 16) |
      (input[pos + 3] << 24);
    const h = (Math.imul(seq, 2654435761) >>> (32 - HASH_BITS)) & HASH_MASK;
    const cand = hashTable[h];
    hashTable[h] = pos;

    if (
      cand >= 0 &&
      pos - cand <= MAX_OFFSET &&
      input[cand] === input[pos] &&
      input[cand + 1] === input[pos + 1] &&
      input[cand + 2] === input[pos + 2] &&
      input[cand + 3] === input[pos + 3]
    ) {
      let matchLen = MIN_MATCH;
      while (pos + matchLen < n && input[cand + matchLen] === input[pos + matchLen]) {
        matchLen++;
      }
      writeLiteralsAndMatch(anchor, pos, pos - cand, matchLen);
      pos += matchLen;
      anchor = pos;
      // If compressed already exceeds input, abort and emit raw
      if (writer.length >= n) {
        const out = new Uint8Array(n + 1);
        out[0] = 0;
        out.set(input, 1);
        return out;
      }
    } else {
      pos++;
    }
  }

  // Trailing literals (no match offset follows)
  const litLen = n - anchor;
  if (litLen > 0) {
    const litNibble = litLen >= 15 ? 15 : litLen;
    writer.writeUint8(litNibble << 4);
    if (litLen >= 15) writer.writeVaruint(litLen - 15);
    writer.writeBytes(input.subarray(anchor, n));
  }

  const compressed = writer.toUint8Array();
  if (compressed.length >= n + 1) {
    const out = new Uint8Array(n + 1);
    out[0] = 0;
    out.set(input, 1);
    return out;
  }
  return compressed;
}

export function lzFastDecompress(input: Uint8Array): Uint8Array {
  if (input.length === 0) return new Uint8Array(0);
  const flag = input[0];
  if (flag === 0) {
    return input.slice(1);
  }
  if (flag !== 1) {
    throw new Error(`Unsupported LZ-Fast block flag: ${flag}`);
  }

  const reader = new ByteReader(input, 1);
  const rawLen = reader.readVaruint();
  const out = new Uint8Array(rawLen);
  let outPos = 0;

  while (outPos < rawLen) {
    const token = reader.readUint8();
    let litLen = token >>> 4;
    if (litLen === 15) {
      litLen += reader.readVaruint();
    }
    if (litLen > 0) {
      const lits = reader.readBytes(litLen);
      out.set(lits, outPos);
      outPos += litLen;
    }
    if (outPos >= rawLen) break;

    let matchLen = (token & 0x0f) + MIN_MATCH;
    if ((token & 0x0f) === 15) {
      matchLen += reader.readVaruint();
    }
    const lo = reader.readUint8();
    const hi = reader.readUint8();
    const offset = lo | (hi << 8);
    if (offset === 0 || offset > outPos) {
      throw new Error(`Corrupt LZ-Fast match offset: ${offset}`);
    }
    let srcPos = outPos - offset;
    for (let i = 0; i < matchLen; i++) {
      out[outPos++] = out[srcPos++];
    }
  }

  return out;
}
