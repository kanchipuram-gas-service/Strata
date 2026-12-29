/**
 * Strata (.strata) columnar container encoder, decoder, verifier,
 * binary layout mapper, and predicate-pushdown query engine.
 *
 * File Layout:
 *   [0..4]                       Magic header "STR2"
 *   [4]                          Format version (uint8 = 2)
 *   [5]                          Flags (bit0=crc32, bit1=bloom, bit2=zonemap, bit3=compact-binary-footer)
 *   [6..footerOffset]            Row Groups -> contiguous Column Chunks:
 *                                  [optional validity bitmap bytes]
 *                                  [encoded column payload, optionally LZ-Fast]
 *   [footerOffset..footerEnd]    Compact Binary Footer (varints + raw Bloom bytes)
 *   [end-12..end-8]              Footer length (uint32 LE)
 *   [end-8..end-4]               Footer CRC32 (uint32 LE)
 *   [end-4..end]                 Magic trailer "STR2"
 */

import {
  CODE_TO_ENCODING,
  ENCODING_CODES,
  decodeNonNullValues,
  encodeNonNullValues,
  encodeValidityBitmap,
  estimateRawColumnBytes,
  normalizeEncodingForType,
  profileColumnValues,
  type ScalarValue,
} from './encodings';
import {
  BloomFilter,
  ByteReader,
  ByteWriter,
  crc32,
  decodeUtf8,
  encodeUtf8,
  lzFastCompress,
  lzFastDecompress,
} from './primitives';
import { encodeArrowIpc, encodeAvro, encodeParquet } from './competitors';
import {
  STRATA_MAGIC,
  STRATA_VERSION,
  type BinarySegment,
  type ChunkMetadata,
  type ColumnSchema,
  type CompressionType,
  type ConcreteEncoding,
  type DataRow,
  type Dataset,
  type EncodedStrataFile,
  type QueryPredicate,
  type QueryResult,
  type RowGroupMetadata,
  type RowGroupQueryTrace,
  type StrataFooter,
  type StrataWriteOptions,
} from './types';

const EMPTY_BITMAP = new Uint8Array(0);

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function compareScalars(a: ScalarValue, b: ScalarValue, type: ColumnSchema['type']): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (type === 'string') return String(a) < String(b) ? -1 : 1;
  if (type === 'boolean') return (a ? 1 : 0) - (b ? 1 : 0);
  return Number(a) - Number(b);
}

export function serializeToCsv(schema: ColumnSchema[], rows: DataRow[]): string {
  const escape = (v: ScalarValue): string => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    if (s.includes(',') || s.includes('"') || s.includes('\n')) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };
  const header = schema.map((c) => escape(c.name)).join(',');
  const lines = new Array<string>(rows.length + 1);
  lines[0] = header;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    lines[i + 1] = schema.map((c) => escape(r[c.name] ?? null)).join(',');
  }
  return lines.join('\n');
}

export function encodeRowBinary(schema: ColumnSchema[], rows: DataRow[]): Uint8Array {
  const w = new ByteWriter(rows.length * schema.length * 8 + 16);
  w.writeVaruint(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    for (let c = 0; c < schema.length; c++) {
      const col = schema[c];
      const v = r[col.name];
      if (v === null || v === undefined) {
        w.writeUint8(0);
        continue;
      }
      w.writeUint8(1);
      if (col.type === 'int64' || col.type === 'timestamp') {
        w.writeBigInt64LE(BigInt(Math.round(Number(v))));
      } else if (col.type === 'float64') {
        w.writeFloat64LE(Number(v));
      } else if (col.type === 'boolean') {
        w.writeUint8(v ? 1 : 0);
      } else {
        w.writeString(String(v));
      }
    }
  }
  return w.toUint8Array();
}

export function decodeRowBinary(schema: ColumnSchema[], bytes: Uint8Array): DataRow[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  const readVaruint = () => {
    let result = 0;
    let shift = 0;
    while (true) {
      const b = bytes[pos++];
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
  };
  const rowCount = readVaruint();
  const rows = new Array<DataRow>(rowCount);
  for (let i = 0; i < rowCount; i++) {
    const row: DataRow = {};
    for (let c = 0; c < schema.length; c++) {
      const col = schema[c];
      const present = bytes[pos++];
      if (present === 0) {
        row[col.name] = null;
        continue;
      }
      if (col.type === 'int64' || col.type === 'timestamp') {
        row[col.name] = Number(view.getBigInt64(pos, true));
        pos += 8;
      } else if (col.type === 'float64') {
        row[col.name] = view.getFloat64(pos, true);
        pos += 8;
      } else if (col.type === 'boolean') {
        row[col.name] = bytes[pos++] !== 0;
      } else {
        const len = readVaruint();
        row[col.name] = decodeUtf8(bytes, pos, pos + len);
        pos += len;
      }
    }
    rows[i] = row;
  }
  return rows;
}

export function buildBinarySegments(bytes: Uint8Array, footer: StrataFooter): BinarySegment[] {
  const segments: BinarySegment[] = [
    {
      id: 'header',
      kind: 'header',
      label: 'File Header',
      sublabel: `${STRATA_MAGIC} · v${footer.version} · flags`,
      byteOffset: 0,
      byteLength: 6,
    },
  ];

  let lastDataEnd = 6;
  for (const rg of footer.rowGroups) {
    for (const chunk of rg.chunks) {
      segments.push({
        id: `rg${rg.index}-${chunk.columnName}`,
        kind: 'chunk',
        label: `RG${rg.index} · ${chunk.columnName}`,
        sublabel: `${chunk.encoding}${chunk.compression === 'lz-fast' ? ' + lz-fast' : ''}`,
        byteOffset: chunk.byteOffset,
        byteLength: chunk.storedBytes,
        rowGroupIndex: rg.index,
        columnName: chunk.columnName,
        encoding: chunk.encoding,
        compression: chunk.compression,
        crc32: chunk.crc32,
        chunk,
      });
      lastDataEnd = Math.max(lastDataEnd, chunk.byteOffset + chunk.storedBytes);
    }
  }

  const trailerOffset = bytes.length - 12;
  const footerLength = Math.max(0, trailerOffset - lastDataEnd);
  segments.push({
    id: 'footer',
    kind: 'footer',
    label: 'Metadata Footer',
    sublabel: `${footer.rowGroups.length} row groups · schema · indexes`,
    byteOffset: lastDataEnd,
    byteLength: footerLength,
  });

  segments.push({
    id: 'trailer',
    kind: 'trailer',
    label: 'Footer Trailer',
    sublabel: `len · crc32 · ${STRATA_MAGIC}`,
    byteOffset: trailerOffset,
    byteLength: 12,
  });

  return segments;
}

const TYPE_TO_CODE: Record<ColumnSchema['type'], number> = {
  int64: 0,
  float64: 1,
  string: 2,
  boolean: 3,
  timestamp: 4,
};

const CODE_TO_TYPE: Record<number, ColumnSchema['type']> = {
  0: 'int64',
  1: 'float64',
  2: 'string',
  3: 'boolean',
  4: 'timestamp',
};

function writeFooterScalar(w: ByteWriter, type: ColumnSchema['type'], v: ScalarValue): void {
  if (type === 'int64' || type === 'timestamp') {
    w.writeBigInt64LE(BigInt(Math.round(Number(v ?? 0))));
  } else if (type === 'float64') {
    w.writeFloat64LE(Number(v ?? 0));
  } else if (type === 'boolean') {
    w.writeUint8(v ? 1 : 0);
  } else {
    w.writeString(String(v ?? ''));
  }
}

function readFooterScalar(r: ByteReader, type: ColumnSchema['type']): ScalarValue {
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

function writeBinaryFooter(footer: StrataFooter): Uint8Array {
  const fw = new ByteWriter(Math.max(256, footer.rowGroups.length * footer.schema.length * 32));
  fw.writeVaruint(footer.version);
  fw.writeVaruint(footer.totalRows);
  fw.writeVaruint(footer.rowGroupSize);
  fw.writeUint8(footer.compression === 'lz-fast' ? 1 : 0);
  fw.writeUint8((footer.enableZoneMaps ? 1 : 0) | (footer.enableBloomFilters ? 2 : 0));
  fw.writeFloat64LE(Date.parse(footer.createdAt) || Date.now());

  fw.writeVaruint(footer.schema.length);
  for (let i = 0; i < footer.schema.length; i++) {
    const col = footer.schema[i];
    fw.writeString(col.name);
    fw.writeUint8(TYPE_TO_CODE[col.type] | (col.nullable ? 0x80 : 0));
  }

  fw.writeVaruint(footer.rowGroups.length);
  for (let r = 0; r < footer.rowGroups.length; r++) {
    const rg = footer.rowGroups[r];
    fw.writeVaruint(rg.rowOffset);
    fw.writeVaruint(rg.rowCount);
    fw.writeVaruint(rg.byteOffset);
    fw.writeVaruint(rg.byteLength);
    fw.writeVaruint(rg.chunks.length);
    for (let c = 0; c < rg.chunks.length; c++) {
      const ch = rg.chunks[c];
      const hasZone = ch.min !== undefined && ch.max !== undefined && ch.min !== null && ch.max !== null;
      const hasBloom = ch.bloomFilter !== undefined;
      const encByte =
        (ENCODING_CODES[ch.encoding] & 0x0f) |
        (ch.compression === 'lz-fast' ? 0x10 : 0) |
        (ch.hasNullBitmap ? 0x20 : 0) |
        (hasZone ? 0x40 : 0) |
        (hasBloom ? 0x80 : 0);
      fw.writeVaruint(ch.columnIndex);
      fw.writeUint8(encByte);
      fw.writeVaruint(ch.byteOffset);
      fw.writeVaruint(ch.storedBytes);
      fw.writeVaruint(ch.encodedBytes);
      fw.writeVaruint(ch.rawEstimateBytes);
      if (ch.hasNullBitmap) {
        fw.writeVaruint(ch.bitmapBytes);
        fw.writeVaruint(ch.nullCount);
      }
      fw.writeVaruint(ch.distinctCount);
      fw.writeUint32LE(ch.crc32);
      if (hasZone) {
        writeFooterScalar(fw, ch.type, ch.min ?? null);
        writeFooterScalar(fw, ch.type, ch.max ?? null);
      }
      if (hasBloom && ch.bloomFilter) {
        fw.writeVaruint(ch.bloomFilter.bitCount);
        fw.writeUint8(ch.bloomFilter.hashCount);
        fw.writeVaruint(ch.bloomFilter.bits.length);
        fw.writeBytes(ch.bloomFilter.bits);
      }
    }
  }
  return fw.toUint8Array();
}

function readBinaryFooter(payload: Uint8Array): StrataFooter {
  const r = new ByteReader(payload);
  const version = r.readVaruint();
  const totalRows = r.readVaruint();
  const rowGroupSize = r.readVaruint();
  const compression: CompressionType = r.readUint8() === 1 ? 'lz-fast' : 'none';
  const fFlags = r.readUint8();
  const enableZoneMaps = (fFlags & 1) !== 0;
  const enableBloomFilters = (fFlags & 2) !== 0;
  const createdAtMs = r.readFloat64LE();

  const schemaLen = r.readVaruint();
  const schema: ColumnSchema[] = new Array(schemaLen);
  for (let i = 0; i < schemaLen; i++) {
    const name = r.readString();
    const typeNullable = r.readUint8();
    schema[i] = {
      name,
      type: CODE_TO_TYPE[typeNullable & 0x7f] ?? 'string',
      nullable: (typeNullable & 0x80) !== 0,
    };
  }

  const rgCount = r.readVaruint();
  const rowGroups: RowGroupMetadata[] = new Array(rgCount);
  for (let ri = 0; ri < rgCount; ri++) {
    const rowOffset = r.readVaruint();
    const rowCount = r.readVaruint();
    const byteOffset = r.readVaruint();
    const byteLength = r.readVaruint();
    const chunkCount = r.readVaruint();
    const chunks: ChunkMetadata[] = new Array(chunkCount);
    for (let ci = 0; ci < chunkCount; ci++) {
      const columnIndex = r.readVaruint();
      const encByte = r.readUint8();
      const col = schema[columnIndex];
      const encoding = CODE_TO_ENCODING[encByte & 0x0f] ?? 'plain';
      const chunkCompression: CompressionType = (encByte & 0x10) !== 0 ? 'lz-fast' : 'none';
      const hasNullBitmap = (encByte & 0x20) !== 0;
      const hasZone = (encByte & 0x40) !== 0;
      const hasBloom = (encByte & 0x80) !== 0;

      const chByteOffset = r.readVaruint();
      const storedBytes = r.readVaruint();
      const encodedBytes = r.readVaruint();
      const rawEstimateBytes = r.readVaruint();
      let bitmapBytes = 0;
      let nullCount = 0;
      if (hasNullBitmap) {
        bitmapBytes = r.readVaruint();
        nullCount = r.readVaruint();
      }
      const distinctCount = r.readVaruint();
      const chunkCrc = r.readUint32LE();

      let minVal: ScalarValue | undefined = undefined;
      let maxVal: ScalarValue | undefined = undefined;
      if (hasZone) {
        minVal = readFooterScalar(r, col.type);
        maxVal = readFooterScalar(r, col.type);
      }

      let bloomFilter = undefined;
      if (hasBloom) {
        const bitCount = r.readVaruint();
        const hashCount = r.readUint8();
        const bitsLen = r.readVaruint();
        const bits = r.readBytes(bitsLen);
        bloomFilter = { bitCount, hashCount, bits };
      }

      chunks[ci] = {
        columnIndex,
        columnName: col.name,
        type: col.type,
        encoding,
        compression: chunkCompression,
        byteOffset: chByteOffset,
        storedBytes,
        encodedBytes,
        rawEstimateBytes,
        bitmapBytes,
        hasNullBitmap,
        nullCount,
        valueCount: rowCount,
        distinctCount,
        crc32: chunkCrc,
        min: minVal,
        max: maxVal,
        bloomFilter,
      };
    }
    rowGroups[ri] = {
      index: ri,
      rowOffset,
      rowCount,
      byteOffset,
      byteLength,
      chunks,
    };
  }

  return {
    format: STRATA_MAGIC,
    version,
    totalRows,
    rowGroupSize,
    compression,
    enableZoneMaps,
    enableBloomFilters,
    schema,
    rowGroups,
    createdAt: new Date(createdAtMs).toISOString(),
  };
}

export function readStrataFooter(bytes: Uint8Array): { footer: StrataFooter; footerOffset: number; footerBytes: number } {
  if (bytes.length < 18) {
    throw new Error('Invalid Strata file: buffer too small');
  }
  const headMagic = decodeUtf8(bytes, 0, 4);
  if (headMagic !== STRATA_MAGIC) {
    throw new Error(`Invalid Strata header magic: expected ${STRATA_MAGIC}, got ${headMagic}`);
  }
  const tailMagic = decodeUtf8(bytes, bytes.length - 4, bytes.length);
  if (tailMagic !== STRATA_MAGIC) {
    throw new Error(`Invalid Strata trailer magic: expected ${STRATA_MAGIC}, got ${tailMagic}`);
  }
  const flags = bytes[5];
  const isCompactBinaryFooter = (flags & 0x08) !== 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const footerLength = view.getUint32(bytes.length - 12, true);
  const expectedFooterCrc = view.getUint32(bytes.length - 8, true);
  const footerOffset = bytes.length - 12 - footerLength;
  if (footerOffset < 6 || footerOffset + footerLength > bytes.length - 12) {
    throw new Error('Invalid Strata footer length');
  }
  const actualFooterCrc = crc32(bytes, footerOffset, footerOffset + footerLength);
  if (actualFooterCrc !== expectedFooterCrc) {
    throw new Error(
      `Footer CRC32 mismatch: expected 0x${expectedFooterCrc.toString(16)}, got 0x${actualFooterCrc.toString(16)}`
    );
  }
  const rawFooterSlice = bytes.subarray(footerOffset, footerOffset + footerLength);
  const footer = isCompactBinaryFooter
    ? readBinaryFooter(rawFooterSlice)
    : (JSON.parse(decodeUtf8(rawFooterSlice)) as StrataFooter);
  return { footer, footerOffset, footerBytes: footerLength + 12 };
}

function readChunkColumn(
  bytes: Uint8Array,
  chunk: ChunkMetadata,
  rowCount: number,
  verifyCrc = true
): ScalarValue[] {
  const chunkSlice = bytes.subarray(chunk.byteOffset, chunk.byteOffset + chunk.storedBytes);
  if (verifyCrc) {
    const actual = crc32(chunkSlice);
    if (actual !== chunk.crc32) {
      throw new Error(
        `Chunk CRC32 mismatch on ${chunk.columnName}: expected 0x${chunk.crc32.toString(16)}, got 0x${actual.toString(16)}`
      );
    }
  }

  const bitmapBytes = chunk.hasNullBitmap ? chunkSlice.subarray(0, chunk.bitmapBytes) : new Uint8Array(0);
  const dataBytes = chunkSlice.subarray(chunk.bitmapBytes);
  const encodedPayload = chunk.compression === 'lz-fast' ? lzFastDecompress(dataBytes) : dataBytes;
  const nonNullValues = decodeNonNullValues(encodedPayload, chunk.type, chunk.encoding);

  if (!chunk.hasNullBitmap) {
    return nonNullValues;
  }

  const result = new Array<ScalarValue>(rowCount);
  let idx = 0;
  for (let i = 0; i < rowCount; i++) {
    result[i] = ((bitmapBytes[i >>> 3] >>> (i & 7)) & 1) === 1 ? nonNullValues[idx++] : null;
  }
  return result;
}

export function encodeStrata(dataset: Dataset, options: StrataWriteOptions): EncodedStrataFile {
  const t0 = nowMs();
  const rgSize = Math.max(100, Math.floor(options.rowGroupSize || 2500));

  // Optional sorting by a chosen column dramatically boosts RLE, Delta, and Zone Map pruning
  const workingRows = options.sortColumn
    ? [...dataset.rows].sort((a, b) => {
        const col = dataset.schema.find((c) => c.name === options.sortColumn);
        if (!col) return 0;
        return compareScalars(a[col.name] ?? null, b[col.name] ?? null, col.type);
      })
    : dataset.rows;

  const writer = new ByteWriter(Math.max(256, workingRows.length * dataset.schema.length * 4));
  // Header: Magic (4) + Version (1) + Flags (1)
  writer.writeBytes(encodeUtf8(STRATA_MAGIC));
  writer.writeUint8(STRATA_VERSION);
  const flags =
    1 | // CRC32 enabled
    (options.enableBloomFilters ? 2 : 0) |
    (options.enableZoneMaps ? 4 : 0) |
    8; // Compact binary footer enabled
  writer.writeUint8(flags);

  const rowGroups: RowGroupMetadata[] = [];
  const autoReasons: Record<string, string> = {};
  let totalRawEstimate = 0;

  for (let rowOffset = 0, rgIdx = 0; rowOffset < workingRows.length; rowOffset += rgSize, rgIdx++) {
    const endRow = Math.min(rowOffset + rgSize, workingRows.length);
    const rgRowCount = endRow - rowOffset;
    const rgByteOffset = writer.length;
    const chunks: ChunkMetadata[] = [];

    for (let colIdx = 0; colIdx < dataset.schema.length; colIdx++) {
      const col = dataset.schema[colIdx];
      const values = new Array<ScalarValue>(rgRowCount);
      for (let i = 0; i < rgRowCount; i++) {
        const v = workingRows[rowOffset + i][col.name];
        values[i] = v === undefined ? null : v;
      }

      const rawEstimateBytes = estimateRawColumnBytes(values, col.type);
      totalRawEstimate += rawEstimateBytes;

      const profile = profileColumnValues(col, values);
      const requested = options.columnEncodings[col.name] ?? 'auto';
      const chosenEncoding: ConcreteEncoding =
        requested === 'auto'
          ? profile.recommendedEncoding
          : normalizeEncodingForType(requested, col.type, profile.recommendedEncoding);

      if (rgIdx === 0 && requested === 'auto') {
        autoReasons[col.name] = profile.reason;
      }

      let bitmapBytes: Uint8Array;
      let nullCount = profile.nullCount;
      if (nullCount === 0) {
        bitmapBytes = EMPTY_BITMAP;
      } else {
        const bmp = encodeValidityBitmap(values);
        bitmapBytes = bmp.bytes;
        nullCount = bmp.nullCount;
      }
      const nonNullValues: ScalarValue[] =
        nullCount === 0 ? values : values.filter((v): v is Exclude<ScalarValue, null> => v !== null);

      const encodedPayload = encodeNonNullValues(nonNullValues, col.type, chosenEncoding);
      let storedPayload = encodedPayload;
      let appliedCompression: CompressionType = 'none';

      // Smart encoding-aware LZ-Fast pass: skip already bit-packed / tiny streams
      const skipLz =
        encodedPayload.length < 128 ||
        chosenEncoding === 'alp' ||
        chosenEncoding === 'rle' ||
        (chosenEncoding === 'plain' && col.type === 'boolean');
      if (options.compression === 'lz-fast' && !skipLz) {
        const compressed = lzFastCompress(encodedPayload);
        if (compressed.length < encodedPayload.length) {
          storedPayload = compressed;
          appliedCompression = 'lz-fast';
        }
      }

      const chunkByteOffset = writer.length;
      if (bitmapBytes.length > 0) {
        writer.writeBytes(bitmapBytes);
      }
      writer.writeBytes(storedPayload);
      const storedBytes = bitmapBytes.length + storedPayload.length;

      // Zero-copy in-place CRC32 directly over the written slice
      const chunkCrc = writer.crc32Range(chunkByteOffset, writer.length);

      let minVal: ScalarValue = null;
      let maxVal: ScalarValue = null;
      if (options.enableZoneMaps && nonNullValues.length > 0) {
        minVal = nonNullValues[0];
        maxVal = nonNullValues[0];
        if (col.type === 'string') {
          for (let i = 1; i < nonNullValues.length; i++) {
            const v = nonNullValues[i] as string;
            if (v < (minVal as string)) minVal = v;
            else if (v > (maxVal as string)) maxVal = v;
          }
        } else if (col.type === 'boolean') {
          let sawFalse = minVal === false;
          let sawTrue = minVal === true;
          for (let i = 1; i < nonNullValues.length; i++) {
            if (nonNullValues[i]) sawTrue = true;
            else sawFalse = true;
            if (sawFalse && sawTrue) break;
          }
          minVal = sawFalse ? false : true;
          maxVal = sawTrue ? true : false;
        } else {
          let mn = minVal as number;
          let mx = maxVal as number;
          for (let i = 1; i < nonNullValues.length; i++) {
            const v = nonNullValues[i] as number;
            if (v < mn) mn = v;
            else if (v > mx) mx = v;
          }
          minVal = mn;
          maxVal = mx;
        }
      }

      // Bloom filters are valuable for point lookups on *unsorted* low/medium-cardinality columns;
      // sorted columns are already pruned exactly by Zone Maps at 16 bytes instead of kilobytes.
      let bloomFilterMeta = undefined;
      const bloomUseful =
        !profile.isSortedAsc &&
        ((col.type === 'string' && profile.distinctCount <= 512) ||
          (col.type === 'int64' && profile.distinctCount <= 512));
      if (options.enableBloomFilters && bloomUseful && nonNullValues.length > 0) {
        const bf = BloomFilter.create(
          Math.max(16, profile.distinctCount),
          Math.max(4, Math.min(16, options.bloomBitsPerKey || 10))
        );
        const seen = new Set<ScalarValue>();
        for (let i = 0; i < nonNullValues.length; i++) {
          const v = nonNullValues[i];
          if (!seen.has(v)) {
            seen.add(v);
            bf.add(String(v));
          }
        }
        bloomFilterMeta = bf.serialize();
      }

      chunks.push({
        columnIndex: colIdx,
        columnName: col.name,
        type: col.type,
        encoding: chosenEncoding,
        compression: appliedCompression,
        byteOffset: chunkByteOffset,
        storedBytes,
        encodedBytes: encodedPayload.length,
        rawEstimateBytes,
        bitmapBytes: bitmapBytes.length,
        hasNullBitmap: bitmapBytes.length > 0,
        nullCount,
        valueCount: rgRowCount,
        distinctCount: profile.distinctCount,
        crc32: chunkCrc,
        min: options.enableZoneMaps ? minVal : undefined,
        max: options.enableZoneMaps ? maxVal : undefined,
        bloomFilter: bloomFilterMeta,
      });
    }

    rowGroups.push({
      index: rgIdx,
      rowOffset,
      rowCount: rgRowCount,
      byteOffset: rgByteOffset,
      byteLength: writer.length - rgByteOffset,
      chunks,
    });
  }

  const footer: StrataFooter = {
    format: STRATA_MAGIC,
    version: STRATA_VERSION,
    totalRows: workingRows.length,
    rowGroupSize: rgSize,
    compression: options.compression,
    enableZoneMaps: options.enableZoneMaps,
    enableBloomFilters: options.enableBloomFilters,
    schema: dataset.schema,
    rowGroups,
    createdAt: new Date().toISOString(),
  };

  const footerBytes = writeBinaryFooter(footer);
  const footerCrc = crc32(footerBytes);
  writer.writeBytes(footerBytes);
  writer.writeUint32LE(footerBytes.length);
  writer.writeUint32LE(footerCrc);
  writer.writeBytes(encodeUtf8(STRATA_MAGIC));

  const bytes = writer.toUint8Array();
  const encodeMs = Math.max(0.01, nowMs() - t0);

  // Compute real baseline sizes for comparison
  const jsonBytes = encodeUtf8(JSON.stringify(workingRows)).length;
  const csvBytes = encodeUtf8(serializeToCsv(dataset.schema, workingRows)).length;
  const rowBinaryBytes = encodeRowBinary(dataset.schema, workingRows).length;
  const avroBytes = encodeAvro(dataset.schema, workingRows, rgSize).bytes.length;
  const arrowBytes = encodeArrowIpc(dataset.schema, workingRows).bytes.length;
  const parquetBytes = encodeParquet(dataset.schema, workingRows, rgSize).bytes.length;

  // Verify round-trip losslessness
  const vStart = nowMs();
  let verified = false;
  let verifyError: string | undefined;
  try {
    const decoded = decodeStrata(bytes, undefined, true);
    if (decoded.length !== workingRows.length) {
      throw new Error(`Row count mismatch: expected ${workingRows.length}, got ${decoded.length}`);
    }
    const sampleIndices = [
      0,
      Math.floor(workingRows.length * 0.25),
      Math.floor(workingRows.length * 0.5),
      Math.floor(workingRows.length * 0.75),
      Math.max(0, workingRows.length - 1),
    ];
    for (const rIdx of sampleIndices) {
      if (rIdx >= workingRows.length) continue;
      for (const col of dataset.schema) {
        const expected = workingRows[rIdx][col.name] ?? null;
        const actual = decoded[rIdx][col.name] ?? null;
        if (col.type === 'float64' && typeof expected === 'number' && typeof actual === 'number') {
          if (Math.abs(expected - actual) > 1e-12) {
            throw new Error(`Float mismatch at row ${rIdx}, col ${col.name}`);
          }
        } else if (expected !== actual) {
          throw new Error(`Value mismatch at row ${rIdx}, col ${col.name}: ${expected} !== ${actual}`);
        }
      }
    }
    verified = true;
  } catch (err) {
    verifyError = err instanceof Error ? err.message : String(err);
  }
  const verifyMs = Math.max(0.01, nowMs() - vStart);

  return {
    bytes,
    footer,
    segments: buildBinarySegments(bytes, footer),
    autoReasons,
    encodeMs,
    rawEstimateBytes: totalRawEstimate,
    jsonBytes,
    csvBytes,
    rowBinaryBytes,
    avroBytes,
    arrowBytes,
    parquetBytes,
    verified,
    verifyMs,
    verifyError,
  };
}

export function decodeStrata(
  bytes: Uint8Array,
  selectedColumns?: string[],
  verifyCrc = true
): DataRow[] {
  const { footer } = readStrataFooter(bytes);
  const colSet = selectedColumns && selectedColumns.length > 0 ? new Set(selectedColumns) : null;
  const rows: DataRow[] = new Array(footer.totalRows);
  for (let i = 0; i < footer.totalRows; i++) rows[i] = {};

  for (let ri = 0; ri < footer.rowGroups.length; ri++) {
    const rg = footer.rowGroups[ri];
    const rowOffset = rg.rowOffset;
    const rowCount = rg.rowCount;
    const chunks = rg.chunks;
    for (let ci = 0; ci < chunks.length; ci++) {
      const chunk = chunks[ci];
      const colName = chunk.columnName;
      if (colSet && !colSet.has(colName)) continue;
      const values = readChunkColumn(bytes, chunk, rowCount, verifyCrc);
      for (let i = 0; i < rowCount; i++) {
        rows[rowOffset + i][colName] = values[i];
      }
    }
  }
  return rows;
}

function parsePredicateValue(raw: string, type: ColumnSchema['type']): ScalarValue {
  if (type === 'boolean') {
    return raw.toLowerCase() === 'true' || raw === '1';
  }
  if (type === 'int64' || type === 'float64' || type === 'timestamp') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : raw;
  }
  return raw;
}

function evaluateRowPredicate(
  cell: ScalarValue,
  operator: QueryPredicate['operator'],
  target: ScalarValue,
  type: ColumnSchema['type']
): boolean {
  if (cell === null || cell === undefined) return false;
  if (operator === 'contains') {
    return String(cell).toLowerCase().includes(String(target).toLowerCase());
  }
  const cmp = compareScalars(cell, target, type);
  switch (operator) {
    case '=':
      return type === 'string'
        ? String(cell) === String(target)
        : cmp === 0;
    case '!=':
      return type === 'string'
        ? String(cell) !== String(target)
        : cmp !== 0;
    case '>':
      return cmp > 0;
    case '>=':
      return cmp >= 0;
    case '<':
      return cmp < 0;
    case '<=':
      return cmp <= 0;
  }
}

export function queryStrata(
  encoded: EncodedStrataFile,
  selectedColumns: string[],
  predicate: QueryPredicate | null,
  sampleLimit = 50
): QueryResult {
  const { bytes, footer } = encoded;
  const effectiveCols =
    selectedColumns.length > 0
      ? selectedColumns
      : footer.schema.map((c) => c.name);
  const projectedSet = new Set(effectiveCols);
  const predColSchema = predicate
    ? footer.schema.find((c) => c.name === predicate.column) ?? null
    : null;
  const predTarget =
    predicate && predColSchema
      ? parsePredicateValue(predicate.value, predColSchema.type)
      : null;

  const trailerAndHeaderBytes = 18;
  const footerMetaBytes =
    encoded.segments.find((s) => s.kind === 'footer')?.byteLength ?? 0;
  const baseReadBytes = trailerAndHeaderBytes + footerMetaBytes;

  let totalDataBytes = 0;
  let projectedBytesSaved = 0;
  let predicateBytesSaved = 0;
  let bytesRead = baseReadBytes;
  let matchedCount = 0;
  let rowGroupsScanned = 0;
  let rowGroupsPrunedZone = 0;
  let rowGroupsPrunedBloom = 0;
  const sampleRows: DataRow[] = [];
  const traces: RowGroupQueryTrace[] = [];

  const t0 = nowMs();

  for (const rg of footer.rowGroups) {
    totalDataBytes += rg.byteLength;
    const neededCols = new Set(effectiveCols);
    if (predColSchema) neededCols.add(predColSchema.name);

    const rgProjectedBytes = rg.chunks
      .filter((c) => neededCols.has(c.columnName))
      .reduce((acc, c) => acc + c.storedBytes, 0);
    const rgUnprojectedBytes = rg.byteLength - rgProjectedBytes;
    projectedBytesSaved += rgUnprojectedBytes;

    // 1. Evaluate Zone Map & Bloom Filter pushdown on predicate column
    let pruned: 'zone' | 'bloom' | null = null;
    let pruneReason = 'All checks passed; scanned required columns';

    if (predicate && predColSchema && predTarget !== null && predicate.value.trim() !== '') {
      const pChunk = rg.chunks.find((c) => c.columnName === predicate.column);
      if (pChunk) {
        const hasZone =
          footer.enableZoneMaps && pChunk.min !== undefined && pChunk.max !== undefined && pChunk.min !== null && pChunk.max !== null;

        if (hasZone) {
          const min = pChunk.min as ScalarValue;
          const max = pChunk.max as ScalarValue;
          const cmpMin = compareScalars(predTarget, min, predColSchema.type);
          const cmpMax = compareScalars(predTarget, max, predColSchema.type);

          if (predicate.operator === '=' && (cmpMin < 0 || cmpMax > 0)) {
            pruned = 'zone';
            pruneReason = `Zone Map [${String(min)} .. ${String(max)}] excludes ${predicate.value}`;
          } else if (predicate.operator === '>' && cmpMax >= 0) {
            pruned = 'zone';
            pruneReason = `Zone Map max (${String(max)}) is not > ${predicate.value}`;
          } else if (predicate.operator === '>=' && cmpMax > 0) {
            pruned = 'zone';
            pruneReason = `Zone Map max (${String(max)}) is < ${predicate.value}`;
          } else if (predicate.operator === '<' && cmpMin <= 0) {
            pruned = 'zone';
            pruneReason = `Zone Map min (${String(min)}) is not < ${predicate.value}`;
          } else if (predicate.operator === '<=' && cmpMin < 0) {
            pruned = 'zone';
            pruneReason = `Zone Map min (${String(min)}) is > ${predicate.value}`;
          }
        }

        if (!pruned && predicate.operator === '=' && pChunk.bloomFilter) {
          const bf = BloomFilter.deserialize(pChunk.bloomFilter);
          if (!bf.mightContain(String(predTarget))) {
            pruned = 'bloom';
            pruneReason = `Bloom Filter confirms "${predicate.value}" is absent in RG${rg.index}`;
          }
        }
      }
    }

    if (pruned) {
      if (pruned === 'zone') rowGroupsPrunedZone++;
      else rowGroupsPrunedBloom++;
      predicateBytesSaved += rgProjectedBytes;
      traces.push({
        rowGroupIndex: rg.index,
        rowOffset: rg.rowOffset,
        rowCount: rg.rowCount,
        status: pruned === 'zone' ? 'pruned-zone' : 'pruned-bloom',
        reason: pruneReason,
        matchedRows: 0,
        bytesRead: 0,
        bytesSkipped: rg.byteLength,
      });
      continue;
    }

    // Scan predicate column first (late materialization!)
    rowGroupsScanned++;
    let matchIndices: number[] | null = null;
    let decodedPredVals: ScalarValue[] | null = null;
    let rgBytesRead = 0;

    if (predicate && predColSchema && predTarget !== null && predicate.value.trim() !== '') {
      const pChunk = rg.chunks.find((c) => c.columnName === predicate.column);
      if (pChunk) {
        rgBytesRead += pChunk.storedBytes;
        const pVals = readChunkColumn(bytes, pChunk, rg.rowCount, false);
        decodedPredVals = pVals;
        matchIndices = [];
        for (let i = 0; i < rg.rowCount; i++) {
          if (evaluateRowPredicate(pVals[i], predicate.operator, predTarget, predColSchema.type)) {
            matchIndices.push(i);
          }
        }
        if (matchIndices.length === 0) {
          // Late materialization skips reading the remaining projected columns!
          const otherProjectedBytes = rgProjectedBytes - pChunk.storedBytes;
          predicateBytesSaved += otherProjectedBytes;
          bytesRead += rgBytesRead;
          traces.push({
            rowGroupIndex: rg.index,
            rowOffset: rg.rowOffset,
            rowCount: rg.rowCount,
            status: 'scanned',
            reason: `Scanned ${predicate.column} only (0 matches — skipped other columns)`,
            matchedRows: 0,
            bytesRead: rgBytesRead,
            bytesSkipped: rg.byteLength - rgBytesRead,
          });
          continue;
        }
      }
    }

    // Decode remaining projected columns
    const colData: Record<string, ScalarValue[]> = {};
    for (const chunk of rg.chunks) {
      if (!projectedSet.has(chunk.columnName)) continue;
      if (predicate && predColSchema && chunk.columnName === predColSchema.name && decodedPredVals !== null) {
        colData[chunk.columnName] = decodedPredVals;
        continue;
      }
      rgBytesRead += chunk.storedBytes;
      colData[chunk.columnName] = readChunkColumn(bytes, chunk, rg.rowCount, false);
    }
    bytesRead += rgBytesRead;

    const indices = matchIndices ?? Array.from({ length: rg.rowCount }, (_, i) => i);
    matchedCount += indices.length;

    for (let k = 0; k < indices.length && sampleRows.length < sampleLimit; k++) {
      const i = indices[k];
      const row: DataRow = {};
      for (const colName of effectiveCols) {
        row[colName] = colData[colName]?.[i] ?? null;
      }
      sampleRows.push(row);
    }

    traces.push({
      rowGroupIndex: rg.index,
      rowOffset: rg.rowOffset,
      rowCount: rg.rowCount,
      status: 'scanned',
      reason:
        matchIndices !== null
          ? `Matched ${indices.length.toLocaleString()} of ${rg.rowCount.toLocaleString()} rows`
          : `Projected ${effectiveCols.length}/${footer.schema.length} columns`,
      matchedRows: indices.length,
      bytesRead: rgBytesRead,
      bytesSkipped: rg.byteLength - rgBytesRead,
    });
  }

  const executionMs = Math.max(0.01, nowMs() - t0);

  // Measure full scan baseline time for comparison
  const f0 = nowMs();
  decodeStrata(bytes, undefined, false);
  const fullScanMs = Math.max(0.01, nowMs() - f0);

  const totalFileBytes = bytes.length;
  const clampedBytesRead = Math.min(bytesRead, totalFileBytes);
  const bytesSkipped = Math.max(0, totalFileBytes - clampedBytesRead);
  const readSavingsPct = totalFileBytes > 0 ? (bytesSkipped / totalFileBytes) * 100 : 0;

  return {
    selectedColumns: effectiveCols,
    predicate,
    totalRows: footer.totalRows,
    matchedCount,
    sampleRows,
    totalFileBytes,
    footerBytes: footerMetaBytes + 12,
    bytesRead: clampedBytesRead,
    bytesSkipped,
    readSavingsPct,
    rowGroupsTotal: footer.rowGroups.length,
    rowGroupsScanned,
    rowGroupsPrunedZone,
    rowGroupsPrunedBloom,
    projectedBytesSaved,
    predicateBytesSaved,
    executionMs,
    fullScanMs,
    traces,
  };
}
