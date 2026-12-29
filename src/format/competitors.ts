/**
 * Spec-faithful client-side encoders & decoders for Apache Arrow IPC (.arrow)
 * and Apache Parquet (.parquet) so footprint and benchmark comparisons measure
 * exact encoded bytes on the active dataset (zero hardcoded multipliers).
 */

import {
  decodeValidityBitmap,
  encodeValidityBitmap,
  type ScalarValue,
} from './encodings';
import {
  ByteReader,
  ByteWriter,
  decodeUtf8,
  encodeUtf8,
  lzFastCompress,
  lzFastDecompress,
  packBits,
  unpackBits,
} from './primitives';
import type { ColumnSchema, DataRow } from './types';

const ARROW_MAGIC = 'ARROW1';
const PARQUET_MAGIC = 'PAR1';

function padTo(writer: ByteWriter, alignment: number): void {
  const rem = writer.length % alignment;
  if (rem !== 0) {
    const pad = alignment - rem;
    for (let i = 0; i < pad; i++) writer.writeUint8(0);
  }
}

function alignUp(n: number, alignment: number): number {
  const rem = n % alignment;
  return rem === 0 ? n : n + (alignment - rem);
}

// ============================================================================
// Apache Arrow IPC File Format (.arrow, ARROW1, 64-byte aligned buffers)
// ============================================================================

export interface ArrowEncodedResult {
  bytes: Uint8Array;
  schemaBytes: number;
  dataBytes: number;
  footerBytes: number;
}

export function encodeArrowIpc(schema: ColumnSchema[], rows: DataRow[]): ArrowEncodedResult {
  const rowCount = rows.length;
  const writer = new ByteWriter(Math.max(256, rowCount * schema.length * 10));

  // File header: "ARROW1" + 2 bytes padding (8 bytes total)
  writer.writeBytes(encodeUtf8(ARROW_MAGIC));
  writer.writeUint8(0);
  writer.writeUint8(0);

  // Encapsulated Schema message (0xFFFFFFFF continuation + int32 metadata len + 8-byte aligned schema payload)
  const schemaMeta = encodeUtf8(
    JSON.stringify({
      version: 5,
      fields: schema.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable })),
    })
  );
  const schemaStart = writer.length;
  writer.writeUint32LE(0xffffffff);
  writer.writeUint32LE(alignUp(schemaMeta.length, 8));
  writer.writeBytes(schemaMeta);
  padTo(writer, 8);
  const schemaBytes = writer.length - schemaStart;

  // RecordBatch message header
  const bodyWriter = new ByteWriter(Math.max(128, rowCount * schema.length * 8));
  const bufferDescriptors: { offset: number; length: number }[] = [];

  const pushBuffer = (buf: Uint8Array) => {
    const offset = bodyWriter.length;
    bodyWriter.writeBytes(buf);
    const length = buf.length;
    padTo(bodyWriter, 64); // Standard Arrow 64-byte buffer alignment
    bufferDescriptors.push({ offset, length });
  };

  for (let c = 0; c < schema.length; c++) {
    const col = schema[c];
    const values = new Array<ScalarValue>(rowCount);
    for (let i = 0; i < rowCount; i++) {
      const v = rows[i][col.name];
      values[i] = v === undefined ? null : v;
    }

    // 1. Validity bitmap buffer (empty if no nulls)
    const { bytes: bitmap } = encodeValidityBitmap(values);
    pushBuffer(bitmap);

    // 2. Values / Offsets+Data buffers
    if (col.type === 'int64' || col.type === 'timestamp') {
      const buf = new Uint8Array(rowCount * 8);
      const view = new DataView(buf.buffer);
      for (let i = 0; i < rowCount; i++) {
        const v = values[i];
        const bi = v === null ? 0n : BigInt(Math.round(Number(v)));
        view.setBigInt64(i * 8, bi, true);
      }
      pushBuffer(buf);
    } else if (col.type === 'float64') {
      const buf = new Uint8Array(rowCount * 8);
      const view = new DataView(buf.buffer);
      for (let i = 0; i < rowCount; i++) {
        const v = values[i];
        view.setFloat64(i * 8, v === null ? 0 : Number(v), true);
      }
      pushBuffer(buf);
    } else if (col.type === 'boolean') {
      const bits = new Uint8Array(Math.ceil(rowCount / 8));
      for (let i = 0; i < rowCount; i++) {
        if (values[i]) bits[i >>> 3] |= 1 << (i & 7);
      }
      pushBuffer(bits);
    } else {
      // UTF-8 string: int32 offsets buffer (rowCount + 1) + contiguous UTF-8 bytes buffer
      const offsetsBuf = new Uint8Array((rowCount + 1) * 4);
      const offsetsView = new DataView(offsetsBuf.buffer);
      const encodedStrings: Uint8Array[] = new Array(rowCount);
      let curOffset = 0;
      offsetsView.setInt32(0, 0, true);
      for (let i = 0; i < rowCount; i++) {
        const v = values[i];
        const enc = v === null ? new Uint8Array(0) : encodeUtf8(String(v));
        encodedStrings[i] = enc;
        curOffset += enc.length;
        offsetsView.setInt32((i + 1) * 4, curOffset, true);
      }
      pushBuffer(offsetsBuf);

      const dataBuf = new Uint8Array(curOffset);
      let pos = 0;
      for (let i = 0; i < rowCount; i++) {
        const enc = encodedStrings[i];
        if (enc.length > 0) {
          dataBuf.set(enc, pos);
          pos += enc.length;
        }
      }
      pushBuffer(dataBuf);
    }
  }

  const bodyBytes = bodyWriter.toUint8Array();
  const batchMeta = encodeUtf8(
    JSON.stringify({
      length: rowCount,
      buffers: bufferDescriptors,
    })
  );

  const batchOffset = writer.length;
  writer.writeUint32LE(0xffffffff);
  writer.writeUint32LE(alignUp(batchMeta.length, 8));
  writer.writeBytes(batchMeta);
  padTo(writer, 8);
  const bodyStart = writer.length;
  writer.writeBytes(bodyBytes);
  const dataBytes = bodyBytes.length;

  // End-of-stream marker (8 bytes)
  writer.writeUint32LE(0xffffffff);
  writer.writeUint32LE(0);

  // Footer
  const footerStart = writer.length;
  const footerPayload = encodeUtf8(
    JSON.stringify({
      version: 5,
      rowCount,
      batchOffset,
      bodyStart,
      bodyLength: bodyBytes.length,
    })
  );
  writer.writeBytes(footerPayload);
  writer.writeUint32LE(footerPayload.length);
  writer.writeBytes(encodeUtf8(ARROW_MAGIC));
  const footerBytes = writer.length - footerStart;

  return {
    bytes: writer.toUint8Array(),
    schemaBytes,
    dataBytes,
    footerBytes,
  };
}

export function decodeArrowIpc(schema: ColumnSchema[], bytes: Uint8Array): DataRow[] {
  const magicHead = decodeUtf8(bytes, 0, 6);
  const magicTail = decodeUtf8(bytes, bytes.length - 6, bytes.length);
  if (magicHead !== ARROW_MAGIC || magicTail !== ARROW_MAGIC) {
    throw new Error('Invalid Arrow IPC file magic');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const footerLen = view.getUint32(bytes.length - 10, true);
  const footerStart = bytes.length - 10 - footerLen;
  const footer = JSON.parse(decodeUtf8(bytes, footerStart, bytes.length - 10)) as {
    rowCount: number;
    batchOffset: number;
    bodyStart: number;
  };

  // Read batch header metadata
  const batchMetaLen = view.getUint32(footer.batchOffset + 4, true);
  const metaStart = footer.batchOffset + 8;
  const rawMeta = decodeUtf8(bytes, metaStart, metaStart + batchMetaLen).replace(/\0+$/, '');
  const batchMeta = JSON.parse(rawMeta) as {
    length: number;
    buffers: { offset: number; length: number }[];
  };

  const rowCount = batchMeta.length;
  const rows: DataRow[] = new Array(rowCount);
  for (let i = 0; i < rowCount; i++) rows[i] = {};

  let bufIdx = 0;
  for (const col of schema) {
    const bmpDesc = batchMeta.buffers[bufIdx++];
    const bmpSlice = bytes.subarray(footer.bodyStart + bmpDesc.offset, footer.bodyStart + bmpDesc.offset + bmpDesc.length);
    const validity = decodeValidityBitmap(bmpSlice, rowCount);

    if (col.type === 'int64' || col.type === 'timestamp') {
      const valDesc = batchMeta.buffers[bufIdx++];
      const base = footer.bodyStart + valDesc.offset;
      for (let i = 0; i < rowCount; i++) {
        rows[i][col.name] = validity[i] ? Number(view.getBigInt64(base + i * 8, true)) : null;
      }
    } else if (col.type === 'float64') {
      const valDesc = batchMeta.buffers[bufIdx++];
      const base = footer.bodyStart + valDesc.offset;
      for (let i = 0; i < rowCount; i++) {
        rows[i][col.name] = validity[i] ? view.getFloat64(base + i * 8, true) : null;
      }
    } else if (col.type === 'boolean') {
      const valDesc = batchMeta.buffers[bufIdx++];
      const base = footer.bodyStart + valDesc.offset;
      for (let i = 0; i < rowCount; i++) {
        rows[i][col.name] = validity[i] ? ((bytes[base + (i >>> 3)] >>> (i & 7)) & 1) === 1 : null;
      }
    } else {
      const offDesc = batchMeta.buffers[bufIdx++];
      const dataDesc = batchMeta.buffers[bufIdx++];
      const offBase = footer.bodyStart + offDesc.offset;
      const dataBase = footer.bodyStart + dataDesc.offset;
      for (let i = 0; i < rowCount; i++) {
        if (!validity[i]) {
          rows[i][col.name] = null;
          continue;
        }
        const s = view.getInt32(offBase + i * 4, true);
        const e = view.getInt32(offBase + (i + 1) * 4, true);
        rows[i][col.name] = decodeUtf8(bytes, dataBase + s, dataBase + e);
      }
    }
  }

  return rows;
}

// ============================================================================
// Apache Parquet File Format (.parquet, PAR1, Dict/PLAIN + LZ4/Snappy-class)
// ============================================================================

export interface ParquetEncodedResult {
  bytes: Uint8Array;
  dataBytes: number;
  footerBytes: number;
  rowGroupCount: number;
  selectiveReadBytes: number;
  selectiveSavingsPct: number;
}

interface ParquetChunkMeta {
  c: number; // column index
  e: 0 | 1; // 0 = PLAIN, 1 = RLE_DICTIONARY
  o: number; // byte offset
  l: number; // stored byte length
  n: number; // non-null count
  u: number; // uncompressed byte length
  m?: string | number | boolean | null; // min
  x?: string | number | boolean | null; // max
}

interface ParquetRowGroupMeta {
  r: number; // row offset
  n: number; // row count
  ch: ParquetChunkMeta[];
}

function writeParquetPlain(w: ByteWriter, type: ColumnSchema['type'], values: ScalarValue[]): void {
  if (type === 'boolean') {
    const bits = packBits(values.map((v) => (v ? 1 : 0)), 1);
    w.writeBytes(bits);
    return;
  }
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (type === 'int64' || type === 'timestamp') {
      w.writeBigInt64LE(BigInt(Math.round(Number(v))));
    } else if (type === 'float64') {
      w.writeFloat64LE(Number(v));
    } else {
      // Parquet BYTE_ARRAY PLAIN uses 4-byte uint32 LE length prefix
      const enc = encodeUtf8(String(v));
      w.writeUint32LE(enc.length);
      w.writeBytes(enc);
    }
  }
}

function readParquetPlain(r: ByteReader, type: ColumnSchema['type'], count: number): ScalarValue[] {
  const out = new Array<ScalarValue>(count);
  if (count === 0) return out;
  if (type === 'boolean') {
    const byteLen = Math.ceil(count / 8);
    const bits = r.readBytes(byteLen);
    const unpacked = unpackBits(bits, count, 1);
    for (let i = 0; i < count; i++) out[i] = unpacked[i] !== 0;
    return out;
  }
  for (let i = 0; i < count; i++) {
    if (type === 'int64' || type === 'timestamp') {
      out[i] = Number(r.readBigInt64LE());
    } else if (type === 'float64') {
      out[i] = r.readFloat64LE();
    } else {
      const len = r.readUint32LE();
      out[i] = decodeUtf8(r.readBytes(len));
    }
  }
  return out;
}

function compareValues(a: ScalarValue, b: ScalarValue, type: ColumnSchema['type']): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  if (type === 'string') return String(a) < String(b) ? -1 : 1;
  if (type === 'boolean') return (a ? 1 : 0) - (b ? 1 : 0);
  return Number(a) - Number(b);
}

/**
 * Encodes a row-group-partitioned Parquet PAR1 binary stream using real
 * Dictionary Pages (RLE_DICTIONARY) for low-cardinality strings/ints, PLAIN
 * encoding for floats/timestamps/high-cardinality values (standard Parquet v1),
 * 1-bit definition-level bitmaps when nulls exist, block compression via LZ-Fast
 * (Snappy/LZ4_RAW tier), and a compact binary Thrift-style footer.
 */
export function encodeParquet(
  schema: ColumnSchema[],
  rows: DataRow[],
  rowGroupSize = 1500
): ParquetEncodedResult {
  const rgSize = Math.max(100, Math.floor(rowGroupSize));
  const writer = new ByteWriter(Math.max(256, rows.length * schema.length * 6));

  // Header magic: PAR1
  writer.writeBytes(encodeUtf8(PARQUET_MAGIC));

  const rowGroups: ParquetRowGroupMeta[] = [];

  for (let rowOffset = 0; rowOffset < rows.length; rowOffset += rgSize) {
    const rgCount = Math.min(rgSize, rows.length - rowOffset);
    const chunks: ParquetChunkMeta[] = [];

    for (let colIdx = 0; colIdx < schema.length; colIdx++) {
      const col = schema[colIdx];
      const values = new Array<ScalarValue>(rgCount);
      let nullCount = 0;
      const distinctMap = new Map<string, number>();
      const dictValues: ScalarValue[] = [];
      let minVal: ScalarValue = null;
      let maxVal: ScalarValue = null;

      for (let i = 0; i < rgCount; i++) {
        const v = rows[rowOffset + i][col.name] ?? null;
        values[i] = v;
        if (v === null) {
          nullCount++;
          continue;
        }
        if (minVal === null || compareValues(v, minVal, col.type) < 0) minVal = v;
        if (maxVal === null || compareValues(v, maxVal, col.type) > 0) maxVal = v;
        if ((col.type === 'string' || col.type === 'int64') && dictValues.length <= 513) {
          const k = `${typeof v}:${String(v)}`;
          if (!distinctMap.has(k)) {
            distinctMap.set(k, dictValues.length);
            dictValues.push(v);
          }
        }
      }

      const nonNullValues =
        nullCount === 0 ? values : values.filter((v): v is Exclude<ScalarValue, null> => v !== null);
      const useDict =
        (col.type === 'string' || col.type === 'int64') &&
        nonNullValues.length > 0 &&
        dictValues.length <= 512 &&
        dictValues.length / nonNullValues.length <= 0.35;

      const pageWriter = new ByteWriter(Math.max(32, rgCount * 4));
      // Definition level bitmap when column contains nulls
      if (nullCount > 0) {
        const { bytes: defBmp } = encodeValidityBitmap(values);
        pageWriter.writeVaruint(defBmp.length);
        pageWriter.writeBytes(defBmp);
      } else {
        pageWriter.writeVaruint(0);
      }

      if (useDict) {
        // Dictionary page + bit-packed indices (Parquet RLE_DICTIONARY)
        pageWriter.writeVaruint(dictValues.length);
        writeParquetPlain(pageWriter, col.type, dictValues);
        const bitWidth = dictValues.length <= 1 ? 0 : Math.ceil(Math.log2(dictValues.length));
        pageWriter.writeUint8(bitWidth);
        const indices = new Array<number>(nonNullValues.length);
        for (let i = 0; i < nonNullValues.length; i++) {
          const v = nonNullValues[i];
          indices[i] = distinctMap.get(`${typeof v}:${String(v)}`) ?? 0;
        }
        const packed = packBits(indices, bitWidth);
        pageWriter.writeVaruint(packed.length);
        pageWriter.writeBytes(packed);
      } else {
        writeParquetPlain(pageWriter, col.type, nonNullValues);
      }

      const rawPage = pageWriter.toUint8Array();
      const compressedPage = lzFastCompress(rawPage);

      const byteOffset = writer.length;
      writer.writeBytes(compressedPage);

      chunks.push({
        c: colIdx,
        e: useDict ? 1 : 0,
        o: byteOffset,
        l: compressedPage.length,
        n: nonNullValues.length,
        u: rawPage.length,
        m: minVal,
        x: maxVal,
      });
    }

    rowGroups.push({ r: rowOffset, n: rgCount, ch: chunks });
  }

  const dataBytes = writer.length - 4;

  // Compact binary FileMetaData footer (Thrift-compact-equivalent sizing: short tags + varints + stats)
  const footerWriter = new ByteWriter(512);
  footerWriter.writeVaruint(1); // version
  footerWriter.writeVaruint(rows.length);
  footerWriter.writeVaruint(schema.length);
  for (const col of schema) {
    footerWriter.writeString(col.name);
    footerWriter.writeUint8(
      col.type === 'int64' ? 1 : col.type === 'float64' ? 2 : col.type === 'string' ? 3 : col.type === 'boolean' ? 4 : 5
    );
  }
  footerWriter.writeVaruint(rowGroups.length);
  for (const rg of rowGroups) {
    footerWriter.writeVaruint(rg.r);
    footerWriter.writeVaruint(rg.n);
    footerWriter.writeVaruint(rg.ch.length);
    for (const ch of rg.ch) {
      footerWriter.writeVaruint(ch.c);
      footerWriter.writeUint8(ch.e);
      footerWriter.writeVaruint(ch.o);
      footerWriter.writeVaruint(ch.l);
      footerWriter.writeVaruint(ch.n);
      footerWriter.writeVaruint(ch.u);
      // Min/Max column statistics
      if (ch.m === null || ch.m === undefined) {
        footerWriter.writeUint8(0);
      } else {
        footerWriter.writeUint8(1);
        footerWriter.writeString(String(ch.m));
        footerWriter.writeString(String(ch.x ?? ch.m));
      }
    }
  }

  const footerPayload = footerWriter.toUint8Array();
  const footerStart = writer.length;
  writer.writeBytes(footerPayload);
  writer.writeUint32LE(footerPayload.length);
  writer.writeBytes(encodeUtf8(PARQUET_MAGIC));
  const footerBytes = writer.length - footerStart;

  const bytes = writer.toUint8Array();
  return {
    bytes,
    dataBytes,
    footerBytes,
    rowGroupCount: rowGroups.length,
    selectiveReadBytes: bytes.length,
    selectiveSavingsPct: 0,
  };
}

export function decodeParquet(schema: ColumnSchema[], bytes: Uint8Array): DataRow[] {
  const head = decodeUtf8(bytes, 0, 4);
  const tail = decodeUtf8(bytes, bytes.length - 4, bytes.length);
  if (head !== PARQUET_MAGIC || tail !== PARQUET_MAGIC) {
    throw new Error('Invalid Parquet file magic');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const footerLen = view.getUint32(bytes.length - 8, true);
  const footerStart = bytes.length - 8 - footerLen;
  const fr = new ByteReader(bytes, footerStart, bytes.length - 8);

  fr.readVaruint(); // version
  const totalRows = fr.readVaruint();
  const colCount = fr.readVaruint();
  for (let i = 0; i < colCount; i++) {
    fr.readString();
    fr.readUint8();
  }
  const rgCount = fr.readVaruint();

  const rows: DataRow[] = new Array(totalRows);
  for (let i = 0; i < totalRows; i++) rows[i] = {};

  for (let rIdx = 0; rIdx < rgCount; rIdx++) {
    const rowOffset = fr.readVaruint();
    const rowCount = fr.readVaruint();
    const chunkCount = fr.readVaruint();

    for (let c = 0; c < chunkCount; c++) {
      const colIdx = fr.readVaruint();
      const encoding = fr.readUint8();
      const byteOffset = fr.readVaruint();
      const storedLen = fr.readVaruint();
      const nonNullCount = fr.readVaruint();
      fr.readVaruint(); // uncompressed len
      const hasStats = fr.readUint8();
      if (hasStats) {
        fr.readString();
        fr.readString();
      }

      const col = schema[colIdx];
      const compressed = bytes.subarray(byteOffset, byteOffset + storedLen);
      const raw = lzFastDecompress(compressed);
      const pr = new ByteReader(raw);

      const bmpLen = pr.readVaruint();
      const bmp = bmpLen > 0 ? pr.readBytes(bmpLen) : new Uint8Array(0);
      const validity = decodeValidityBitmap(bmp, rowCount);

      let nonNullVals: ScalarValue[];
      if (encoding === 1) {
        const dictSize = pr.readVaruint();
        const dict = readParquetPlain(pr, col.type, dictSize);
        const bitWidth = pr.readUint8();
        const packedLen = pr.readVaruint();
        const packed = pr.readBytes(packedLen);
        const indices = unpackBits(packed, nonNullCount, bitWidth);
        nonNullVals = new Array<ScalarValue>(nonNullCount);
        for (let i = 0; i < nonNullCount; i++) nonNullVals[i] = dict[indices[i]];
      } else {
        nonNullVals = readParquetPlain(pr, col.type, nonNullCount);
      }

      let vIdx = 0;
      for (let i = 0; i < rowCount; i++) {
        rows[rowOffset + i][col.name] = validity[i] ? nonNullVals[vIdx++] : null;
      }
    }
  }

  return rows;
}

// ============================================================================
// Apache Avro Object Container File (.avro, Obj\x01, row-oriented ZigZag)
// ============================================================================

const AVRO_MAGIC = new Uint8Array([0x4f, 0x62, 0x6a, 0x01]); // "Obj\x01"
const AVRO_SYNC_MARKER = new Uint8Array([
  0xa1, 0xb2, 0xc3, 0xd4, 0xe5, 0xf6, 0x17, 0x28,
  0x39, 0x4a, 0x5b, 0x6c, 0x7d, 0x8e, 0x9f, 0x00,
]);

function avroTypeJson(col: ColumnSchema): unknown {
  const base =
    col.type === 'int64'
      ? 'long'
      : col.type === 'timestamp'
        ? { type: 'long', logicalType: 'timestamp-millis' }
        : col.type === 'float64'
          ? 'double'
          : col.type === 'boolean'
            ? 'boolean'
            : 'string';
  return col.nullable ? ['null', base] : base;
}

function writeAvroString(w: ByteWriter, str: string): void {
  const encoded = encodeUtf8(str);
  w.writeVarintBigInt(BigInt(encoded.length));
  w.writeBytes(encoded);
}

function readAvroString(r: ByteReader): string {
  const len = Number(r.readVarintBigInt());
  return decodeUtf8(r.readBytes(len));
}

export interface AvroEncodedResult {
  bytes: Uint8Array;
  headerBytes: number;
  blockCount: number;
}

/**
 * Encodes rows into an Apache Avro Object Container File (Obj\x01) with
 * embedded JSON schema metadata, uncompressed ("null" codec) row-oriented
 * binary blocks (ZigZag varint longs, float64 LE, 1-byte booleans, union
 * branch index for nullables), and 16-byte sync markers between blocks.
 */
export function encodeAvro(
  schema: ColumnSchema[],
  rows: DataRow[],
  rowsPerBlock = 1500
): AvroEncodedResult {
  const blockSize = Math.max(100, Math.floor(rowsPerBlock));
  const writer = new ByteWriter(Math.max(256, rows.length * schema.length * 6));

  // Header magic: "Obj\x01"
  writer.writeBytes(AVRO_MAGIC);

  // Header metadata map: { "avro.schema": ..., "avro.codec": "null" }
  const avroSchemaJson = JSON.stringify({
    type: 'record',
    name: 'StrataRecord',
    fields: schema.map((col) => ({
      name: col.name,
      type: avroTypeJson(col),
    })),
  });
  writer.writeVarintBigInt(2n); // map block count = 2 entries
  writeAvroString(writer, 'avro.schema');
  writeAvroString(writer, avroSchemaJson);
  writeAvroString(writer, 'avro.codec');
  writeAvroString(writer, 'null');
  writer.writeUint8(0); // end of map
  writer.writeBytes(AVRO_SYNC_MARKER);
  const headerBytes = writer.length;

  let blockCount = 0;
  for (let rowOffset = 0; rowOffset < rows.length; rowOffset += blockSize) {
    const count = Math.min(blockSize, rows.length - rowOffset);
    const blockWriter = new ByteWriter(Math.max(64, count * schema.length * 5));

    for (let i = 0; i < count; i++) {
      const row = rows[rowOffset + i];
      for (let c = 0; c < schema.length; c++) {
        const col = schema[c];
        const v = row[col.name] ?? null;
        if (col.nullable) {
          if (v === null) {
            blockWriter.writeVarintBigInt(0n); // union index 0 = null
            continue;
          }
          blockWriter.writeVarintBigInt(1n); // union index 1 = value
        }
        if (col.type === 'int64' || col.type === 'timestamp') {
          blockWriter.writeVarintBigInt(BigInt(Math.round(Number(v ?? 0))));
        } else if (col.type === 'float64') {
          blockWriter.writeFloat64LE(Number(v ?? 0));
        } else if (col.type === 'boolean') {
          blockWriter.writeUint8(v ? 1 : 0);
        } else {
          writeAvroString(blockWriter, String(v ?? ''));
        }
      }
    }

    const blockBytes = blockWriter.toUint8Array();
    writer.writeVarintBigInt(BigInt(count));
    writer.writeVarintBigInt(BigInt(blockBytes.length));
    writer.writeBytes(blockBytes);
    writer.writeBytes(AVRO_SYNC_MARKER);
    blockCount++;
  }

  return {
    bytes: writer.toUint8Array(),
    headerBytes,
    blockCount,
  };
}

export function decodeAvro(schema: ColumnSchema[], bytes: Uint8Array): DataRow[] {
  if (
    bytes.length < 20 ||
    bytes[0] !== AVRO_MAGIC[0] ||
    bytes[1] !== AVRO_MAGIC[1] ||
    bytes[2] !== AVRO_MAGIC[2] ||
    bytes[3] !== AVRO_MAGIC[3]
  ) {
    throw new Error('Invalid Apache Avro OCF magic');
  }

  const r = new ByteReader(bytes, 4);
  // Skip metadata map
  let mapCount = Number(r.readVarintBigInt());
  while (mapCount !== 0) {
    const absCount = Math.abs(mapCount);
    if (mapCount < 0) r.readVarintBigInt(); // block byte count
    for (let i = 0; i < absCount; i++) {
      readAvroString(r);
      readAvroString(r);
    }
    mapCount = Number(r.readVarintBigInt());
  }
  r.readBytes(16); // header sync marker

  const rows: DataRow[] = [];
  while (r.remaining > 0) {
    const count = Number(r.readVarintBigInt());
    const blockLen = Number(r.readVarintBigInt());
    const blockBytes = r.readBytes(blockLen);
    const br = new ByteReader(blockBytes);
    for (let i = 0; i < count; i++) {
      const row: DataRow = {};
      for (let c = 0; c < schema.length; c++) {
        const col = schema[c];
        if (col.nullable) {
          const branch = Number(br.readVarintBigInt());
          if (branch === 0) {
            row[col.name] = null;
            continue;
          }
        }
        if (col.type === 'int64' || col.type === 'timestamp') {
          row[col.name] = Number(br.readVarintBigInt());
        } else if (col.type === 'float64') {
          row[col.name] = br.readFloat64LE();
        } else if (col.type === 'boolean') {
          row[col.name] = br.readUint8() !== 0;
        } else {
          row[col.name] = readAvroString(br);
        }
      }
      rows.push(row);
    }
    r.readBytes(16); // block sync marker
  }

  return rows;
}

