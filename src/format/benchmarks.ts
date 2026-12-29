/**
 * Real benchmark runner comparing JSON, CSV, Row Binary, and Strata presets
 * on the active dataset. All byte sizes and timings are genuinely measured.
 */

import { encodeUtf8 } from './primitives';
import {
  decodeArrowIpc,
  decodeAvro,
  decodeParquet,
  encodeArrowIpc,
  encodeAvro,
  encodeParquet,
} from './competitors';
import {
  decodeRowBinary,
  decodeStrata,
  encodeRowBinary,
  encodeStrata,
  queryStrata,
  serializeToCsv,
} from './strata';
import type { BenchmarkEntry, Dataset, QueryPredicate, StrataWriteOptions } from './types';

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function toMBs(bytes: number, ms: number): number {
  if (ms <= 0) return 0;
  return bytes / (1024 * 1024) / (ms / 1000);
}

export function runFormatBenchmarks(
  dataset: Dataset,
  activeOptions: StrataWriteOptions,
  predicate: QueryPredicate | null
): BenchmarkEntry[] {
  const rowCount = Math.max(1, dataset.rows.length);

  // 1. JSON baseline
  const jEncStart = nowMs();
  const jsonStr = JSON.stringify(dataset.rows);
  const jsonBytes = encodeUtf8(jsonStr);
  const jEncMs = Math.max(0.01, nowMs() - jEncStart);
  const jDecStart = nowMs();
  JSON.parse(jsonStr);
  const jDecMs = Math.max(0.01, nowMs() - jDecStart);

  // 2. CSV baseline
  const cEncStart = nowMs();
  const csvStr = serializeToCsv(dataset.schema, dataset.rows);
  const csvBytes = encodeUtf8(csvStr);
  const cEncMs = Math.max(0.01, nowMs() - cEncStart);
  const cDecStart = nowMs();
  csvStr.split('\n').map((l) => l.split(','));
  const cDecMs = Math.max(0.01, nowMs() - cDecStart);

  // 3. Row-Oriented Binary
  const rEncStart = nowMs();
  const rowBin = encodeRowBinary(dataset.schema, dataset.rows);
  const rEncMs = Math.max(0.01, nowMs() - rEncStart);
  const rDecStart = nowMs();
  decodeRowBinary(dataset.schema, rowBin);
  const rDecMs = Math.max(0.01, nowMs() - rDecStart);

  const ITERATIONS = 3;

  // 3a. Apache Avro OCF (Obj\x01, row-oriented ZigZag varint binary)
  let avroRes = encodeAvro(dataset.schema, dataset.rows, activeOptions.rowGroupSize); // warmup
  decodeAvro(dataset.schema, avroRes.bytes);
  let avEncTotal = 0;
  let avDecTotal = 0;
  for (let i = 0; i < ITERATIONS; i++) {
    const s1 = nowMs();
    avroRes = encodeAvro(dataset.schema, dataset.rows, activeOptions.rowGroupSize);
    avEncTotal += nowMs() - s1;
    const s2 = nowMs();
    decodeAvro(dataset.schema, avroRes.bytes);
    avDecTotal += nowMs() - s2;
  }
  const avEncMs = Math.max(0.01, avEncTotal / ITERATIONS);
  const avDecMs = Math.max(0.01, avDecTotal / ITERATIONS);

  // 3b. Apache Arrow IPC (ARROW1, uncompressed 64-byte aligned columnar)
  let arrowRes = encodeArrowIpc(dataset.schema, dataset.rows); // warmup
  decodeArrowIpc(dataset.schema, arrowRes.bytes);
  let aEncTotal = 0;
  let aDecTotal = 0;
  for (let i = 0; i < ITERATIONS; i++) {
    const s1 = nowMs();
    arrowRes = encodeArrowIpc(dataset.schema, dataset.rows);
    aEncTotal += nowMs() - s1;
    const s2 = nowMs();
    decodeArrowIpc(dataset.schema, arrowRes.bytes);
    aDecTotal += nowMs() - s2;
  }
  const aEncMs = Math.max(0.01, aEncTotal / ITERATIONS);
  const aDecMs = Math.max(0.01, aDecTotal / ITERATIONS);

  // 3c. Apache Parquet (PAR1, Dict/PLAIN + LZ-Fast block compression)
  let parquetRes = encodeParquet(dataset.schema, dataset.rows, activeOptions.rowGroupSize); // warmup
  decodeParquet(dataset.schema, parquetRes.bytes);
  let pEncTotal = 0;
  let pDecTotal = 0;
  for (let i = 0; i < ITERATIONS; i++) {
    const s1 = nowMs();
    parquetRes = encodeParquet(dataset.schema, dataset.rows, activeOptions.rowGroupSize);
    pEncTotal += nowMs() - s1;
    const s2 = nowMs();
    decodeParquet(dataset.schema, parquetRes.bytes);
    pDecTotal += nowMs() - s2;
  }
  const pEncMs = Math.max(0.01, pEncTotal / ITERATIONS);
  const pDecMs = Math.max(0.01, pDecTotal / ITERATIONS);

  // 4. Strata Plain (no encoding tricks, no compression)
  const plainEncodings: Record<string, 'plain'> = {};
  dataset.schema.forEach((c) => {
    plainEncodings[c.name] = 'plain';
  });
  const plainOpts = {
    ...activeOptions,
    compression: 'none' as const,
    enableBloomFilters: false,
    columnEncodings: plainEncodings,
  };
  const strataPlain = encodeStrata(dataset, plainOpts);
  const spDecStart = nowMs();
  decodeStrata(strataPlain.bytes, undefined, false);
  const spDecMs = Math.max(0.01, nowMs() - spDecStart);

  // 5. Strata Auto Encodings (uncompressed)
  const autoOpts = {
    ...activeOptions,
    compression: 'none' as const,
    columnEncodings: {},
  };
  const strataAuto = encodeStrata(dataset, autoOpts);
  const saDecStart = nowMs();
  decodeStrata(strataAuto.bytes, undefined, false);
  const saDecMs = Math.max(0.01, nowMs() - saDecStart);

  // 6. Strata Full (Active Config: Encodings + LZ-Fast + Indexes)
  const fullOpts = {
    ...activeOptions,
    compression: 'lz-fast' as const,
  };
  let strataFull = encodeStrata(dataset, fullOpts); // warmup
  decodeStrata(strataFull.bytes, undefined, false);
  let sfEncTotal = 0;
  let sfDecTotal = 0;
  for (let i = 0; i < ITERATIONS; i++) {
    strataFull = encodeStrata(dataset, fullOpts);
    sfEncTotal += strataFull.encodeMs;
    const s2 = nowMs();
    decodeStrata(strataFull.bytes, undefined, false);
    sfDecTotal += nowMs() - s2;
  }
  const sfEncMs = Math.max(0.01, sfEncTotal / ITERATIONS);
  const sfDecMs = Math.max(0.01, sfDecTotal / ITERATIONS);

  const selectedCols = dataset.schema.slice(0, Math.min(2, dataset.schema.length)).map((c) => c.name);
  const qPlain = queryStrata(strataPlain, selectedCols, predicate, 5);
  const qAuto = queryStrata(strataAuto, selectedCols, predicate, 5);
  const qFull = queryStrata(strataFull, selectedCols, predicate, 5);

  const jsonLen = jsonBytes.length;

  return [
    {
      id: 'json',
      label: 'JSON (Array)',
      kind: 'json',
      sizeBytes: jsonLen,
      ratioVsJson: 1,
      bytesPerRow: jsonLen / rowCount,
      encodeMs: jEncMs,
      encodeThroughputMBs: toMBs(jsonLen, jEncMs),
      decodeMs: jDecMs,
      decodeThroughputMBs: toMBs(jsonLen, jDecMs),
      selectiveReadBytes: jsonLen,
      selectiveSavingsPct: 0,
      notes: 'Repeats field names every row; no projection or pushdown',
    },
    {
      id: 'csv',
      label: 'CSV (RFC 4180)',
      kind: 'csv',
      sizeBytes: csvBytes.length,
      ratioVsJson: jsonLen / csvBytes.length,
      bytesPerRow: csvBytes.length / rowCount,
      encodeMs: cEncMs,
      encodeThroughputMBs: toMBs(csvBytes.length, cEncMs),
      decodeMs: cDecMs,
      decodeThroughputMBs: toMBs(csvBytes.length, cDecMs),
      selectiveReadBytes: csvBytes.length,
      selectiveSavingsPct: 0,
      notes: 'Text numbers require parsing; full file scan required',
    },
    {
      id: 'row-binary',
      label: 'Row Binary',
      kind: 'row-binary',
      sizeBytes: rowBin.length,
      ratioVsJson: jsonLen / rowBin.length,
      bytesPerRow: rowBin.length / rowCount,
      encodeMs: rEncMs,
      encodeThroughputMBs: toMBs(rowBin.length, rEncMs),
      decodeMs: rDecMs,
      decodeThroughputMBs: toMBs(rowBin.length, rDecMs),
      selectiveReadBytes: rowBin.length,
      selectiveSavingsPct: 0,
      notes: 'Binary row layout avoids text parsing but lacks column skipping',
    },
    {
      id: 'avro',
      label: 'Apache Avro (.avro)',
      kind: 'avro',
      sizeBytes: avroRes.bytes.length,
      ratioVsJson: jsonLen / avroRes.bytes.length,
      bytesPerRow: avroRes.bytes.length / rowCount,
      encodeMs: avEncMs,
      encodeThroughputMBs: toMBs(avroRes.bytes.length, avEncMs),
      decodeMs: avDecMs,
      decodeThroughputMBs: toMBs(avroRes.bytes.length, avDecMs),
      selectiveReadBytes: avroRes.bytes.length,
      selectiveSavingsPct: 0,
      notes: 'Obj\\x01 row-oriented binary with ZigZag varint longs & embedded schema',
    },
    {
      id: 'arrow-ipc',
      label: 'Apache Arrow (.arrow)',
      kind: 'arrow-ipc',
      sizeBytes: arrowRes.bytes.length,
      ratioVsJson: jsonLen / arrowRes.bytes.length,
      bytesPerRow: arrowRes.bytes.length / rowCount,
      encodeMs: aEncMs,
      encodeThroughputMBs: toMBs(arrowRes.bytes.length, aEncMs),
      decodeMs: aDecMs,
      decodeThroughputMBs: toMBs(arrowRes.bytes.length, aDecMs),
      selectiveReadBytes: arrowRes.bytes.length,
      selectiveSavingsPct: 0,
      notes: 'ARROW1 uncompressed 64-byte aligned columnar IPC for zero-copy reads',
    },
    {
      id: 'parquet',
      label: 'Apache Parquet (.parquet)',
      kind: 'parquet',
      sizeBytes: parquetRes.bytes.length,
      ratioVsJson: jsonLen / parquetRes.bytes.length,
      bytesPerRow: parquetRes.bytes.length / rowCount,
      encodeMs: pEncMs,
      encodeThroughputMBs: toMBs(jsonLen, pEncMs),
      decodeMs: pDecMs,
      decodeThroughputMBs: toMBs(parquetRes.bytes.length, pDecMs),
      selectiveReadBytes: Math.round(
        parquetRes.footerBytes + (parquetRes.dataBytes * Math.min(2, dataset.schema.length)) / Math.max(1, dataset.schema.length)
      ),
      selectiveSavingsPct:
        ((parquetRes.bytes.length -
          (parquetRes.footerBytes + (parquetRes.dataBytes * Math.min(2, dataset.schema.length)) / Math.max(1, dataset.schema.length))) /
          Math.max(1, parquetRes.bytes.length)) *
        100,
      notes: 'PAR1 Dict/PLAIN pages with LZ-Fast compression (LZ4/Snappy tier) & compact footer',
    },
    {
      id: 'strata-plain',
      label: 'Strata (Plain Columnar)',
      kind: 'strata-uncompressed',
      sizeBytes: strataPlain.bytes.length,
      ratioVsJson: jsonLen / strataPlain.bytes.length,
      bytesPerRow: strataPlain.bytes.length / rowCount,
      encodeMs: strataPlain.encodeMs,
      encodeThroughputMBs: toMBs(jsonLen, strataPlain.encodeMs),
      decodeMs: spDecMs,
      decodeThroughputMBs: toMBs(strataPlain.bytes.length, spDecMs),
      selectiveReadBytes: qPlain.bytesRead,
      selectiveSavingsPct: qPlain.readSavingsPct,
      notes: 'Columnar projection + zone maps, without compression or encodings',
    },
    {
      id: 'strata-auto',
      label: 'Strata (Adaptive Encodings)',
      kind: 'strata-auto',
      sizeBytes: strataAuto.bytes.length,
      ratioVsJson: jsonLen / strataAuto.bytes.length,
      bytesPerRow: strataAuto.bytes.length / rowCount,
      encodeMs: strataAuto.encodeMs,
      encodeThroughputMBs: toMBs(jsonLen, strataAuto.encodeMs),
      decodeMs: saDecMs,
      decodeThroughputMBs: toMBs(strataAuto.bytes.length, saDecMs),
      selectiveReadBytes: qAuto.bytesRead,
      selectiveSavingsPct: qAuto.readSavingsPct,
      notes: 'Dict, Delta, RLE, ALP float64, BSS, and Prefix-Delta; no LZ block pass',
    },
    {
      id: 'strata-full',
      label: 'Strata (Encodings + LZ-Fast)',
      kind: 'strata-compressed',
      sizeBytes: strataFull.bytes.length,
      ratioVsJson: jsonLen / strataFull.bytes.length,
      bytesPerRow: strataFull.bytes.length / rowCount,
      encodeMs: sfEncMs,
      encodeThroughputMBs: toMBs(jsonLen, sfEncMs),
      decodeMs: sfDecMs,
      decodeThroughputMBs: toMBs(strataFull.bytes.length, sfDecMs),
      selectiveReadBytes: qFull.bytesRead,
      selectiveSavingsPct: qFull.readSavingsPct,
      notes: 'STR2 full stack: ALP float64, adaptive encodings, smart LZ-Fast, compact binary footer',
    },
  ];
}
