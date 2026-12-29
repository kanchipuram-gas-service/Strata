/**
 * Shared types for the Strata columnar big-data binary file format.
 */

export const STRATA_MAGIC = 'STR2';
export const STRATA_VERSION = 2;

export type ColumnType = 'int64' | 'float64' | 'string' | 'boolean' | 'timestamp';

export type EncodingType =
  | 'auto'
  | 'plain'
  | 'dictionary'
  | 'delta'
  | 'rle'
  | 'bss'
  | 'alp'
  | 'prefix';

export type ConcreteEncoding = Exclude<EncodingType, 'auto'>;

export type CompressionType = 'none' | 'lz-fast';

export interface ColumnSchema {
  name: string;
  type: ColumnType;
  nullable: boolean;
}

export interface DataRow {
  [column: string]: string | number | boolean | null;
}

export interface Dataset {
  id: string;
  name: string;
  description: string;
  schema: ColumnSchema[];
  rows: DataRow[];
}

export interface StrataWriteOptions {
  rowGroupSize: number;
  compression: CompressionType;
  enableZoneMaps: boolean;
  enableBloomFilters: boolean;
  bloomBitsPerKey: number;
  columnEncodings: Record<string, EncodingType>;
  sortColumn?: string | null;
}

export interface ColumnProfile {
  columnName: string;
  type: ColumnType;
  rowCount: number;
  nullCount: number;
  distinctCount: number;
  distinctRatio: number;
  isSortedAsc: boolean;
  avgStringLength: number;
  runRatio: number;
  recommendedEncoding: ConcreteEncoding;
  reason: string;
}

export interface ChunkBloomFilter {
  bitCount: number;
  hashCount: number;
  bits: Uint8Array;
}

export interface ChunkMetadata {
  columnIndex: number;
  columnName: string;
  type: ColumnType;
  encoding: ConcreteEncoding;
  compression: CompressionType;
  byteOffset: number;
  storedBytes: number;
  encodedBytes: number;
  rawEstimateBytes: number;
  bitmapBytes: number;
  hasNullBitmap: boolean;
  nullCount: number;
  valueCount: number;
  distinctCount: number;
  crc32: number;
  min?: string | number | boolean | null;
  max?: string | number | boolean | null;
  bloomFilter?: ChunkBloomFilter;
  autoReason?: string;
}

export interface RowGroupMetadata {
  index: number;
  rowOffset: number;
  rowCount: number;
  byteOffset: number;
  byteLength: number;
  chunks: ChunkMetadata[];
}

export interface StrataFooter {
  format: string;
  version: number;
  totalRows: number;
  rowGroupSize: number;
  compression: CompressionType;
  enableZoneMaps: boolean;
  enableBloomFilters: boolean;
  schema: ColumnSchema[];
  rowGroups: RowGroupMetadata[];
  createdAt: string;
}

export type SegmentKind =
  | 'header'
  | 'chunk'
  | 'footer'
  | 'trailer';

export interface BinarySegment {
  id: string;
  kind: SegmentKind;
  label: string;
  sublabel: string;
  byteOffset: number;
  byteLength: number;
  rowGroupIndex?: number;
  columnName?: string;
  encoding?: ConcreteEncoding;
  compression?: CompressionType;
  crc32?: number;
  chunk?: ChunkMetadata;
}

export interface EncodedStrataFile {
  bytes: Uint8Array;
  footer: StrataFooter;
  segments: BinarySegment[];
  autoReasons: Record<string, string>;
  encodeMs: number;
  rawEstimateBytes: number;
  jsonBytes: number;
  csvBytes: number;
  rowBinaryBytes: number;
  avroBytes: number;
  arrowBytes: number;
  parquetBytes: number;
  verified: boolean;
  verifyMs: number;
  verifyError?: string;
}

export type PredicateOperator = '=' | '!=' | '>' | '>=' | '<' | '<=' | 'contains';

export interface QueryPredicate {
  column: string;
  operator: PredicateOperator;
  value: string;
}

export interface RowGroupQueryTrace {
  rowGroupIndex: number;
  rowOffset: number;
  rowCount: number;
  status: 'scanned' | 'pruned-zone' | 'pruned-bloom';
  reason: string;
  matchedRows: number;
  bytesRead: number;
  bytesSkipped: number;
}

export interface QueryResult {
  selectedColumns: string[];
  predicate: QueryPredicate | null;
  totalRows: number;
  matchedCount: number;
  sampleRows: DataRow[];
  totalFileBytes: number;
  footerBytes: number;
  bytesRead: number;
  bytesSkipped: number;
  readSavingsPct: number;
  rowGroupsTotal: number;
  rowGroupsScanned: number;
  rowGroupsPrunedZone: number;
  rowGroupsPrunedBloom: number;
  projectedBytesSaved: number;
  predicateBytesSaved: number;
  executionMs: number;
  fullScanMs: number;
  traces: RowGroupQueryTrace[];
}

export interface BenchmarkEntry {
  id: string;
  label: string;
  kind:
    | 'json'
    | 'csv'
    | 'row-binary'
    | 'avro'
    | 'arrow-ipc'
    | 'parquet'
    | 'strata-uncompressed'
    | 'strata-auto'
    | 'strata-compressed';
  sizeBytes: number;
  ratioVsJson: number;
  bytesPerRow: number;
  encodeMs: number;
  encodeThroughputMBs: number;
  decodeMs: number;
  decodeThroughputMBs: number;
  selectiveReadBytes: number;
  selectiveSavingsPct: number;
  notes: string;
}

export interface FormatPreset {
  id: string;
  name: string;
  description: string;
  options: StrataWriteOptions;
  createdAt: string;
}

export const ENCODING_LABELS: Record<EncodingType, string> = {
  auto: 'Auto (Profiled)',
  plain: 'Plain',
  dictionary: 'Dictionary + BitPack',
  delta: 'Delta + ZigZag',
  rle: 'Run-Length (RLE)',
  bss: 'Byte-Stream Split',
  alp: 'ALP Decimal-Delta',
  prefix: 'Prefix-Delta String',
};

export const ENCODING_SHORT_LABELS: Record<ConcreteEncoding, string> = {
  plain: 'Plain',
  dictionary: 'Dict + BP',
  delta: 'Delta + ZZ',
  rle: 'RLE',
  bss: 'BSS Float64',
  alp: 'ALP Float64',
  prefix: 'Prefix Str',
};
