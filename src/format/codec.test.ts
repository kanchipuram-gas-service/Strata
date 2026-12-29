import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BloomFilter,
  ByteReader,
  ByteWriter,
  crc32,
  encodeUtf8,
  lzFastCompress,
  lzFastDecompress,
  packBits,
  unpackBits,
  zigzagDecodeBigInt,
  zigzagEncodeBigInt,
} from './primitives';
import {
  decodeNonNullValues,
  decodeValidityBitmap,
  encodeNonNullValues,
  encodeValidityBitmap,
} from './encodings';
import {
  decodeStrata,
  encodeStrata,
  queryStrata,
  readStrataFooter,
} from './strata';
import { generateDataset, parseCustomDataset } from './datasets';
import { runFormatBenchmarks } from './benchmarks';
import {
  decodeArrowIpc,
  decodeAvro,
  decodeParquet,
  encodeArrowIpc,
  encodeAvro,
  encodeParquet,
} from './competitors';
import {
  appendDriftedBatch,
  compactSnapshot,
  createIcebergTable,
  deleteRowsByPredicate,
  evolveAddColumn,
  evolveDropColumn,
  evolveRenameColumn,
  evolveWidenColumn,
  exportTableMetadataJson,
  getActiveSchema,
  getSnapshot,
  queryTableSnapshot,
  rollbackToSnapshot,
} from './tableFormat';
import type { StrataWriteOptions } from './types';

test('zigzag BigInt round-trip handles negative, zero, and epoch timestamps', () => {
  const samples = [0n, 1n, -1n, 42n, -42n, 1735689600000n, -1735689600000n];
  for (const s of samples) {
    assert.equal(zigzagDecodeBigInt(zigzagEncodeBigInt(s)), s);
  }
});

test('varuint and varint ByteWriter/ByteReader round-trip accurately', () => {
  const w = new ByteWriter();
  w.writeVaruint(0);
  w.writeVaruint(127);
  w.writeVaruint(16384);
  w.writeVarintBigInt(-999999999n);
  w.writeVarintBigInt(1735689600123n);
  w.writeString('strata/columnar/utf8-✓');
  const bytes = w.toUint8Array();

  const r = new ByteReader(bytes);
  assert.equal(r.readVaruint(), 0);
  assert.equal(r.readVaruint(), 127);
  assert.equal(r.readVaruint(), 16384);
  assert.equal(r.readVarintBigInt(), -999999999n);
  assert.equal(r.readVarintBigInt(), 1735689600123n);
  assert.equal(r.readString(), 'strata/columnar/utf8-✓');
  assert.equal(r.remaining, 0);
});

test('bit packing round-trips all bit widths cleanly', () => {
  for (const width of [1, 2, 3, 5, 7, 8, 10]) {
    const maxVal = (1 << width) - 1;
    const values = Array.from({ length: 137 }, (_, i) => (i * 19 + 3) & maxVal);
    const packed = packBits(values, width);
    const unpacked = unpackBits(packed, values.length, width);
    assert.deepEqual(unpacked, values);
  }
});

test('CRC32 matches known IEEE 802.3 vector and detects single-bit corruption', () => {
  const vector = encodeUtf8('123456789');
  assert.equal(crc32(vector), 0xcbf43926);
  const mutated = vector.slice();
  mutated[4] ^= 0x01;
  assert.notEqual(crc32(mutated), 0xcbf43926);
});

test('Bloom filter has zero false negatives across serialization', () => {
  const bf = BloomFilter.create(200, 10);
  const keys = Array.from({ length: 200 }, (_, i) => `sensor_${i}`);
  for (const k of keys) bf.add(k);

  const restored = BloomFilter.deserialize(bf.serialize());
  for (const k of keys) {
    assert.equal(restored.mightContain(k), true);
  }
  let falsePositives = 0;
  for (let i = 0; i < 200; i++) {
    if (restored.mightContain(`absent_${i}`)) falsePositives++;
  }
  assert.ok(falsePositives < 20, `Too many false positives: ${falsePositives}`);
});

test('LZ-Fast compresses repetitive data and round-trips losslessly', () => {
  const repetitive = encodeUtf8('us-east,nominal,rack-101;'.repeat(200));
  const comp = lzFastCompress(repetitive);
  assert.ok(comp.length < repetitive.length * 0.25, `Expected strong compression, got ${comp.length}/${repetitive.length}`);
  assert.deepEqual(lzFastDecompress(comp), repetitive);

  const tiny = encodeUtf8('abc');
  assert.deepEqual(lzFastDecompress(lzFastCompress(tiny)), tiny);
});

test('validity bitmap omits bytes when 0% nulls and tracks sparse nulls accurately', () => {
  const dense = [1, 2, 3, 4];
  const denseBmp = encodeValidityBitmap(dense);
  assert.equal(denseBmp.nullCount, 0);
  assert.equal(denseBmp.bytes.length, 0);

  const sparse = [1, null, 3, null, null, 6, 7, null, 9];
  const sparseBmp = encodeValidityBitmap(sparse);
  assert.equal(sparseBmp.nullCount, 4);
  const decoded = decodeValidityBitmap(sparseBmp.bytes, sparse.length);
  assert.deepEqual(decoded, [true, false, true, false, false, true, true, false, true]);
});

test('every concrete column encoding round-trips losslessly', () => {
  const ints = [100, 102, 105, 105, 108, 120, 118, 130, 130, 130];
  for (const enc of ['plain', 'dictionary', 'delta', 'rle'] as const) {
    const encoded = encodeNonNullValues(ints, 'int64', enc);
    assert.deepEqual(decodeNonNullValues(encoded, 'int64', enc), ints, `int64 ${enc}`);
  }

  const floats = [21.5, 21.75, 21.8, 22.125, 22.125, -0.5, 100.3333];
  for (const enc of ['plain', 'dictionary', 'rle', 'bss', 'alp'] as const) {
    const encoded = encodeNonNullValues(floats, 'float64', enc);
    assert.deepEqual(decodeNonNullValues(encoded, 'float64', enc), floats, `float64 ${enc}`);
  }

  const strings = [
    '/api/v2/catalog/list',
    '/api/v2/catalog/detail',
    '/api/v2/catalog/detail',
    '/api/v2/checkout/cart',
    'unicode-λ-✓',
  ];
  for (const enc of ['plain', 'dictionary', 'rle', 'prefix'] as const) {
    const encoded = encodeNonNullValues(strings, 'string', enc);
    assert.deepEqual(decodeNonNullValues(encoded, 'string', enc), strings, `string ${enc}`);
  }

  const asciiStrings = Array.from({ length: 50 }, (_, i) => `ORD-${String(1000 + i).padStart(8, '0')}`);
  assert.deepEqual(decodeNonNullValues(encodeNonNullValues(asciiStrings, 'string', 'prefix'), 'string', 'prefix'), asciiStrings);

  const bools = [true, true, true, false, false, true, false, true, true];
  for (const enc of ['plain', 'rle'] as const) {
    const encoded = encodeNonNullValues(bools, 'boolean', enc);
    assert.deepEqual(decodeNonNullValues(encoded, 'boolean', enc), bools, `boolean ${enc}`);
  }
});

test('ALP float64 encoding is bit-for-bit lossless on decimals, -0, NaN, Infinity, and high-precision exceptions', () => {
  const edgeFloats = [
    19.99,
    20.01,
    -12.345,
    0,
    -0,
    NaN,
    Infinity,
    -Infinity,
    3.141592653589793,
    123456.78,
    -0.001,
    1e12,
  ];
  const encoded = encodeNonNullValues(edgeFloats, 'float64', 'alp');
  const decoded = decodeNonNullValues(encoded, 'float64', 'alp');
  assert.equal(decoded.length, edgeFloats.length);
  for (let i = 0; i < edgeFloats.length; i++) {
    assert.ok(
      Object.is(decoded[i], edgeFloats[i]),
      `ALP mismatch at index ${i}: expected ${String(edgeFloats[i])}, got ${String(decoded[i])}`
    );
  }
});

test('full .strata file round-trips all rows, shrinks vs JSON, and detects footer corruption', () => {
  const ds = generateDataset('iot-telemetry', 1200);
  const opts: StrataWriteOptions = {
    rowGroupSize: 300,
    compression: 'lz-fast',
    enableZoneMaps: true,
    enableBloomFilters: true,
    bloomBitsPerKey: 10,
    columnEncodings: {},
  };
  const encoded = encodeStrata(ds, opts);
  assert.equal(encoded.verified, true, encoded.verifyError);
  assert.equal(encoded.footer.format, 'STR2');
  assert.equal(encoded.footer.version, 2);
  assert.equal(encoded.footer.rowGroups.length, 4);
  assert.ok(encoded.bytes.length < encoded.jsonBytes * 0.35, 'Expected Strata to be much smaller than JSON');

  const decoded = decodeStrata(encoded.bytes, undefined, true);
  assert.equal(decoded.length, ds.rows.length);
  for (let i = 0; i < ds.rows.length; i += 73) {
    assert.deepEqual(decoded[i], ds.rows[i]);
  }

  // Flip a byte in the footer and confirm CRC catches it
  const tampered = encoded.bytes.slice();
  tampered[tampered.length - 20] ^= 0xff;
  assert.throws(() => readStrataFooter(tampered), /CRC32 mismatch/);
});

test('query pushdown prunes row groups and matches full scan results identically', () => {
  const ds = generateDataset('iot-telemetry', 1500);
  const opts: StrataWriteOptions = {
    rowGroupSize: 300,
    compression: 'lz-fast',
    enableZoneMaps: true,
    enableBloomFilters: true,
    bloomBitsPerKey: 10,
    columnEncodings: {},
  };
  const encoded = encodeStrata(ds, opts);
  const predicate = { column: 'region', operator: '=' as const, value: 'eu-west' };
  const q = queryStrata(encoded, ['timestamp', 'region', 'temperature_c'], predicate, 20);

  const expectedCount = ds.rows.filter((r) => r.region === 'eu-west').length;
  assert.equal(q.matchedCount, expectedCount);
  assert.ok(q.rowGroupsPrunedZone + q.rowGroupsPrunedBloom >= 3, 'Expected most row groups pruned');
  assert.ok(q.readSavingsPct > 40, `Expected significant read byte savings, got ${q.readSavingsPct.toFixed(1)}%`);
  assert.ok(q.sampleRows.every((r) => r.region === 'eu-west'));
});

test('custom CSV and JSON import parser infers types and handles quotes & nulls', () => {
  const csv = `id,name,score,active\n1,"Alpha, Inc",92.5,true\n2,Beta,,false\n`;
  const parsedCsv = parseCustomDataset(csv, 'Test CSV');
  assert.equal(parsedCsv.rows.length, 2);
  assert.equal(parsedCsv.schema[0].type, 'int64');
  assert.equal(parsedCsv.schema[2].type, 'float64');
  assert.equal(parsedCsv.schema[3].type, 'boolean');
  assert.equal(parsedCsv.rows[0].name, 'Alpha, Inc');
  assert.equal(parsedCsv.rows[1].score, null);

  const json = JSON.stringify([
    { ts: 1735689600000, msg: 'ok', count: 3 },
    { ts: 1735689601000, msg: 'err', count: 1 },
  ]);
  const parsedJson = parseCustomDataset(json, 'Test JSON');
  assert.equal(parsedJson.schema[0].type, 'timestamp');
  assert.equal(parsedJson.rows.length, 2);
});

test('Apache Arrow IPC and Parquet binary encoders round-trip losslessly with valid magics', () => {
  const ds = generateDataset('iot-telemetry', 600);

  const arrow = encodeArrowIpc(ds.schema, ds.rows);
  assert.equal(new TextDecoder().decode(arrow.bytes.subarray(0, 6)), 'ARROW1');
  assert.equal(new TextDecoder().decode(arrow.bytes.subarray(arrow.bytes.length - 6)), 'ARROW1');
  const arrowRows = decodeArrowIpc(ds.schema, arrow.bytes);
  assert.equal(arrowRows.length, ds.rows.length);
  for (let i = 0; i < ds.rows.length; i += 47) {
    assert.deepEqual(arrowRows[i], ds.rows[i]);
  }

  const parquet = encodeParquet(ds.schema, ds.rows, 200);
  assert.equal(new TextDecoder().decode(parquet.bytes.subarray(0, 4)), 'PAR1');
  assert.equal(new TextDecoder().decode(parquet.bytes.subarray(parquet.bytes.length - 4)), 'PAR1');
  const parquetRows = decodeParquet(ds.schema, parquet.bytes);
  assert.equal(parquetRows.length, ds.rows.length);
  for (let i = 0; i < ds.rows.length; i += 47) {
    assert.deepEqual(parquetRows[i], ds.rows[i]);
  }

  assert.ok(parquet.bytes.length < arrow.bytes.length, 'Expected compressed Parquet to be smaller than uncompressed Arrow IPC');

  const avro = encodeAvro(ds.schema, ds.rows, 200);
  assert.equal(avro.bytes[0], 0x4f); // 'O'
  assert.equal(avro.bytes[1], 0x62); // 'b'
  assert.equal(avro.bytes[2], 0x6a); // 'j'
  assert.equal(avro.bytes[3], 0x01); // 1
  const avroRows = decodeAvro(ds.schema, avro.bytes);
  assert.equal(avroRows.length, ds.rows.length);
  for (let i = 0; i < ds.rows.length; i += 47) {
    assert.deepEqual(avroRows[i], ds.rows[i]);
  }
});

test('STR2 is less than half the byte size of Parquet and far smaller than Avro on 6000-row telemetry', () => {
  const ds = generateDataset('iot-telemetry', 6000);
  const encoded = encodeStrata(ds, {
    rowGroupSize: 1500,
    compression: 'lz-fast',
    enableZoneMaps: true,
    enableBloomFilters: true,
    bloomBitsPerKey: 10,
    columnEncodings: {},
  });
  assert.equal(encoded.verified, true, encoded.verifyError);
  assert.ok(
    encoded.bytes.length < encoded.parquetBytes * 0.5,
    `Expected Strata (${encoded.bytes.length}B) < 50% of Parquet (${encoded.parquetBytes}B)`
  );
  assert.ok(
    encoded.bytes.length < encoded.avroBytes * 0.2,
    `Expected Strata (${encoded.bytes.length}B) < 20% of Avro (${encoded.avroBytes}B)`
  );
});

test('benchmark suite produces real metrics across all 9 format variants including Avro, Arrow, and Parquet', () => {
  const ds = generateDataset('market-ticks', 600);
  const results = runFormatBenchmarks(
    ds,
    {
      rowGroupSize: 200,
      compression: 'lz-fast',
      enableZoneMaps: true,
      enableBloomFilters: true,
      bloomBitsPerKey: 10,
      columnEncodings: {},
    },
    { column: 'symbol', operator: '=', value: 'NVDA' }
  );
  assert.equal(results.length, 9);
  const json = results.find((r) => r.id === 'json')!;
  const avro = results.find((r) => r.id === 'avro')!;
  const arrow = results.find((r) => r.id === 'arrow-ipc')!;
  const parquet = results.find((r) => r.id === 'parquet')!;
  const strataFull = results.find((r) => r.id === 'strata-full')!;
  assert.ok(avro.sizeBytes < json.sizeBytes);
  assert.ok(arrow.sizeBytes < json.sizeBytes);
  assert.ok(parquet.sizeBytes < arrow.sizeBytes);
  assert.ok(strataFull.sizeBytes < parquet.sizeBytes * 0.55);
  assert.ok(strataFull.selectiveSavingsPct > 40);
});

const LAKEHOUSE_WRITE_OPTS: StrataWriteOptions = {
  rowGroupSize: 300,
  compression: 'lz-fast',
  enableZoneMaps: true,
  enableBloomFilters: true,
  bloomBitsPerKey: 10,
  columnEncodings: {},
};

test('Iceberg table creates partitioned immutable STR2 files and valid metadata.json', () => {
  const ds = generateDataset('iot-telemetry', 1200);
  const table = createIcebergTable(ds, LAKEHOUSE_WRITE_OPTS);
  const snap1 = getSnapshot(table);

  assert.equal(table.currentSnapshotId, 's1');
  assert.equal(table.currentSchemaVersion, 1);
  assert.ok(table.partitionSpec !== null, 'Expected auto-selected hidden partition spec');
  assert.ok(snap1.manifest.length >= 2, 'Expected multiple partitioned STR2 files');
  assert.equal(snap1.totalRows, 1200);
  assert.ok(snap1.manifest.every((m) => m.encoded.footer.format === 'STR2'));

  const meta = JSON.parse(exportTableMetadataJson(table));
  assert.equal(meta['format-version'], 2);
  assert.equal(meta['data-file-format'], 'STR2');
  assert.equal(meta['current-snapshot-id'], 's1');
  assert.equal(meta.schemas.length, 1);
  assert.equal(meta.snapshots.length, 1);
});

test('Iceberg zero-rewrite schema evolution (add, rename, widen, drop) preserves old snapshots', () => {
  const ds = generateDataset('iot-telemetry', 800);
  let table = createIcebergTable(ds, LAKEHOUSE_WRITE_OPTS);
  const originalFileIds = getSnapshot(table, 's1').manifest.map((m) => m.fileId);

  // Add column (zero file rewrites)
  table = evolveAddColumn(table, 'humidity_pct', 'float64');
  assert.deepEqual(
    getSnapshot(table).manifest.map((m) => m.fileId),
    originalFileIds
  );

  // Rename partition column & another column
  const schemaAfterAdd = getActiveSchema(table);
  const partFieldId = table.partitionSpec!.sourceFieldId;
  const oldPartName = schemaAfterAdd.fields.find((f) => f.fieldId === partFieldId)!.name;
  table = evolveRenameColumn(table, partFieldId, 'geo_region');

  const sensorField = getActiveSchema(table).fields.find((f) => f.name === 'sensor_id')!;
  table = evolveRenameColumn(table, sensorField.fieldId, 'device_id');

  // Safe widen (int64 -> float64) and verify unsafe widening throws
  const intField = getActiveSchema(table).fields.find((f) => f.type === 'int64')!;
  table = evolveWidenColumn(table, intField.fieldId, 'float64');
  const strField = getActiveSchema(table).fields.find(
    (f) => f.type === 'string' && f.fieldId !== partFieldId && f.fieldId !== sensorField.fieldId
  )!;
  assert.throws(() => evolveWidenColumn(table, strField.fieldId, 'int64'), /Unsafe type change/);

  // Drop non-partition column (hidden in current schema, intact in s1)
  table = evolveDropColumn(table, strField.fieldId);
  assert.equal(
    getActiveSchema(table).fields.some((f) => f.fieldId === strField.fieldId),
    false
  );
  assert.equal(
    getActiveSchema(table, 1).fields.some((f) => f.fieldId === strField.fieldId),
    true
  );

  // Verify old snapshot file IDs still unchanged (zero rewrites!)
  assert.deepEqual(
    getSnapshot(table).manifest.map((m) => m.fileId),
    originalFileIds
  );

  // Query renamed partition column -> hidden partition pruning still skips non-matching files!
  const samplePartVal = String(ds.rows[0][oldPartName]);
  const qPart = queryTableSnapshot(
    table,
    table.currentSnapshotId,
    ['geo_region', 'device_id', 'humidity_pct', intField.name],
    { column: 'geo_region', operator: '=', value: samplePartVal },
    20
  );
  assert.ok(qPart.filesPrunedPartition >= 1, 'Expected hidden partition pruning after rename');
  assert.equal(
    qPart.matchedCount,
    ds.rows.filter((r) => String(r[oldPartName]) === samplePartVal).length
  );
  assert.ok(qPart.sampleRows.every((r) => r.humidity_pct === null));
  assert.ok(qPart.sampleRows.every((r) => typeof r[intField.name] === 'number'));
  assert.ok(qPart.sampleRows.every((r) => r.device_id !== null && r.device_id !== undefined));

  // Time travel back to s1 still returns dropped column under its original name
  const qS1 = queryTableSnapshot(table, 's1', [strField.name, oldPartName], null, 10);
  assert.equal(qS1.matchedCount, 800);
  assert.ok(strField.name in qS1.sampleRows[0]);
});

test('Iceberg drifted append, stats pruning, ACID delete, compaction, and rollback', () => {
  const ds = generateDataset('iot-telemetry', 800);
  let table = createIcebergTable(ds, LAKEHOUSE_WRITE_OPTS);
  const partCol = table.partitionSpec!.sourceName;

  table = evolveAddColumn(table, 'humidity_pct', 'float64');
  table = appendDriftedBatch(table, 400);

  // Total rows = 800 (v1) + 400 (v2)
  assert.equal(getSnapshot(table).totalRows, 1200);
  const filesBeforeCompact = getSnapshot(table).manifest.length;
  assert.ok(filesBeforeCompact > getSnapshot(table, 's1').manifest.length);

  // Filtering on newly added column prunes v1 files that lack humidity_pct
  const qHum = queryTableSnapshot(
    table,
    table.currentSnapshotId,
    [partCol, 'humidity_pct'],
    { column: 'humidity_pct', operator: '>', value: '0' },
    20
  );
  assert.equal(qHum.matchedCount, 400);
  assert.ok(qHum.filesPrunedStats >= 1, 'Expected v1 files without humidity_pct to be pruned');
  assert.ok(qHum.sampleRows.every((r) => typeof r.humidity_pct === 'number' && (r.humidity_pct as number) > 0));

  // Copy-on-write ACID delete leaves non-matching partitions untouched
  const snapBeforeDelete = getSnapshot(table);
  const targetPart = String(ds.rows[0][partCol]);
  const expectedSurvivors =
    snapBeforeDelete.totalRows -
    queryTableSnapshot(table, snapBeforeDelete.snapshotId, [partCol], { column: partCol, operator: '=', value: targetPart }, 1).matchedCount;

  table = deleteRowsByPredicate(table, { column: partCol, operator: '=', value: targetPart });
  const snapAfterDelete = getSnapshot(table);
  assert.equal(snapAfterDelete.totalRows, expectedSurvivors);
  // Prior snapshot still has all 1200 rows
  assert.equal(getSnapshot(table, snapBeforeDelete.snapshotId).totalRows, 1200);
  // Untouched partition files keep identical fileId
  const untouchedKept = snapAfterDelete.manifest.filter((m) =>
    snapBeforeDelete.manifest.some((old) => old.fileId === m.fileId)
  );
  assert.ok(untouchedKept.length >= 1, 'Expected untouched partition files to be reused zero-copy');

  // Compact reduces fragmented files per partition while preserving exact row count
  const preCompactFiles = getSnapshot(table).manifest.length;
  table = compactSnapshot(table);
  const postCompact = getSnapshot(table);
  assert.equal(postCompact.totalRows, expectedSurvivors);
  assert.ok(postCompact.manifest.length <= preCompactFiles);

  // Rollback to s1 and evolve again without schema version collision
  table = rollbackToSnapshot(table, 's1');
  assert.equal(table.currentSnapshotId, 's1');
  assert.equal(getSnapshot(table).totalRows, 800);
  table = evolveAddColumn(table, 'post_rollback_tag', 'string');
  const versions = table.schemas.map((s) => s.version);
  assert.equal(new Set(versions).size, versions.length, 'Expected unique schema versions after rollback');
});

