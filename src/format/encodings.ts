/**
 * Columnar encodings, null validity bitmaps, ALP lossless float compression,
 * and fast single-pass data profiling auto-selector.
 */

import {
  ByteReader,
  ByteWriter,
  decodeUtf8,
  encodeUtf8,
  packBits,
  packBitsInt32,
  unpackBitsInt32,
} from './primitives';
import type {
  ColumnProfile,
  ColumnSchema,
  ConcreteEncoding,
  DataRow,
} from './types';

export type ScalarValue = string | number | boolean | null;

export const ENCODING_CODES: Record<ConcreteEncoding, number> = {
  plain: 0,
  dictionary: 1,
  delta: 2,
  rle: 3,
  bss: 4,
  prefix: 5,
  alp: 6,
};

export const CODE_TO_ENCODING: Record<number, ConcreteEncoding> = {
  0: 'plain',
  1: 'dictionary',
  2: 'delta',
  3: 'rle',
  4: 'bss',
  5: 'prefix',
  6: 'alp',
};

const POW10 = [1, 10, 100, 1_000, 10_000, 100_000, 1_000_000, 10_000_000];
const MAX_ALP_SAFE_INT = 2_000_000_000; // fits cleanly inside int32 delta fast-path

export function encodeValidityBitmap(values: ScalarValue[]): {
  bytes: Uint8Array;
  nullCount: number;
} {
  let nullCount = 0;
  for (let i = 0; i < values.length; i++) {
    if (values[i] === null || values[i] === undefined) nullCount++;
  }
  if (nullCount === 0) {
    return { bytes: new Uint8Array(0), nullCount: 0 };
  }
  const byteLen = Math.ceil(values.length / 8);
  const bytes = new Uint8Array(byteLen);
  for (let i = 0; i < values.length; i++) {
    if (values[i] !== null && values[i] !== undefined) {
      bytes[i >>> 3] |= 1 << (i & 7);
    }
  }
  return { bytes, nullCount };
}

export function decodeValidityBitmap(
  bytes: Uint8Array,
  rowCount: number
): boolean[] {
  const valid = new Array<boolean>(rowCount);
  if (bytes.length === 0) {
    valid.fill(true);
    return valid;
  }
  for (let i = 0; i < rowCount; i++) {
    valid[i] = ((bytes[i >>> 3] >>> (i & 7)) & 1) === 1;
  }
  return valid;
}

export function estimateRawColumnBytes(
  values: ScalarValue[],
  type: ColumnSchema['type']
): number {
  const n = values.length;
  if (type === 'int64' || type === 'timestamp' || type === 'float64') {
    return n * 8;
  }
  if (type === 'boolean') {
    return n;
  }
  let total = 0;
  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (v === null || v === undefined) total += 1;
    else total += 4 + String(v).length;
  }
  return total;
}

function toBigIntSafe(v: ScalarValue): bigint {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return BigInt(Math.round(v));
  }
  if (typeof v === 'boolean') return v ? 1n : 0n;
  const parsed = Number(v);
  return Number.isFinite(parsed) ? BigInt(Math.round(parsed)) : 0n;
}

function writeTypedScalar(w: ByteWriter, type: ColumnSchema['type'], v: ScalarValue): void {
  if (type === 'int64' || type === 'timestamp') {
    w.writeBigInt64LE(toBigIntSafe(v));
  } else if (type === 'float64') {
    w.writeFloat64LE(typeof v === 'number' ? v : Number(v));
  } else if (type === 'boolean') {
    w.writeUint8(v ? 1 : 0);
  } else {
    w.writeString(String(v));
  }
}

function readTypedScalar(r: ByteReader, type: ColumnSchema['type']): ScalarValue {
  if (type === 'int64' || type === 'timestamp') {
    return Number(r.readBigInt64LE());
  }
  if (type === 'float64') {
    return r.readFloat64LE();
  }
  if (type === 'boolean') {
    return r.readUint8() !== 0;
  }
  return r.readString();
}

/**
 * Sample-based ALP exponent finder: picks the smallest decimal exponent (0..6)
 * that achieves the highest exact bit-for-bit IEEE 754 round-trip match rate.
 */
function pickAlpExponent(values: ScalarValue[]): { exponent: number; matchRate: number } {
  const sampleLimit = Math.min(values.length, 64);
  if (sampleLimit === 0) return { exponent: 0, matchRate: 0 };

  let bestExp = 0;
  let bestMatches = -1;

  for (let exp = 0; exp < POW10.length; exp++) {
    const scale = POW10[exp];
    let matches = 0;
    for (let i = 0; i < sampleLimit; i++) {
      const raw = values[i];
      if (typeof raw !== 'number' || !Number.isFinite(raw) || (raw === 0 && 1 / raw < 0)) continue;
      const scaled = Math.round(raw * scale);
      if (Math.abs(scaled) <= MAX_ALP_SAFE_INT && scaled / scale === raw) {
        matches++;
      }
    }
    if (matches > bestMatches) {
      bestMatches = matches;
      bestExp = exp;
    }
    if (matches === sampleLimit) break; // Early exit on perfect decimal fit!
  }

  return { exponent: bestExp, matchRate: bestMatches / sampleLimit };
}

export function profileColumnValues(
  column: ColumnSchema,
  values: ScalarValue[]
): ColumnProfile {
  const rowCount = values.length;
  let nullCount = 0;
  const distinct = new Set<ScalarValue>();
  let totalStrLen = 0;
  let strCount = 0;
  let runs = 0;
  let prevVal: ScalarValue | undefined = undefined;
  let isSortedAsc = true;
  let prevComparable: number | string | null = null;
  let nonNullCount = 0;
  const trackDistinctCap = 2048;

  for (let i = 0; i < rowCount; i++) {
    const v = values[i];
    if (v === null || v === undefined) {
      nullCount++;
      continue;
    }
    nonNullCount++;
    if (column.type !== 'timestamp' && distinct.size <= trackDistinctCap) {
      distinct.add(v);
    }
    if (v !== prevVal) {
      runs++;
      prevVal = v;
    }
    if (column.type === 'string') {
      totalStrLen += (v as string).length;
      strCount++;
    }
    if (isSortedAsc) {
      const comp =
        column.type === 'string'
          ? (v as string)
          : column.type === 'boolean'
            ? (v ? 1 : 0)
            : (v as number);
      if (prevComparable !== null && comp < prevComparable) {
        isSortedAsc = false;
      }
      prevComparable = comp;
    }
  }

  const distinctCount = distinct.size;
  const distinctRatio = nonNullCount > 0 ? distinctCount / nonNullCount : 0;
  const runRatio = nonNullCount > 0 ? runs / nonNullCount : 1;
  const avgStringLength = strCount > 0 ? totalStrLen / strCount : 0;

  let recommendedEncoding: ConcreteEncoding = 'plain';
  let reason = 'Baseline fixed/length-prefixed layout';

  if (column.type === 'boolean') {
    if (runRatio < 0.25) {
      recommendedEncoding = 'rle';
      reason = `Long runs detected (${runs.toLocaleString()} runs across ${nonNullCount.toLocaleString()} values)`;
    } else {
      recommendedEncoding = 'plain';
      reason = 'Bit-packed 1 bit per boolean value';
    }
  } else if (column.type === 'timestamp') {
    if (runRatio < 0.15) {
      recommendedEncoding = 'rle';
      reason = `Highly repetitive timestamps (${runs.toLocaleString()} runs)`;
    } else {
      recommendedEncoding = 'delta';
      reason = isSortedAsc
        ? 'Monotonic timestamps compress to small ZigZag varint deltas'
        : 'Timestamp deltas stay compact relative to 64-bit epoch values';
    }
  } else if (column.type === 'int64') {
    const canDict = distinctRatio <= 0.12 && distinctCount <= 1024;
    const dictBits = distinctCount <= 1 ? 0 : Math.ceil(Math.log2(distinctCount));
    const estDictBytes = distinctCount * 8 + Math.ceil((nonNullCount * dictBits) / 8);
    const estRleBytes = runs * 9;
    if (runRatio < 0.15 && (!canDict || estRleBytes < estDictBytes)) {
      recommendedEncoding = 'rle';
      reason = `Consecutive repeated integers (${(100 - runRatio * 100).toFixed(0)}% run savings)`;
    } else if (canDict) {
      recommendedEncoding = 'dictionary';
      reason = `Low cardinality (${distinctCount.toLocaleString()} unique integers) fits bit-packed dictionary`;
    } else {
      recommendedEncoding = 'delta';
      reason = isSortedAsc
        ? 'Sorted integers yield minimal delta residuals'
        : 'ZigZag varint deltas shrink bounded integer ranges';
    }
  } else if (column.type === 'float64') {
    const canDict = distinctRatio <= 0.08 && distinctCount <= 512;
    const dictBits = distinctCount <= 1 ? 0 : Math.ceil(Math.log2(distinctCount));
    const estDictBytes = distinctCount * 8 + Math.ceil((nonNullCount * dictBits) / 8);
    const estRleBytes = runs * 9;
    if (runRatio < 0.15 && (!canDict || estRleBytes < estDictBytes)) {
      recommendedEncoding = 'rle';
      reason = `High run repetition (${runs.toLocaleString()} runs)`;
    } else if (canDict) {
      recommendedEncoding = 'dictionary';
      reason = `Low float cardinality (${distinctCount.toLocaleString()} unique values)`;
    } else {
      const nonNullSample = nullCount === 0 ? values : values.filter((x) => x !== null && x !== undefined);
      const { exponent, matchRate } = pickAlpExponent(nonNullSample);
      if (matchRate >= 0.85) {
        recommendedEncoding = 'alp';
        reason = `ALP lossless decimal scaling (10^${exponent}, ${(matchRate * 100).toFixed(0)}% exact fit) shrinks floats via tight integer deltas`;
      } else {
        recommendedEncoding = 'bss';
        reason = 'Byte-Stream Split groups IEEE 754 sign/exponent lanes for higher compression';
      }
    }
  } else {
    // string
    if (runRatio < 0.12) {
      recommendedEncoding = 'rle';
      reason = `Repeated consecutive strings (${runs.toLocaleString()} runs)`;
    } else if (distinctRatio <= 0.25 && distinctCount <= 2048) {
      recommendedEncoding = 'dictionary';
      reason = `Low cardinality (${distinctCount.toLocaleString()} unique strings) maps to compact bit-packed codes`;
    } else {
      recommendedEncoding = 'prefix';
      reason = `Prefix-delta eliminates shared string prefixes across ${nonNullCount.toLocaleString()} rows`;
    }
  }

  return {
    columnName: column.name,
    type: column.type,
    rowCount,
    nullCount,
    distinctCount,
    distinctRatio,
    isSortedAsc,
    avgStringLength,
    runRatio,
    recommendedEncoding,
    reason,
  };
}

export function profileDataset(schema: ColumnSchema[], rows: DataRow[]): ColumnProfile[] {
  return schema.map((col) => {
    const vals = rows.map((r) => (r[col.name] === undefined ? null : r[col.name]));
    return profileColumnValues(col, vals);
  });
}

function getAllowedEncodings(type: ColumnSchema['type']): ConcreteEncoding[] {
  switch (type) {
    case 'float64':
      return ['alp', 'bss', 'plain', 'dictionary', 'rle'];
    case 'string':
      return ['dictionary', 'prefix', 'rle', 'plain'];
    case 'boolean':
      return ['plain', 'rle'];
    case 'int64':
    case 'timestamp':
      return ['delta', 'dictionary', 'rle', 'plain'];
  }
}

export function normalizeEncodingForType(
  requested: ConcreteEncoding,
  type: ColumnSchema['type'],
  fallback: ConcreteEncoding
): ConcreteEncoding {
  const allowed = getAllowedEncodings(type);
  return allowed.includes(requested) ? requested : fallback;
}

export function encodeNonNullValues(
  values: ScalarValue[],
  type: ColumnSchema['type'],
  encoding: ConcreteEncoding
): Uint8Array {
  const count = values.length;
  const w = new ByteWriter(Math.max(32, count * 2));
  w.writeVaruint(count);

  if (count === 0) {
    return w.toUint8Array();
  }

  if (encoding === 'plain') {
    if (type === 'boolean') {
      const bits = new Uint8Array(Math.ceil(count / 8));
      for (let i = 0; i < count; i++) {
        if (values[i]) bits[i >>> 3] |= 1 << (i & 7);
      }
      w.writeVaruint(bits.length);
      w.writeBytes(bits);
    } else {
      for (let i = 0; i < count; i++) {
        writeTypedScalar(w, type, values[i]);
      }
    }
    return w.toUint8Array();
  }

  if (encoding === 'dictionary') {
    const dictMap = new Map<ScalarValue, number>();
    const dictValues: ScalarValue[] = [];
    const indices = new Array<number>(count);
    for (let i = 0; i < count; i++) {
      const v = values[i];
      let idx = dictMap.get(v);
      if (idx === undefined) {
        idx = dictValues.length;
        dictMap.set(v, idx);
        dictValues.push(v);
      }
      indices[i] = idx;
    }
    const dictSize = dictValues.length;
    w.writeVaruint(dictSize);
    for (let i = 0; i < dictSize; i++) {
      writeTypedScalar(w, type, dictValues[i]);
    }
    const bitWidth = dictSize <= 1 ? 0 : Math.ceil(Math.log2(dictSize));
    w.writeUint8(bitWidth);
    const packed = packBits(indices, bitWidth);
    w.writeVaruint(packed.length);
    w.writeBytes(packed);
    return w.toUint8Array();
  }

  if (encoding === 'delta') {
    // Fast-path: check if values stay within JS safe integer delta range
    let canUseFast = true;
    for (let i = 0; i < count; i++) {
      const n = values[i] as number;
      if (typeof n !== 'number' || !Number.isFinite(n)) {
        canUseFast = false;
        break;
      }
    }
    if (canUseFast) {
      const first = Math.round(values[0] as number);
      let prev = first;
      let maxAbsDelta = 0;
      const deltas = new Int32Array(count - 1);
      let deltasFit32 = true;
      for (let i = 1; i < count; i++) {
        const cur = Math.round(values[i] as number);
        const d = cur - prev;
        if (d > 1_000_000_000 || d < -1_000_000_000) {
          deltasFit32 = false;
          break;
        }
        deltas[i - 1] = d;
        const ad = d < 0 ? -d : d;
        if (ad > maxAbsDelta) maxAbsDelta = ad;
        prev = cur;
      }
      if (deltasFit32) {
        w.writeUint8(1); // fast int32-delta mode
        w.writeVarintBigInt(BigInt(first));
        for (let i = 0; i < deltas.length; i++) {
          w.writeVarint32(deltas[i]);
        }
        return w.toUint8Array();
      }
    }
    // General BigInt path
    w.writeUint8(0);
    let prev = toBigIntSafe(values[0]);
    w.writeVarintBigInt(prev);
    for (let i = 1; i < count; i++) {
      const cur = toBigIntSafe(values[i]);
      w.writeVarintBigInt(cur - prev);
      prev = cur;
    }
    return w.toUint8Array();
  }

  if (encoding === 'alp') {
    // ALP-inspired lossless decimal-scaled integer delta + bit-packed Frame-of-Reference + exception table
    const { exponent } = pickAlpExponent(values);
    const scale = POW10[exponent];
    const scaledInts = new Int32Array(count);
    const excIndices: number[] = [];
    const excValues: number[] = [];
    let lastValidInt = 0;

    for (let i = 0; i < count; i++) {
      const raw = typeof values[i] === 'number' ? (values[i] as number) : Number(values[i]);
      if (Number.isFinite(raw) && (raw !== 0 || 1 / raw > 0)) {
        const s = Math.round(raw * scale);
        if (Math.abs(s) <= MAX_ALP_SAFE_INT && s / scale === raw) {
          scaledInts[i] = s;
          lastValidInt = s;
          continue;
        }
      }
      // Patch exact original IEEE 754 float64 in exception table
      scaledInts[i] = lastValidInt;
      excIndices.push(i);
      excValues.push(raw);
    }

    // Frame-of-Reference (FOR) over first-order deltas OR direct FOR — pick smaller bit width!
    let minDirect = scaledInts[0];
    let maxDirect = scaledInts[0];
    for (let i = 1; i < count; i++) {
      const v = scaledInts[i];
      if (v < minDirect) minDirect = v;
      if (v > maxDirect) maxDirect = v;
    }
    const directRange = (maxDirect - minDirect) >>> 0;
    const directBits = directRange === 0 ? 0 : Math.ceil(Math.log2(directRange + 1));

    // Compute delta FOR bit width (guard against signed int32 overflow)
    const deltas = new Int32Array(Math.max(0, count - 1));
    let minDelta = 0;
    let maxDelta = 0;
    let deltaSafe = count > 1;
    if (deltaSafe) {
      let prev = scaledInts[0];
      const d0 = scaledInts[1] - prev;
      if (d0 > 1_000_000_000 || d0 < -1_000_000_000) {
        deltaSafe = false;
      } else {
        minDelta = d0;
        maxDelta = d0;
        deltas[0] = d0;
        prev = scaledInts[1];
        for (let i = 2; i < count; i++) {
          const d = scaledInts[i] - prev;
          if (d > 1_000_000_000 || d < -1_000_000_000) {
            deltaSafe = false;
            break;
          }
          deltas[i - 1] = d;
          if (d < minDelta) minDelta = d;
          if (d > maxDelta) maxDelta = d;
          prev = scaledInts[i];
        }
      }
    }
    const deltaRange = deltaSafe ? (maxDelta - minDelta) >>> 0 : 0xffffffff;
    const deltaBits =
      !deltaSafe ? 32 : deltaRange === 0 ? 0 : Math.ceil(Math.log2(deltaRange + 1));

    w.writeUint8(exponent);
    const useDelta = deltaSafe && deltaBits <= 30 && deltaBits < directBits;
    if (useDelta) {
      w.writeUint8(1); // mode 1 = delta + FOR + bitpack
      w.writeVarint32(scaledInts[0]);
      w.writeVarint32(minDelta);
      w.writeUint8(deltaBits);
      const packed = packBitsInt32(deltas, minDelta, deltaBits);
      w.writeVaruint(packed.length);
      w.writeBytes(packed);
    } else if (directBits <= 30) {
      w.writeUint8(0); // mode 0 = direct FOR + bitpack
      w.writeVarint32(minDirect);
      w.writeUint8(directBits);
      const packed = packBitsInt32(scaledInts, minDirect, directBits);
      w.writeVaruint(packed.length);
      w.writeBytes(packed);
    } else {
      w.writeUint8(2); // fallback: zigzag varint direct
      for (let i = 0; i < count; i++) {
        w.writeVarint32(scaledInts[i]);
      }
    }

    // Write exception patches (exact raw float64 values)
    w.writeVaruint(excIndices.length);
    for (let i = 0; i < excIndices.length; i++) {
      w.writeVaruint(excIndices[i]);
      w.writeFloat64LE(excValues[i]);
    }
    return w.toUint8Array();
  }

  if (encoding === 'rle') {
    const runValues: ScalarValue[] = [];
    const runLengths: number[] = [];
    let cur = values[0];
    let len = 1;
    for (let i = 1; i < count; i++) {
      const v = values[i];
      if (v === cur) {
        len++;
      } else {
        runValues.push(cur);
        runLengths.push(len);
        cur = v;
        len = 1;
      }
    }
    runValues.push(cur);
    runLengths.push(len);
    w.writeVaruint(runValues.length);
    for (let i = 0; i < runValues.length; i++) {
      writeTypedScalar(w, type, runValues[i]);
      w.writeVaruint(runLengths[i]);
    }
    return w.toUint8Array();
  }

  if (encoding === 'bss') {
    const scratch = new Uint8Array(count * 8);
    const view = new DataView(scratch.buffer);
    for (let i = 0; i < count; i++) {
      const num = typeof values[i] === 'number' ? (values[i] as number) : Number(values[i]);
      view.setFloat64(i * 8, num, true);
    }
    const transposed = new Uint8Array(count * 8);
    for (let i = 0; i < count; i++) {
      for (let b = 0; b < 8; b++) {
        transposed[b * count + i] = scratch[i * 8 + b];
      }
    }
    w.writeBytes(transposed);
    return w.toUint8Array();
  }

  if (encoding === 'prefix') {
    // Check if all strings are pure ASCII so decoder can reconstruct in one batched TextDecoder call
    let allAscii = true;
    let totalOutBytes = 0;
    for (let i = 0; i < count; i++) {
      const s = values[i] as string;
      const len = s.length;
      totalOutBytes += len;
      if (allAscii) {
        for (let j = 0; j < len; j++) {
          if (s.charCodeAt(j) >= 0x80) {
            allAscii = false;
            break;
          }
        }
      }
    }
    w.writeUint8(allAscii ? 1 : 0);
    if (allAscii) {
      w.writeVaruint(totalOutBytes);
      let prevStr = '';
      for (let i = 0; i < count; i++) {
        const s = values[i] as string;
        const len = s.length;
        const minLen = prevStr.length < len ? prevStr.length : len;
        let shared = 0;
        while (shared < minLen && prevStr.charCodeAt(shared) === s.charCodeAt(shared)) shared++;
        const suffixLen = len - shared;
        w.writeVaruint(shared);
        w.writeVaruint(suffixLen);
        for (let j = shared; j < len; j++) {
          w.writeUint8(s.charCodeAt(j));
        }
        prevStr = s;
      }
      return w.toUint8Array();
    }
    let prev: Uint8Array = new Uint8Array(0);
    for (let i = 0; i < count; i++) {
      const cur = encodeUtf8(String(values[i]));
      const minLen = prev.length < cur.length ? prev.length : cur.length;
      let shared = 0;
      while (shared < minLen && prev[shared] === cur[shared]) shared++;
      w.writeVaruint(shared);
      w.writeVaruint(cur.length - shared);
      if (cur.length > shared) {
        w.writeBytes(cur.subarray(shared));
      }
      prev = cur;
    }
    return w.toUint8Array();
  }

  throw new Error(`Unsupported encoding: ${encoding}`);
}

export function decodeNonNullValues(
  payload: Uint8Array,
  type: ColumnSchema['type'],
  encoding: ConcreteEncoding
): ScalarValue[] {
  const r = new ByteReader(payload);
  const count = r.readVaruint();
  const out = new Array<ScalarValue>(count);
  if (count === 0) return out;

  if (encoding === 'plain') {
    if (type === 'boolean') {
      const packedLen = r.readVaruint();
      const packed = r.readBytes(packedLen);
      for (let i = 0; i < count; i++) {
        out[i] = ((packed[i >>> 3] >>> (i & 7)) & 1) === 1;
      }
    } else {
      for (let i = 0; i < count; i++) {
        out[i] = readTypedScalar(r, type);
      }
    }
    return out;
  }

  if (encoding === 'dictionary') {
    const dictSize = r.readVaruint();
    const dict = new Array<ScalarValue>(dictSize);
    for (let i = 0; i < dictSize; i++) {
      dict[i] = readTypedScalar(r, type);
    }
    const bitWidth = r.readUint8();
    const packedLen = r.readVaruint();
    const packed = r.readBytes(packedLen);
    if (bitWidth === 0) {
      out.fill(dict[0]);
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
        v |= ((packed[byteIdx] >>> bitOffset) & ((1 << take) - 1)) << shift;
        shift += take;
        bitPos += take;
        bitsLeft -= take;
      }
      out[i] = dict[v];
    }
    return out;
  }

  if (encoding === 'delta') {
    const mode = r.readUint8();
    if (mode === 1) {
      let prev = Number(r.readVarintBigInt());
      out[0] = prev;
      for (let i = 1; i < count; i++) {
        prev += r.readVarint32();
        out[i] = prev;
      }
      return out;
    }
    let prev = r.readVarintBigInt();
    out[0] = Number(prev);
    for (let i = 1; i < count; i++) {
      prev += r.readVarintBigInt();
      out[i] = Number(prev);
    }
    return out;
  }

  if (encoding === 'alp') {
    const exponent = r.readUint8();
    const scale = POW10[exponent];
    const mode = r.readUint8();
    if (mode === 1) {
      let cur = r.readVarint32();
      const minDelta = r.readVarint32();
      const bitWidth = r.readUint8();
      const packedLen = r.readVaruint();
      const packed = r.readBytes(packedLen);
      const deltas = unpackBitsInt32(packed, count - 1, bitWidth, minDelta);
      out[0] = cur / scale;
      for (let i = 1; i < count; i++) {
        cur += deltas[i - 1];
        out[i] = cur / scale;
      }
    } else if (mode === 0) {
      const minDirect = r.readVarint32();
      const bitWidth = r.readUint8();
      const packedLen = r.readVaruint();
      const packed = r.readBytes(packedLen);
      const values = unpackBitsInt32(packed, count, bitWidth, minDirect);
      for (let i = 0; i < count; i++) {
        out[i] = values[i] / scale;
      }
    } else {
      for (let i = 0; i < count; i++) {
        out[i] = r.readVarint32() / scale;
      }
    }
    const excCount = r.readVaruint();
    for (let i = 0; i < excCount; i++) {
      const idx = r.readVaruint();
      out[idx] = r.readFloat64LE();
    }
    return out;
  }

  if (encoding === 'rle') {
    const runCount = r.readVaruint();
    let idx = 0;
    for (let i = 0; i < runCount; i++) {
      const v = readTypedScalar(r, type);
      const len = r.readVaruint();
      out.fill(v, idx, idx + len);
      idx += len;
    }
    return out;
  }

  if (encoding === 'bss') {
    const transposed = r.readBytes(count * 8);
    const scratch = new Uint8Array(count * 8);
    for (let i = 0; i < count; i++) {
      for (let b = 0; b < 8; b++) {
        scratch[i * 8 + b] = transposed[b * count + i];
      }
    }
    const view = new DataView(scratch.buffer, scratch.byteOffset, scratch.byteLength);
    for (let i = 0; i < count; i++) {
      out[i] = view.getFloat64(i * 8, true);
    }
    return out;
  }

  if (encoding === 'prefix') {
    const allAscii = r.readUint8() === 1;
    if (allAscii) {
      const totalOutBytes = r.readVaruint();
      const flat = new Uint8Array(totalOutBytes);
      const lens = new Int32Array(count);
      let flatPos = 0;
      let prevStart = 0;
      for (let i = 0; i < count; i++) {
        const shared = r.readVaruint();
        const suffixLen = r.readVaruint();
        const curStart = flatPos;
        if (shared > 0) {
          flat.copyWithin(curStart, prevStart, prevStart + shared);
          flatPos += shared;
        }
        if (suffixLen > 0) {
          const suffix = r.readBytes(suffixLen);
          flat.set(suffix, flatPos);
          flatPos += suffixLen;
        }
        lens[i] = shared + suffixLen;
        prevStart = curStart;
      }
      const joined = decodeUtf8(flat, 0, flatPos);
      let pos = 0;
      for (let i = 0; i < count; i++) {
        const len = lens[i];
        out[i] = joined.slice(pos, pos + len);
        pos += len;
      }
      return out;
    }
    let scratch = new Uint8Array(256);
    for (let i = 0; i < count; i++) {
      const shared = r.readVaruint();
      const suffixLen = r.readVaruint();
      const totalLen = shared + suffixLen;
      if (totalLen > scratch.length) {
        const next = new Uint8Array(Math.max(totalLen * 2, 256));
        if (shared > 0) next.set(scratch.subarray(0, shared), 0);
        scratch = next;
      }
      if (suffixLen > 0) {
        const suffix = r.readBytes(suffixLen);
        scratch.set(suffix, shared);
      }
      out[i] = decodeUtf8(scratch, 0, totalLen);
    }
    return out;
  }

  throw new Error(`Unsupported encoding: ${encoding}`);
}
