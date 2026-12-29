/**
 * Iceberg-class table format engine layered on top of immutable Strata (STR2) files:
 * - Stable integer field IDs for zero-rewrite schema evolution (add / rename / drop / widen)
 * - Hidden partitioning with manifest-level partition & min/max file pruning
 * - Immutable ACID snapshots (create, append, delete, evolve-schema, compact)
 * - Instant Time Travel queries & zero-copy rollback
 * - Full schema reconciliation + STR2 in-file Zone Map / Bloom Filter pushdown
 */

import { encodeStrata, queryStrata } from './strata';
import type {
  ColumnSchema,
  ColumnType,
  DataRow,
  Dataset,
  EncodedStrataFile,
  PredicateOperator,
  QueryPredicate,
  StrataWriteOptions,
} from './types';

export interface TableField {
  fieldId: number;
  name: string;
  type: ColumnType;
  nullable: boolean;
  /** Original/previous names this field existed under in older files (for UI lineage) */
  previousNames?: string[];
  /** Schema version when this field was added */
  addedInVersion: number;
  /** True if widened from a narrower type (for UI lineage) */
  widenedFrom?: ColumnType;
}

export interface TableSchemaVersion {
  version: number;
  fields: TableField[];
  note: string;
  createdAt: string;
}

export interface PartitionSpec {
  sourceFieldId: number;
  sourceName: string;
  transform: 'identity';
}

export interface FieldBounds {
  min: string | number | boolean | null;
  max: string | number | boolean | null;
}

export interface ManifestEntry {
  fileId: string;
  path: string;
  encoded: EncodedStrataFile;
  rowCount: number;
  sizeBytes: number;
  schemaVersion: number;
  /** Hidden partition key -> value recorded in the manifest */
  partitionValues: Record<string, string | number | boolean | null>;
  /** Maps stable table fieldId -> physical column name inside this immutable .strata file */
  fieldIdToPhysicalName: Record<number, string>;
  /** Maps stable table fieldId -> physical ColumnType inside this immutable .strata file */
  fieldIdToPhysicalType: Record<number, ColumnType>;
  /** File-level min/max stats keyed by fieldId for manifest pruning before reading footer */
  fieldStats: Record<number, FieldBounds>;
  createdAt: string;
}

export type SnapshotOperation =
  | 'create'
  | 'append'
  | 'delete'
  | 'evolve-schema'
  | 'compact'
  | 'rollback';

export interface TableSnapshot {
  snapshotId: string;
  sequenceNumber: number;
  parentSnapshotId: string | null;
  operation: SnapshotOperation;
  summary: string;
  schemaVersion: number;
  /** Snapshot-scoped active manifest entries (immutable list of live .strata files) */
  manifest: ManifestEntry[];
  totalRows: number;
  totalBytes: number;
  createdAt: string;
}

export interface StrataTable {
  tableUuid: string;
  name: string;
  currentSnapshotId: string;
  currentSchemaVersion: number;
  nextFieldId: number;
  nextFileSeq: number;
  partitionSpec: PartitionSpec | null;
  schemas: TableSchemaVersion[];
  snapshots: TableSnapshot[];
  writeOptions: StrataWriteOptions;
}

export interface FileQueryTrace {
  fileId: string;
  path: string;
  schemaVersion: number;
  partitionLabel: string;
  rowCount: number;
  fileBytes: number;
  status: 'pruned-partition' | 'pruned-stats' | 'scanned';
  reason: string;
  bytesRead: number;
  bytesSkipped: number;
  rowGroupsPruned: number;
  rowGroupsScanned: number;
  matchedRows: number;
}

export interface TableQueryResult {
  snapshotId: string;
  schemaVersion: number;
  selectedColumns: string[];
  predicate: QueryPredicate | null;
  totalFiles: number;
  filesPrunedPartition: number;
  filesPrunedStats: number;
  filesScanned: number;
  totalBytes: number;
  bytesRead: number;
  bytesSkipped: number;
  readSavingsPct: number;
  rowGroupsPruned: number;
  matchedCount: number;
  sampleRows: DataRow[];
  executionMs: number;
  traces: FileQueryTrace[];
}

const SAFE_WIDENING: Record<ColumnType, ColumnType[]> = {
  int64: ['float64', 'string'],
  float64: ['string'],
  boolean: ['string'],
  timestamp: ['string'],
  string: [],
};

export function getWideningTargets(type: ColumnType): ColumnType[] {
  return SAFE_WIDENING[type] ?? [];
}

function nextSchemaVersion(table: StrataTable): number {
  return table.schemas.reduce((max, s) => (s.version > max ? s.version : max), 0) + 1;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function compareScalars(
  a: string | number | boolean | null,
  b: string | number | boolean | null,
  type: ColumnType
): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (type === 'string') return String(a) < String(b) ? -1 : 1;
  if (type === 'boolean') return (a ? 1 : 0) - (b ? 1 : 0);
  return Number(a) - Number(b);
}

function parsePredicateTarget(raw: string, type: ColumnType): string | number | boolean {
  if (type === 'boolean') return raw.toLowerCase() === 'true' || raw === '1';
  if (type === 'int64' || type === 'float64' || type === 'timestamp') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : raw;
  }
  return raw;
}

function widenValue(
  value: string | number | boolean | null | undefined,
  fromType: ColumnType,
  toType: ColumnType
): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (fromType === toType) return value;
  if (toType === 'float64') return Number(value);
  if (toType === 'string') return String(value);
  return value;
}

function boundsExcludePredicate(
  min: string | number | boolean | null,
  max: string | number | boolean | null,
  op: PredicateOperator,
  target: string | number | boolean,
  type: ColumnType
): string | null {
  if (min === null || max === null) return null;
  const cmpMin = compareScalars(target, min, type);
  const cmpMax = compareScalars(target, max, type);
  if (op === '=' && (cmpMin < 0 || cmpMax > 0)) {
    return `[${String(min)} .. ${String(max)}] excludes ${String(target)}`;
  }
  if (op === '>' && cmpMax >= 0) {
    return `max (${String(max)}) is not > ${String(target)}`;
  }
  if (op === '>=' && cmpMax > 0) {
    return `max (${String(max)}) is < ${String(target)}`;
  }
  if (op === '<' && cmpMin <= 0) {
    return `min (${String(min)}) is not < ${String(target)}`;
  }
  if (op === '<=' && cmpMin < 0) {
    return `min (${String(min)}) is > ${String(target)}`;
  }
  return null;
}

function choosePartitionField(fields: TableField[], rows: DataRow[]): PartitionSpec | null {
  for (const field of fields) {
    if (field.type !== 'string') continue;
    const distinct = new Set<string>();
    for (let i = 0; i < Math.min(rows.length, 2000); i++) {
      const v = rows[i]?.[field.name];
      if (v !== null && v !== undefined) distinct.add(String(v));
      if (distinct.size > 12) break;
    }
    if (distinct.size >= 2 && distinct.size <= 10) {
      return {
        sourceFieldId: field.fieldId,
        sourceName: field.name,
        transform: 'identity',
      };
    }
  }
  return null;
}

function buildManifestFile(
  fileSeq: number,
  schemaVersion: number,
  fields: TableField[],
  rows: DataRow[],
  partitionSpec: PartitionSpec | null,
  partitionValues: Record<string, string | number | boolean | null>,
  options: StrataWriteOptions
): ManifestEntry {
  const colSchema: ColumnSchema[] = fields.map((f) => ({
    name: f.name,
    type: f.type,
    nullable: f.nullable,
  }));
  const fileId = `f-${String(fileSeq).padStart(4, '0')}`;
  const partSuffix = Object.entries(partitionValues)
    .map(([k, v]) => `${k}=${String(v ?? 'null').replace(/[^a-zA-Z0-9_-]/g, '_')}`)
    .join('/');
  const path = partSuffix
    ? `warehouse/${partSuffix}/${fileId}.strata`
    : `warehouse/data/${fileId}.strata`;

  const encoded = encodeStrata(
    {
      id: fileId,
      name: fileId,
      description: `Immutable STR2 data file (${rows.length} rows)`,
      schema: colSchema,
      rows,
    },
    options
  );

  const fieldIdToPhysicalName: Record<number, string> = {};
  const fieldIdToPhysicalType: Record<number, ColumnType> = {};
  const fieldStats: Record<number, FieldBounds> = {};

  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    fieldIdToPhysicalName[f.fieldId] = f.name;
    fieldIdToPhysicalType[f.fieldId] = f.type;
    let minVal: string | number | boolean | null = null;
    let maxVal: string | number | boolean | null = null;
    for (const rg of encoded.footer.rowGroups) {
      const ch = rg.chunks[i];
      if (!ch || ch.min === undefined || ch.min === null || ch.max === undefined || ch.max === null) {
        continue;
      }
      if (minVal === null || compareScalars(ch.min, minVal, f.type) < 0) minVal = ch.min;
      if (maxVal === null || compareScalars(ch.max, maxVal, f.type) > 0) maxVal = ch.max;
    }
    fieldStats[f.fieldId] = { min: minVal, max: maxVal };
  }

  // Record partition value from rows if spec provided and not explicitly set
  const resolvedPartitionValues: Record<string, string | number | boolean | null> = {
    ...partitionValues,
  };
  if (partitionSpec && !(partitionSpec.sourceName in resolvedPartitionValues)) {
    const field = fields.find((f) => f.fieldId === partitionSpec.sourceFieldId);
    const val = field ? rows[0]?.[field.name] ?? null : null;
    resolvedPartitionValues[partitionSpec.sourceName] = val;
  }

  return {
    fileId,
    path,
    encoded,
    rowCount: rows.length,
    sizeBytes: encoded.bytes.length,
    schemaVersion,
    partitionValues: resolvedPartitionValues,
    fieldIdToPhysicalName,
    fieldIdToPhysicalType,
    fieldStats,
    createdAt: new Date().toISOString(),
  };
}

function makeSnapshot(
  sequenceNumber: number,
  parentSnapshotId: string | null,
  operation: SnapshotOperation,
  summary: string,
  schemaVersion: number,
  manifest: ManifestEntry[]
): TableSnapshot {
  const snapshotId = `s${sequenceNumber}`;
  let totalRows = 0;
  let totalBytes = 0;
  for (const m of manifest) {
    totalRows += m.rowCount;
    totalBytes += m.sizeBytes;
  }
  return {
    snapshotId,
    sequenceNumber,
    parentSnapshotId,
    operation,
    summary,
    schemaVersion,
    manifest,
    totalRows,
    totalBytes,
    createdAt: new Date().toISOString(),
  };
}

export function getActiveSchema(table: StrataTable, schemaVersion?: number): TableSchemaVersion {
  const target = schemaVersion ?? table.currentSchemaVersion;
  return (
    table.schemas.find((s) => s.version === target) ??
    table.schemas[table.schemas.length - 1]
  );
}

export function getSnapshot(table: StrataTable, snapshotId?: string): TableSnapshot {
  const target = snapshotId ?? table.currentSnapshotId;
  return (
    table.snapshots.find((s) => s.snapshotId === target) ??
    table.snapshots[table.snapshots.length - 1]
  );
}

function writePartitionedFiles(
  startFileSeq: number,
  schemaVersion: number,
  fields: TableField[],
  rows: DataRow[],
  partitionSpec: PartitionSpec | null,
  options: StrataWriteOptions
): { files: ManifestEntry[]; nextFileSeq: number } {
  if (rows.length === 0) return { files: [], nextFileSeq: startFileSeq };

  let seq = startFileSeq;
  const files: ManifestEntry[] = [];

  if (!partitionSpec) {
    const chunkSize = Math.max(250, Math.ceil(rows.length / 3));
    for (let i = 0; i < rows.length; i += chunkSize) {
      files.push(
        buildManifestFile(
          seq++,
          schemaVersion,
          fields,
          rows.slice(i, i + chunkSize),
          null,
          {},
          options
        )
      );
    }
    return { files, nextFileSeq: seq };
  }

  const partField = fields.find((f) => f.fieldId === partitionSpec.sourceFieldId);
  if (!partField) {
    files.push(buildManifestFile(seq++, schemaVersion, fields, rows, null, {}, options));
    return { files, nextFileSeq: seq };
  }

  const buckets = new Map<string, { partVal: string | number | boolean | null; rows: DataRow[] }>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const pv = r[partField.name] ?? null;
    const key = pv === null ? '__null__' : `${typeof pv}:${String(pv)}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { partVal: pv, rows: [] };
      buckets.set(key, bucket);
    }
    bucket.rows.push(r);
  }

  for (const bucket of buckets.values()) {
    files.push(
      buildManifestFile(
        seq++,
        schemaVersion,
        fields,
        bucket.rows,
        partitionSpec,
        { [partField.name]: bucket.partVal },
        options
      )
    );
  }

  return { files, nextFileSeq: seq };
}

export function createIcebergTable(
  dataset: Dataset,
  writeOptions: StrataWriteOptions
): StrataTable {
  const fields: TableField[] = dataset.schema.map((col, idx) => ({
    fieldId: idx + 1,
    name: col.name,
    type: col.type,
    nullable: col.nullable,
    addedInVersion: 1,
  }));
  const partitionSpec = choosePartitionField(fields, dataset.rows);

  const schemaV1: TableSchemaVersion = {
    version: 1,
    fields,
    note: 'Initial table schema',
    createdAt: new Date().toISOString(),
  };

  // Seed 1 initial snapshot partitioned into real immutable STR2 files
  const seedOptions: StrataWriteOptions = {
    ...writeOptions,
    rowGroupSize: Math.min(writeOptions.rowGroupSize, 500),
  };
  const { files, nextFileSeq } = writePartitionedFiles(
    1,
    1,
    fields,
    dataset.rows,
    partitionSpec,
    seedOptions
  );

  const snap1 = makeSnapshot(
    1,
    null,
    'create',
    `Created table with ${files.length} immutable .strata file${files.length === 1 ? '' : 's'}`,
    1,
    files
  );

  return {
    tableUuid: `strata-${dataset.id}-${Math.floor(Math.random() * 1e6).toString(16)}`,
    name: dataset.name,
    currentSnapshotId: snap1.snapshotId,
    currentSchemaVersion: 1,
    nextFieldId: fields.length + 1,
    nextFileSeq,
    partitionSpec,
    schemas: [schemaV1],
    snapshots: [snap1],
    writeOptions: seedOptions,
  };
}

export function evolveAddColumn(
  table: StrataTable,
  name: string,
  type: ColumnType,
  nullable = true
): StrataTable {
  const trimmed = name.trim().replace(/[^a-zA-Z0-9_]/g, '_');
  if (!trimmed) throw new Error('Column name is required');
  const currentSchema = getActiveSchema(table);
  if (currentSchema.fields.some((f) => f.name === trimmed)) {
    throw new Error(`Column "${trimmed}" already exists`);
  }

  const nextVersion = nextSchemaVersion(table);
  const nextFields: TableField[] = [
    ...currentSchema.fields,
    {
      fieldId: table.nextFieldId,
      name: trimmed,
      type,
      nullable,
      addedInVersion: nextVersion,
    },
  ];
  const newSchema: TableSchemaVersion = {
    version: nextVersion,
    fields: nextFields,
    note: `Added column "${trimmed}" (${type}, field #${table.nextFieldId}) — old files return null`,
    createdAt: new Date().toISOString(),
  };

  const curSnap = getSnapshot(table);
  const nextSeq = table.snapshots.length + 1;
  const snap = makeSnapshot(
    nextSeq,
    curSnap.snapshotId,
    'evolve-schema',
    `Schema v${nextVersion}: added ${trimmed} (${type}) with zero file rewrites`,
    nextVersion,
    curSnap.manifest
  );

  return {
    ...table,
    currentSnapshotId: snap.snapshotId,
    currentSchemaVersion: nextVersion,
    nextFieldId: table.nextFieldId + 1,
    schemas: [...table.schemas, newSchema],
    snapshots: [...table.snapshots, snap],
  };
}

export function evolveRenameColumn(
  table: StrataTable,
  fieldId: number,
  newName: string
): StrataTable {
  const trimmed = newName.trim().replace(/[^a-zA-Z0-9_]/g, '_');
  if (!trimmed) throw new Error('New column name is required');
  const currentSchema = getActiveSchema(table);
  const target = currentSchema.fields.find((f) => f.fieldId === fieldId);
  if (!target) throw new Error(`Field #${fieldId} not found`);
  if (target.name === trimmed) return table;
  if (currentSchema.fields.some((f) => f.name === trimmed && f.fieldId !== fieldId)) {
    throw new Error(`Column "${trimmed}" already exists`);
  }

  const nextVersion = nextSchemaVersion(table);
  const nextFields = currentSchema.fields.map((f) =>
    f.fieldId === fieldId
      ? {
          ...f,
          name: trimmed,
          previousNames: [...(f.previousNames ?? []), f.name],
        }
      : f
  );

  const newSchema: TableSchemaVersion = {
    version: nextVersion,
    fields: nextFields,
    note: `Renamed field #${fieldId} "${target.name}" → "${trimmed}" (zero file rewrites)`,
    createdAt: new Date().toISOString(),
  };

  const curSnap = getSnapshot(table);
  const nextSeq = table.snapshots.length + 1;
  const snap = makeSnapshot(
    nextSeq,
    curSnap.snapshotId,
    'evolve-schema',
    `Schema v${nextVersion}: renamed ${target.name} → ${trimmed} (matched by field #${fieldId})`,
    nextVersion,
    curSnap.manifest
  );

  return {
    ...table,
    currentSnapshotId: snap.snapshotId,
    currentSchemaVersion: nextVersion,
    schemas: [...table.schemas, newSchema],
    snapshots: [...table.snapshots, snap],
  };
}

export function evolveWidenColumn(
  table: StrataTable,
  fieldId: number,
  newType: ColumnType
): StrataTable {
  const currentSchema = getActiveSchema(table);
  const target = currentSchema.fields.find((f) => f.fieldId === fieldId);
  if (!target) throw new Error(`Field #${fieldId} not found`);
  const allowed = getWideningTargets(target.type);
  if (!allowed.includes(newType)) {
    throw new Error(`Unsafe type change: ${target.type} cannot widen to ${newType}`);
  }

  const nextVersion = nextSchemaVersion(table);
  const nextFields = currentSchema.fields.map((f) =>
    f.fieldId === fieldId
      ? {
          ...f,
          type: newType,
          widenedFrom: f.widenedFrom ?? f.type,
        }
      : f
  );

  const newSchema: TableSchemaVersion = {
    version: nextVersion,
    fields: nextFields,
    note: `Widened field #${fieldId} "${target.name}" from ${target.type} → ${newType}`,
    createdAt: new Date().toISOString(),
  };

  const curSnap = getSnapshot(table);
  const nextSeq = table.snapshots.length + 1;
  const snap = makeSnapshot(
    nextSeq,
    curSnap.snapshotId,
    'evolve-schema',
    `Schema v${nextVersion}: widened ${target.name} (${target.type} → ${newType})`,
    nextVersion,
    curSnap.manifest
  );

  return {
    ...table,
    currentSnapshotId: snap.snapshotId,
    currentSchemaVersion: nextVersion,
    schemas: [...table.schemas, newSchema],
    snapshots: [...table.snapshots, snap],
  };
}

export function evolveDropColumn(table: StrataTable, fieldId: number): StrataTable {
  const currentSchema = getActiveSchema(table);
  if (currentSchema.fields.length <= 2) {
    throw new Error('Keep at least 2 active columns in the table');
  }
  const target = currentSchema.fields.find((f) => f.fieldId === fieldId);
  if (!target) throw new Error(`Field #${fieldId} not found`);
  if (table.partitionSpec && table.partitionSpec.sourceFieldId === fieldId) {
    throw new Error(`Cannot drop partition column "${target.name}"`);
  }

  const nextVersion = nextSchemaVersion(table);
  const nextFields = currentSchema.fields.filter((f) => f.fieldId !== fieldId);
  const newSchema: TableSchemaVersion = {
    version: nextVersion,
    fields: nextFields,
    note: `Dropped field #${fieldId} "${target.name}" (hidden from new reads; history intact)`,
    createdAt: new Date().toISOString(),
  };

  const curSnap = getSnapshot(table);
  const nextSeq = table.snapshots.length + 1;
  const snap = makeSnapshot(
    nextSeq,
    curSnap.snapshotId,
    'evolve-schema',
    `Schema v${nextVersion}: dropped ${target.name} (preserved in older snapshots)`,
    nextVersion,
    curSnap.manifest
  );

  return {
    ...table,
    currentSnapshotId: snap.snapshotId,
    currentSchemaVersion: nextVersion,
    schemas: [...table.schemas, newSchema],
    snapshots: [...table.snapshots, snap],
  };
}

/**
 * Generates a realistic drifted batch matching the active evolved schema
 * (including any newly added, renamed, or widened columns) and commits it
 * as new immutable .strata file(s) in a new snapshot.
 */
export function appendDriftedBatch(table: StrataTable, batchSize = 400): StrataTable {
  const curSnap = getSnapshot(table);
  const activeSchema = getActiveSchema(table);

  // Sample existing rows via current snapshot reconciliation to preserve realistic distributions
  const sampleRes = queryTableSnapshot(
    table,
    curSnap.snapshotId,
    activeSchema.fields.map((f) => f.name),
    null,
    batchSize
  );
  const baseRows = sampleRes.sampleRows;
  const newRows: DataRow[] = new Array(batchSize);

  for (let i = 0; i < batchSize; i++) {
    const src = baseRows[i % Math.max(1, baseRows.length)] ?? {};
    const row: DataRow = {};
    for (const f of activeSchema.fields) {
      const existing = src[f.name];
      if (f.addedInVersion > 1 && (existing === null || existing === undefined)) {
        // Populate realistic values for newly added evolved columns!
        if (f.type === 'float64') row[f.name] = Number((40 + ((i * 7.3) % 45)).toFixed(2));
        else if (f.type === 'int64') row[f.name] = 100 + (i % 50);
        else if (f.type === 'boolean') row[f.name] = i % 3 === 0;
        else if (f.type === 'timestamp') row[f.name] = Date.now() + i * 1000;
        else row[f.name] = `v${activeSchema.version}-val-${(i % 8) + 1}`;
      } else if (f.type === 'timestamp' && typeof existing === 'number') {
        row[f.name] = existing + 3600_000 + i * 1000;
      } else if (existing === undefined) {
        row[f.name] = null;
      } else {
        row[f.name] = existing;
      }
    }
    newRows[i] = row;
  }

  const { files, nextFileSeq } = writePartitionedFiles(
    table.nextFileSeq,
    activeSchema.version,
    activeSchema.fields,
    newRows,
    table.partitionSpec,
    table.writeOptions
  );

  const nextSeq = table.snapshots.length + 1;
  const snap = makeSnapshot(
    nextSeq,
    curSnap.snapshotId,
    'append',
    `Appended ${newRows.length.toLocaleString()} rows in ${files.length} new .strata file${files.length === 1 ? '' : 's'} (schema v${activeSchema.version})`,
    activeSchema.version,
    [...curSnap.manifest, ...files]
  );

  return {
    ...table,
    currentSnapshotId: snap.snapshotId,
    nextFileSeq,
    snapshots: [...table.snapshots, snap],
  };
}

/**
 * Copy-on-write ACID delete: leaves non-matching .strata files untouched and
 * writes new immutable files only for partitions containing deleted rows.
 */
export function deleteRowsByPredicate(
  table: StrataTable,
  predicate: QueryPredicate
): StrataTable {
  const curSnap = getSnapshot(table);
  const activeSchema = getActiveSchema(table);
  const predField = activeSchema.fields.find((f) => f.name === predicate.column);
  if (!predField || !predicate.value.trim()) {
    throw new Error('Select a valid column and value to delete');
  }

  let seq = table.nextFileSeq;
  const nextManifest: ManifestEntry[] = [];
  let deletedRows = 0;
  let filesRewritten = 0;

  for (const entry of curSnap.manifest) {
    // Check if file stats exclude this delete predicate completely (zero-copy keep!)
    const stats = entry.fieldStats[predField.fieldId];
    const physType = entry.fieldIdToPhysicalType[predField.fieldId];
    const target = parsePredicateTarget(predicate.value, predField.type);
    const excludeReason =
      stats && physType === predField.type
        ? boundsExcludePredicate(stats.min, stats.max, predicate.operator, target, predField.type)
        : null;

    if (excludeReason) {
      nextManifest.push(entry);
      continue;
    }

    // Reconcile file rows under active schema
    const reconciled = decodeAndReconcileEntry(
      entry,
      activeSchema.fields,
      activeSchema.fields.map((f) => f.name)
    );
    const survivors: DataRow[] = [];
    for (const row of reconciled) {
      const cell = row[predField.name] ?? null;
      const matches = evaluatePredicateCell(cell, predicate.operator, target, predField.type);
      if (matches) deletedRows++;
      else survivors.push(row);
    }

    if (survivors.length === reconciled.length) {
      nextManifest.push(entry);
      continue;
    }

    filesRewritten++;
    if (survivors.length > 0) {
      nextManifest.push(
        buildManifestFile(
          seq++,
          activeSchema.version,
          activeSchema.fields,
          survivors,
          table.partitionSpec,
          entry.partitionValues,
          table.writeOptions
        )
      );
    }
  }

  const nextSeq = table.snapshots.length + 1;
  const snap = makeSnapshot(
    nextSeq,
    curSnap.snapshotId,
    'delete',
    `Deleted ${deletedRows.toLocaleString()} rows matching ${predicate.column} ${predicate.operator} ${predicate.value} (rewrote ${filesRewritten} file${filesRewritten === 1 ? '' : 's'})`,
    activeSchema.version,
    nextManifest
  );

  return {
    ...table,
    currentSnapshotId: snap.snapshotId,
    nextFileSeq: seq,
    snapshots: [...table.snapshots, snap],
  };
}

/**
 * Merges fragmented small .strata files per partition into single optimized STR2 files
 * under the current schema — committing a brand new snapshot while preserving history.
 */
export function compactSnapshot(table: StrataTable): StrataTable {
  const curSnap = getSnapshot(table);
  if (curSnap.manifest.length <= 1) return table;
  const activeSchema = getActiveSchema(table);

  const grouped = new Map<string, { partVals: Record<string, string | number | boolean | null>; rows: DataRow[] }>();
  for (const entry of curSnap.manifest) {
    const key = JSON.stringify(entry.partitionValues);
    let bucket = grouped.get(key);
    if (!bucket) {
      bucket = { partVals: entry.partitionValues, rows: [] };
      grouped.set(key, bucket);
    }
    const rows = decodeAndReconcileEntry(
      entry,
      activeSchema.fields,
      activeSchema.fields.map((f) => f.name)
    );
    for (let i = 0; i < rows.length; i++) bucket.rows.push(rows[i]);
  }

  let seq = table.nextFileSeq;
  const compactedFiles: ManifestEntry[] = [];
  for (const bucket of grouped.values()) {
    compactedFiles.push(
      buildManifestFile(
        seq++,
        activeSchema.version,
        activeSchema.fields,
        bucket.rows,
        table.partitionSpec,
        bucket.partVals,
        table.writeOptions
      )
    );
  }

  const nextSeq = table.snapshots.length + 1;
  const oldBytes = curSnap.totalBytes;
  const newBytes = compactedFiles.reduce((acc, f) => acc + f.sizeBytes, 0);
  const deltaBytes = oldBytes - newBytes;
  const snap = makeSnapshot(
    nextSeq,
    curSnap.snapshotId,
    'compact',
    `Compacted ${curSnap.manifest.length} → ${compactedFiles.length} .strata file${compactedFiles.length === 1 ? '' : 's'} (${deltaBytes >= 0 ? `saved ${deltaBytes.toLocaleString()} B` : `+${Math.abs(deltaBytes).toLocaleString()} B`})`,
    activeSchema.version,
    compactedFiles
  );

  return {
    ...table,
    currentSnapshotId: snap.snapshotId,
    nextFileSeq: seq,
    snapshots: [...table.snapshots, snap],
  };
}

export function rollbackToSnapshot(table: StrataTable, snapshotId: string): StrataTable {
  const target = table.snapshots.find((s) => s.snapshotId === snapshotId);
  if (!target) throw new Error(`Snapshot ${snapshotId} not found`);
  if (table.currentSnapshotId === target.snapshotId) return table;
  return {
    ...table,
    currentSnapshotId: target.snapshotId,
    currentSchemaVersion: target.schemaVersion,
  };
}

function evaluatePredicateCell(
  cell: string | number | boolean | null,
  operator: PredicateOperator,
  target: string | number | boolean,
  type: ColumnType
): boolean {
  if (cell === null || cell === undefined) return false;
  if (operator === 'contains') {
    return String(cell).toLowerCase().includes(String(target).toLowerCase());
  }
  const cmp = compareScalars(cell, target, type);
  switch (operator) {
    case '=':
      return type === 'string' ? String(cell) === String(target) : cmp === 0;
    case '!=':
      return type === 'string' ? String(cell) !== String(target) : cmp !== 0;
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

function decodeAndReconcileEntry(
  entry: ManifestEntry,
  targetFields: TableField[],
  selectedNames: string[]
): DataRow[] {
  const selectedSet = new Set(selectedNames);
  const physCols: string[] = [];
  const mapping: { target: TableField; physName: string | null; physType: ColumnType | null }[] = [];

  for (const field of targetFields) {
    if (!selectedSet.has(field.name)) continue;
    const physName = entry.fieldIdToPhysicalName[field.fieldId] ?? null;
    const physType = entry.fieldIdToPhysicalType[field.fieldId] ?? null;
    if (physName) physCols.push(physName);
    mapping.push({ target: field, physName, physType });
  }

  const rawRows =
    physCols.length > 0
      ? queryStrata(entry.encoded, physCols, null, entry.rowCount).sampleRows
      : new Array<DataRow>(entry.rowCount).fill({});

  return rawRows.map((raw) => {
    const out: DataRow = {};
    for (const m of mapping) {
      if (!m.physName || !m.physType) {
        out[m.target.name] = null; // Added column missing in older immutable file -> null!
      } else {
        out[m.target.name] = widenValue(raw[m.physName], m.physType, m.target.type);
      }
    }
    return out;
  });
}

/**
 * Multi-layer Iceberg-style query execution:
 *   1. Hidden Partition pruning (manifest)
 *   2. Min/Max File stats pruning (manifest)
 *   3. In-file STR2 Zone Map / Bloom Filter / Late Materialization pruning
 *   4. Field-ID schema reconciliation (null-fill, rename map, safe type widening)
 */
export function queryTableSnapshot(
  table: StrataTable,
  snapshotId: string,
  selectedColumns: string[],
  predicate: QueryPredicate | null,
  sampleLimit = 40
): TableQueryResult {
  const t0 = nowMs();
  const snap = getSnapshot(table, snapshotId);
  const schema = getActiveSchema(table, snap.schemaVersion);

  const effectiveCols =
    selectedColumns.length > 0
      ? selectedColumns.filter((name) => schema.fields.some((f) => f.name === name))
      : schema.fields.map((f) => f.name);
  const effectiveSet = new Set(effectiveCols);
  const projectedFields = schema.fields.filter((f) => effectiveSet.has(f.name));

  const predField =
    predicate && predicate.value.trim() !== ''
      ? schema.fields.find((f) => f.name === predicate.column) ?? null
      : null;
  const predTarget =
    predicate && predField
      ? parsePredicateTarget(predicate.value, predField.type)
      : null;

  let filesPrunedPartition = 0;
  let filesPrunedStats = 0;
  let filesScanned = 0;
  let totalBytes = 0;
  let bytesRead = 0;
  let rowGroupsPruned = 0;
  let matchedCount = 0;
  const sampleRows: DataRow[] = [];
  const traces: FileQueryTrace[] = [];

  for (const entry of snap.manifest) {
    totalBytes += entry.sizeBytes;
    const partLabel = Object.entries(entry.partitionValues)
      .map(([k, v]) => `${k}=${String(v ?? 'null')}`)
      .join(', ') || 'unpartitioned';

    // Layer 1: Hidden Partition pruning at manifest layer (0 bytes read from data file)
    if (
      predField &&
      predicate &&
      predTarget !== null &&
      table.partitionSpec &&
      table.partitionSpec.sourceFieldId === predField.fieldId
    ) {
      const partVal = entry.partitionValues[predField.name] ?? Object.values(entry.partitionValues)[0] ?? null;
      if (partVal !== null && predicate.operator !== 'contains') {
        const matchesPart = evaluatePredicateCell(partVal, predicate.operator, predTarget, predField.type);
        if (!matchesPart) {
          filesPrunedPartition++;
          traces.push({
            fileId: entry.fileId,
            path: entry.path,
            schemaVersion: entry.schemaVersion,
            partitionLabel: partLabel,
            rowCount: entry.rowCount,
            fileBytes: entry.sizeBytes,
            status: 'pruned-partition',
            reason: `Partition ${partLabel} cannot match ${predField.name} ${predicate.operator} ${predicate.value}`,
            bytesRead: 0,
            bytesSkipped: entry.sizeBytes,
            rowGroupsPruned: entry.encoded.footer.rowGroups.length,
            rowGroupsScanned: 0,
            matchedRows: 0,
          });
          rowGroupsPruned += entry.encoded.footer.rowGroups.length;
          continue;
        }
      }
    }

    // Layer 2: Manifest Min/Max file-level stats pruning (0 bytes read from data file)
    if (predField && predicate && predTarget !== null) {
      const physName = entry.fieldIdToPhysicalName[predField.fieldId];
      if (!physName) {
        // Column was added in a newer schema version -> every row in this old file is NULL!
        if (predicate.operator !== '!=' || predicate.value !== '') {
          filesPrunedStats++;
          traces.push({
            fileId: entry.fileId,
            path: entry.path,
            schemaVersion: entry.schemaVersion,
            partitionLabel: partLabel,
            rowCount: entry.rowCount,
            fileBytes: entry.sizeBytes,
            status: 'pruned-stats',
            reason: `Schema v${entry.schemaVersion} lacks "${predField.name}" (all null)`,
            bytesRead: 0,
            bytesSkipped: entry.sizeBytes,
            rowGroupsPruned: entry.encoded.footer.rowGroups.length,
            rowGroupsScanned: 0,
            matchedRows: 0,
          });
          rowGroupsPruned += entry.encoded.footer.rowGroups.length;
          continue;
        }
      } else {
        const bounds = entry.fieldStats[predField.fieldId];
        const physType = entry.fieldIdToPhysicalType[predField.fieldId];
        if (bounds && predicate.operator !== 'contains' && physType === predField.type) {
          const reason = boundsExcludePredicate(
            bounds.min,
            bounds.max,
            predicate.operator,
            predTarget,
            predField.type
          );
          if (reason) {
            filesPrunedStats++;
            traces.push({
              fileId: entry.fileId,
              path: entry.path,
              schemaVersion: entry.schemaVersion,
              partitionLabel: partLabel,
              rowCount: entry.rowCount,
              fileBytes: entry.sizeBytes,
              status: 'pruned-stats',
              reason: `Manifest bounds ${reason}`,
              bytesRead: 0,
              bytesSkipped: entry.sizeBytes,
              rowGroupsPruned: entry.encoded.footer.rowGroups.length,
              rowGroupsScanned: 0,
              matchedRows: 0,
            });
            rowGroupsPruned += entry.encoded.footer.rowGroups.length;
            continue;
          }
        }
      }
    }

    // Layer 3: In-file STR2 Zone Map / Bloom Filter / Late Materialization pushdown
    filesScanned++;
    const physCols: string[] = [];
    const mapping: { target: TableField; physName: string | null; physType: ColumnType | null }[] = [];
    for (const f of projectedFields) {
      const pn = entry.fieldIdToPhysicalName[f.fieldId] ?? null;
      const pt = entry.fieldIdToPhysicalType[f.fieldId] ?? null;
      if (pn) physCols.push(pn);
      mapping.push({ target: f, physName: pn, physType: pt });
    }

    const physPredicate: QueryPredicate | null =
      predField && predicate && entry.fieldIdToPhysicalName[predField.fieldId]
        ? {
            column: entry.fieldIdToPhysicalName[predField.fieldId],
            operator: predicate.operator,
            value: predicate.value,
          }
        : null;

    const qRes = queryStrata(
      entry.encoded,
      physCols.length > 0 ? physCols : [entry.encoded.footer.schema[0].name],
      physPredicate,
      Math.max(1, sampleLimit - sampleRows.length)
    );

    const fileRgPruned = qRes.rowGroupsPrunedZone + qRes.rowGroupsPrunedBloom;
    rowGroupsPruned += fileRgPruned;
    bytesRead += qRes.bytesRead;
    matchedCount += qRes.matchedCount;

    // Layer 4: Reconcile physical columns back to logical evolved schema via fieldId
    for (let i = 0; i < qRes.sampleRows.length && sampleRows.length < sampleLimit; i++) {
      const raw = qRes.sampleRows[i];
      const out: DataRow = {};
      for (const m of mapping) {
        if (!m.physName || !m.physType) {
          out[m.target.name] = null;
        } else {
          out[m.target.name] = widenValue(raw[m.physName], m.physType, m.target.type);
        }
      }
      sampleRows.push(out);
    }

    traces.push({
      fileId: entry.fileId,
      path: entry.path,
      schemaVersion: entry.schemaVersion,
      partitionLabel: partLabel,
      rowCount: entry.rowCount,
      fileBytes: entry.sizeBytes,
      status: 'scanned',
      reason:
        fileRgPruned > 0
          ? `Matched ${qRes.matchedCount.toLocaleString()} rows (${fileRgPruned} RG pruned inside file)`
          : `Matched ${qRes.matchedCount.toLocaleString()} of ${entry.rowCount.toLocaleString()} rows`,
      bytesRead: qRes.bytesRead,
      bytesSkipped: Math.max(0, entry.sizeBytes - qRes.bytesRead),
      rowGroupsPruned: fileRgPruned,
      rowGroupsScanned: qRes.rowGroupsScanned,
      matchedRows: qRes.matchedCount,
    });
  }

  const executionMs = Math.max(0.01, nowMs() - t0);
  const clampedRead = Math.min(bytesRead, totalBytes);
  const bytesSkipped = Math.max(0, totalBytes - clampedRead);
  const readSavingsPct = totalBytes > 0 ? (bytesSkipped / totalBytes) * 100 : 0;

  return {
    snapshotId: snap.snapshotId,
    schemaVersion: snap.schemaVersion,
    selectedColumns: effectiveCols,
    predicate,
    totalFiles: snap.manifest.length,
    filesPrunedPartition,
    filesPrunedStats,
    filesScanned,
    totalBytes,
    bytesRead: clampedRead,
    bytesSkipped,
    readSavingsPct,
    rowGroupsPruned,
    matchedCount,
    sampleRows,
    executionMs,
    traces,
  };
}

export function exportTableMetadataJson(table: StrataTable): string {
  const payload = {
    'format-version': 2,
    'table-uuid': table.tableUuid,
    'data-file-format': 'STR2',
    name: table.name,
    'current-snapshot-id': table.currentSnapshotId,
    'current-schema-id': table.currentSchemaVersion,
    'next-field-id': table.nextFieldId,
    'partition-spec': table.partitionSpec
      ? [
          {
            'source-id': table.partitionSpec.sourceFieldId,
            name: table.partitionSpec.sourceName,
            transform: table.partitionSpec.transform,
          },
        ]
      : [],
    schemas: table.schemas.map((s) => ({
      'schema-id': s.version,
      note: s.note,
      fields: s.fields.map((f) => ({
        id: f.fieldId,
        name: f.name,
        type: f.type,
        required: !f.nullable,
        'added-in-schema': f.addedInVersion,
        ...(f.widenedFrom ? { 'widened-from': f.widenedFrom } : {}),
        ...(f.previousNames ? { 'previous-names': f.previousNames } : {}),
      })),
    })),
    snapshots: table.snapshots.map((sn) => ({
      'snapshot-id': sn.snapshotId,
      'sequence-number': sn.sequenceNumber,
      'parent-snapshot-id': sn.parentSnapshotId,
      'timestamp-ms': Date.parse(sn.createdAt),
      'schema-id': sn.schemaVersion,
      summary: {
        operation: sn.operation,
        description: sn.summary,
        'total-records': sn.totalRows,
        'total-data-files': sn.manifest.length,
        'total-files-size': sn.totalBytes,
      },
      'manifest-list': sn.manifest.map((m) => ({
        'file-path': m.path,
        'file-format': 'STR2',
        'schema-id': m.schemaVersion,
        'record-count': m.rowCount,
        'file-size-in-bytes': m.sizeBytes,
        partition: m.partitionValues,
        'field-bounds': m.fieldStats,
      })),
    })),
  };
  return JSON.stringify(payload, null, 2);
}
