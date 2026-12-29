import { useMemo } from 'react';
import { ArrowRight, CheckCircle2, AlertCircle, RotateCcw } from 'lucide-react';
import { formatBytes } from '../format/specGenerator';
import {
  ENCODING_LABELS,
  type ColumnType,
  type CompressionType,
  type Dataset,
  type EncodedStrataFile,
  type EncodingType,
  type StrataWriteOptions,
} from '../format/types';

interface FormatStudioProps {
  dataset: Dataset;
  rowCount: number;
  isCustomDataset: boolean;
  onChangeRowCount: (count: number) => void;
  options: StrataWriteOptions;
  onChangeOptions: (next: StrataWriteOptions) => void;
  encoded: EncodedStrataFile;
  onResetAuto: () => void;
  onInspectSegment: (segmentId: string) => void;
}

function getEncodingOptionsForType(type: ColumnType): EncodingType[] {
  switch (type) {
    case 'float64':
      return ['auto', 'alp', 'bss', 'dictionary', 'rle', 'plain'];
    case 'string':
      return ['auto', 'dictionary', 'prefix', 'rle', 'plain'];
    case 'boolean':
      return ['auto', 'plain', 'rle'];
    case 'int64':
    case 'timestamp':
      return ['auto', 'delta', 'dictionary', 'rle', 'plain'];
  }
}

export function FormatStudio({
  dataset,
  rowCount,
  isCustomDataset,
  onChangeRowCount,
  options,
  onChangeOptions,
  encoded,
  onResetAuto,
  onInspectSegment,
}: FormatStudioProps) {
  const { footer } = encoded;
  const strataSize = encoded.bytes.length;
  const ratioVsJson = encoded.jsonBytes / Math.max(1, strataSize);
  const savingsPct = ((encoded.jsonBytes - strataSize) / Math.max(1, encoded.jsonBytes)) * 100;
  const bytesPerRow = strataSize / Math.max(1, footer.totalRows);

  const footerBytes = encoded.segments.find((s) => s.kind === 'footer')?.byteLength ?? 0;
  const footerSharePct = (footerBytes / Math.max(1, strataSize)) * 100;

  // Aggregate per-column stats across all row groups
  const columnSummaries = useMemo(() => {
    return footer.schema.map((col, idx) => {
      let storedBytes = 0;
      let encodedBytes = 0;
      let rawBytes = 0;
      let nullCount = 0;
      let bitmapBytes = 0;
      let bloomCount = 0;
      const encodings = new Set<string>();
      const compressions = new Set<string>();

      for (const rg of footer.rowGroups) {
        const ch = rg.chunks[idx];
        if (!ch) continue;
        storedBytes += ch.storedBytes;
        encodedBytes += ch.encodedBytes;
        rawBytes += ch.rawEstimateBytes;
        nullCount += ch.nullCount;
        bitmapBytes += ch.bitmapBytes;
        if (ch.bloomFilter) bloomCount++;
        encodings.add(ch.encoding);
        compressions.add(ch.compression);
      }

      const ratio = rawBytes / Math.max(1, storedBytes);
      return {
        col,
        storedBytes,
        encodedBytes,
        rawBytes,
        nullCount,
        bitmapBytes,
        bloomCount,
        ratio,
        activeEncoding: Array.from(encodings).join(', '),
        activeCompression: compressions.has('lz-fast') ? 'lz-fast' : 'none',
        reason: encoded.autoReasons[col.name] ?? '',
        sharePct: (storedBytes / Math.max(1, strataSize - footerBytes - 18)) * 100,
      };
    });
  }, [footer, encoded.autoReasons, strataSize, footerBytes]);

  const maxComparisonBytes = Math.max(
    encoded.jsonBytes,
    encoded.csvBytes,
    encoded.rowBinaryBytes,
    encoded.avroBytes,
    encoded.arrowBytes,
    encoded.parquetBytes,
    strataSize
  );
  const comparisons = [
    { label: 'JSON', bytes: encoded.jsonBytes, barClass: 'bg-slate-300', ratio: 1 },
    { label: 'Apache Avro (.avro)', bytes: encoded.avroBytes, barClass: 'bg-amber-500', ratio: encoded.jsonBytes / Math.max(1, encoded.avroBytes) },
    { label: 'Row Binary', bytes: encoded.rowBinaryBytes, barClass: 'bg-slate-400', ratio: encoded.jsonBytes / Math.max(1, encoded.rowBinaryBytes) },
    { label: 'CSV', bytes: encoded.csvBytes, barClass: 'bg-slate-400', ratio: encoded.jsonBytes / Math.max(1, encoded.csvBytes) },
    { label: 'Apache Arrow (.arrow)', bytes: encoded.arrowBytes, barClass: 'bg-slate-600', ratio: encoded.jsonBytes / Math.max(1, encoded.arrowBytes) },
    { label: 'Apache Parquet (.parquet)', bytes: encoded.parquetBytes, barClass: 'bg-teal-600', ratio: encoded.jsonBytes / Math.max(1, encoded.parquetBytes) },
    { label: 'Strata (.strata)', bytes: strataSize, barClass: 'bg-[#1D4ED8]', ratio: ratioVsJson },
  ];

  const totalOverrides = Object.values(options.columnEncodings).filter((v) => v && v !== 'auto').length;

  return (
    <div className="space-y-6">
      {/* Intro & Integrity line */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-slate-900">
            {dataset.name}
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            {footer.totalRows.toLocaleString()} rows
            <span className="mx-2 text-slate-300" aria-hidden="true">·</span>
            {footer.schema.length} columns
            <span className="mx-2 text-slate-300" aria-hidden="true">·</span>
            {footer.rowGroups.length} row groups
            <span className="mx-2 text-slate-300" aria-hidden="true">·</span>
            Footer {formatBytes(footerBytes)} ({footerSharePct.toFixed(1)}%)
          </p>
        </div>

        <div className="flex items-center gap-2 text-[13px] font-medium">
          {encoded.verified ? (
            <span className="inline-flex items-center gap-1.5 text-emerald-700">
              <CheckCircle2 className="h-4 w-4" />
              Round-trip & CRC32 verified ({encoded.encodeMs.toFixed(1)} ms)
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-red-700">
              <AlertCircle className="h-4 w-4" />
              Verification failed: {encoded.verifyError}
            </span>
          )}
        </div>
      </div>

      {/* Top KPI Strip (4 flat columns separated by hairline dividers) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 rounded-lg border border-slate-200 bg-white divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="p-5">
          <div className="text-[12px] font-medium text-slate-500">Strata File Size</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
            {formatBytes(strataSize)}
          </div>
          <div className="mt-1 text-[12px] text-slate-500 tabular-nums">
            vs {formatBytes(encoded.jsonBytes)} JSON
          </div>
        </div>

        <div className="p-5 border-l border-slate-200 lg:border-l-0">
          <div className="text-[12px] font-medium text-slate-500">Space Reduction</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tracking-tight text-[#1D4ED8] tabular-nums">
            {ratioVsJson.toFixed(2)}×
          </div>
          <div className="mt-1 text-[12px] text-emerald-700 font-medium tabular-nums">
            {savingsPct.toFixed(1)}% smaller than JSON
          </div>
        </div>

        <div className="p-5">
          <div className="text-[12px] font-medium text-slate-500">Bytes Per Row</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
            {bytesPerRow.toFixed(1)} B
          </div>
          <div className="mt-1 text-[12px] text-slate-500 tabular-nums">
            {(encoded.jsonBytes / Math.max(1, footer.totalRows)).toFixed(1)} B/row in JSON
          </div>
        </div>

        <div className="p-5 border-l border-slate-200 lg:border-l-0">
          <div className="text-[12px] font-medium text-slate-500">Write Speed</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
            {encoded.encodeMs.toFixed(1)} ms
          </div>
          <div className="mt-1 text-[12px] text-slate-500 tabular-nums">
            {((encoded.jsonBytes / (1024 * 1024)) / (encoded.encodeMs / 1000)).toFixed(1)} MB/s JSON input
          </div>
        </div>
      </div>

      {/* Container Controls + Real Size Comparison split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        {/* Format Controls */}
        <section className="lg:col-span-7 rounded-lg border border-slate-200 bg-white p-5 flex flex-col justify-between">
          <div>
            <h3 className="text-[15px] font-semibold text-slate-900">
              Container Architecture
            </h3>
            <p className="mt-0.5 text-[13px] text-slate-500">
              Tune row group boundaries, sort order, compression, and data-skipping indexes. Every change re-encodes and verifies the binary file live.
            </p>

            <div className="mt-5 grid grid-cols-1 sm:grid-cols-2 gap-4">
              {!isCustomDataset && (
                <div>
                  <label htmlFor="dataset-row-count" className="block text-[12px] font-medium text-slate-700">
                    Dataset Rows
                  </label>
                  <select
                    id="dataset-row-count"
                    value={rowCount}
                    onChange={(e) => onChangeRowCount(Number(e.target.value))}
                    className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-[13px] text-slate-900 tabular-nums"
                  >
                    <option value={2000}>2,000 rows</option>
                    <option value={6000}>6,000 rows</option>
                    <option value={12000}>12,000 rows</option>
                    <option value={20000}>20,000 rows</option>
                  </select>
                </div>
              )}

              <div>
                <label htmlFor="row-group-size" className="block text-[12px] font-medium text-slate-700">
                  Row Group Size
                </label>
                <select
                  id="row-group-size"
                  value={options.rowGroupSize}
                  onChange={(e) =>
                    onChangeOptions({ ...options, rowGroupSize: Number(e.target.value) })
                  }
                  className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-[13px] text-slate-900 tabular-nums"
                >
                  <option value={500}>500 rows (fine-grain pruning)</option>
                  <option value={1000}>1,000 rows</option>
                  <option value={1500}>1,500 rows</option>
                  <option value={2500}>2,500 rows (balanced)</option>
                  <option value={5000}>5,000 rows (high compression)</option>
                </select>
              </div>

              <div>
                <label htmlFor="compression-mode" className="block text-[12px] font-medium text-slate-700">
                  Block Compression
                </label>
                <select
                  id="compression-mode"
                  value={options.compression}
                  onChange={(e) =>
                    onChangeOptions({
                      ...options,
                      compression: e.target.value as CompressionType,
                    })
                  }
                  className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-[13px] text-slate-900"
                >
                  <option value="lz-fast">LZ-Fast (high speed byte match)</option>
                  <option value="none">None (encodings only)</option>
                </select>
              </div>

              <div>
                <label htmlFor="sort-column" className="block text-[12px] font-medium text-slate-700">
                  Pre-Sort Column
                </label>
                <select
                  id="sort-column"
                  value={options.sortColumn ?? ''}
                  onChange={(e) =>
                    onChangeOptions({
                      ...options,
                      sortColumn: e.target.value || null,
                    })
                  }
                  className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-[13px] text-slate-900"
                >
                  <option value="">Preserve input order</option>
                  {dataset.schema.map((col) => (
                    <option key={col.name} value={col.name}>
                      Sort by {col.name} ({col.type})
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {/* Index toggles */}
          <div className="mt-5 flex flex-wrap items-center gap-x-6 gap-y-3 border-t border-slate-100 pt-4">
            <label className="inline-flex items-center gap-2 text-[13px] text-slate-700">
              <input
                type="checkbox"
                checked={options.enableZoneMaps}
                onChange={(e) =>
                  onChangeOptions({ ...options, enableZoneMaps: e.target.checked })
                }
                className="h-4 w-4 rounded border-slate-300 accent-[#1D4ED8]"
              />
              Min/Max Zone Maps
            </label>

            <label className="inline-flex items-center gap-2 text-[13px] text-slate-700">
              <input
                type="checkbox"
                checked={options.enableBloomFilters}
                onChange={(e) =>
                  onChangeOptions({ ...options, enableBloomFilters: e.target.checked })
                }
                className="h-4 w-4 rounded border-slate-300 accent-[#1D4ED8]"
              />
              Bloom Filters
            </label>

            {options.enableBloomFilters && (
              <label className="inline-flex items-center gap-2 text-[12px] text-slate-600 tabular-nums">
                <span>Bits/key</span>
                <input
                  type="range"
                  min={4}
                  max={16}
                  step={2}
                  value={options.bloomBitsPerKey}
                  onChange={(e) =>
                    onChangeOptions({ ...options, bloomBitsPerKey: Number(e.target.value) })
                  }
                  className="w-24 accent-[#1D4ED8]"
                />
                <span className="font-mono font-medium text-slate-900 w-5">
                  {options.bloomBitsPerKey}
                </span>
              </label>
            )}
          </div>
        </section>

        {/* Real Size Comparison Bars */}
        <section className="lg:col-span-5 rounded-lg border border-slate-200 bg-white p-5 flex flex-col justify-between">
          <div>
            <h3 className="text-[15px] font-semibold text-slate-900">
              Serialized Footprint
            </h3>
            <p className="mt-0.5 text-[13px] text-slate-500">
              Exact byte length measured on this dataset.
            </p>

            <div className="mt-5 space-y-4">
              {comparisons.map((item) => {
                const widthPct = Math.max(3, (item.bytes / maxComparisonBytes) * 100);
                const isStrata = item.label.startsWith('Strata');
                return (
                  <div key={item.label}>
                    <div className="flex items-baseline justify-between text-[13px]">
                      <span className={isStrata ? 'font-semibold text-slate-900' : 'text-slate-700'}>
                        {item.label}
                      </span>
                      <span className="font-mono text-[12px] tabular-nums text-slate-600">
                        {formatBytes(item.bytes)}
                        <span className="mx-1.5 text-slate-300" aria-hidden="true">·</span>
                        <span className={isStrata ? 'font-semibold text-[#1D4ED8]' : ''}>
                          {item.ratio.toFixed(2)}×
                        </span>
                      </span>
                    </div>
                    <div className="mt-1.5 h-2.5 w-full overflow-hidden rounded-sm bg-slate-100">
                      <div
                        className={`h-full rounded-sm transition-all duration-200 ${item.barClass}`}
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="mt-5 border-t border-slate-100 pt-3.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] font-mono tabular-nums text-slate-600">
              <span>
                vs Parquet:{' '}
                <strong className={strataSize <= encoded.parquetBytes ? 'text-emerald-700' : 'text-amber-700'}>
                  {strataSize <= encoded.parquetBytes
                    ? `${(((encoded.parquetBytes - strataSize) / Math.max(1, encoded.parquetBytes)) * 100).toFixed(1)}% smaller`
                    : `${(((strataSize - encoded.parquetBytes) / Math.max(1, encoded.parquetBytes)) * 100).toFixed(1)}% larger`}
                </strong>
              </span>
              <span>
                vs Avro:{' '}
                <strong className={strataSize <= encoded.avroBytes ? 'text-emerald-700' : 'text-amber-700'}>
                  {strataSize <= encoded.avroBytes
                    ? `${(((encoded.avroBytes - strataSize) / Math.max(1, encoded.avroBytes)) * 100).toFixed(1)}% smaller`
                    : `${(((strataSize - encoded.avroBytes) / Math.max(1, encoded.avroBytes)) * 100).toFixed(1)}% larger`}
                </strong>
              </span>
            </div>
            <div className="flex items-center justify-between text-[12px] text-slate-500">
              <span className="whitespace-nowrap">STR2 · Compact binary footer</span>
              <button
                type="button"
                onClick={() => onInspectSegment('footer')}
                className="inline-flex items-center gap-1 font-medium text-[#1D4ED8] hover:underline whitespace-nowrap shrink-0"
              >
                Inspect binary layout
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </section>
      </div>

      {/* Physical Byte Strip */}
      <section className="rounded-lg border border-slate-200 bg-white p-5">
        <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
          <div>
            <h3 className="text-[15px] font-semibold text-slate-900">
              Physical File Layout
            </h3>
            <p className="mt-0.5 text-[13px] text-slate-500">
              Contiguous row groups followed by a compact binary metadata footer. Click any region to inspect its raw bytes.
            </p>
          </div>
          <span className="font-mono text-[12px] text-slate-500 tabular-nums">
            0x000000 .. 0x{encoded.bytes.length.toString(16).padStart(6, '0')}
          </span>
        </div>

        <div className="mt-4 flex h-11 w-full overflow-hidden rounded-md border border-slate-200 bg-slate-50">
          {encoded.segments.map((seg) => {
            const pct = (seg.byteLength / Math.max(1, encoded.bytes.length)) * 100;
            const visualPct = seg.kind === 'header' || seg.kind === 'trailer' ? Math.max(1.2, pct) : Math.max(0.8, pct);
            let bgClass = 'bg-[#DBEAFE] hover:bg-[#BFDBFE] border-r border-white/80';
            if (seg.kind === 'header') bgClass = 'bg-slate-800 hover:bg-slate-700 border-r border-white';
            else if (seg.kind === 'trailer') bgClass = 'bg-slate-900 hover:bg-slate-700';
            else if (seg.kind === 'footer') bgClass = 'bg-amber-400 hover:bg-amber-500 border-r border-white';
            else if ((seg.rowGroupIndex ?? 0) % 2 === 1) {
              bgClass = 'bg-[#BFDBFE] hover:bg-[#93C5FD] border-r border-white/80';
            }

            return (
              <button
                key={seg.id}
                type="button"
                onClick={() => onInspectSegment(seg.id)}
                title={`${seg.label} (${formatBytes(seg.byteLength)} at offset ${seg.byteOffset})`}
                aria-label={`Inspect ${seg.label}, ${formatBytes(seg.byteLength)}`}
                style={{ flexGrow: visualPct }}
                className={`h-full min-w-[4px] transition-colors ${bgClass}`}
              />
            );
          })}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-[12px] text-slate-600">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-[2px] bg-slate-800" aria-hidden="true" />
            Header (6 B)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-[2px] bg-[#DBEAFE] border border-slate-200" aria-hidden="true" />
            Even Row Groups
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-[2px] bg-[#BFDBFE]" aria-hidden="true" />
            Odd Row Groups
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-[2px] bg-amber-400" aria-hidden="true" />
            Binary Footer ({formatBytes(footerBytes)})
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-[2px] bg-slate-900" aria-hidden="true" />
            Trailer (12 B)
          </span>
        </div>
      </section>

      {/* Per-Column Encoding Table */}
      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-col gap-2 border-b border-slate-200 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 className="text-[15px] font-semibold text-slate-900">
              Column Encoding Matrix
            </h3>
            <p className="mt-0.5 text-[13px] text-slate-500">
              Override encodings per column to test ALP, Dictionary, Delta, RLE, Byte-Stream Split, or Prefix-Delta tradeoffs.
            </p>
          </div>
          {totalOverrides > 0 && (
            <button
              type="button"
              onClick={onResetAuto}
              className="inline-flex items-center gap-1.5 self-start rounded-md border border-slate-200 px-3 py-1.5 text-[12px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset {totalOverrides} override{totalOverrides === 1 ? '' : 's'} to Auto
            </button>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-[13px]">
            <thead className="border-b border-slate-200 bg-slate-50 text-[12px] font-medium text-slate-600">
              <tr>
                <th className="py-2.5 pl-5 pr-3">Column</th>
                <th className="px-3 py-2.5">Type</th>
                <th className="px-3 py-2.5">Encoding Strategy</th>
                <th className="px-3 py-2.5">Applied</th>
                <th className="px-3 py-2.5 text-right">Raw Est.</th>
                <th className="px-3 py-2.5 text-right">Stored</th>
                <th className="px-3 py-2.5 text-right">Ratio</th>
                <th className="pl-3 pr-5 py-2.5 text-right">Nulls / Index</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {columnSummaries.map((row) => {
                const selectedEnc = options.columnEncodings[row.col.name] ?? 'auto';
                const choices = getEncodingOptionsForType(row.col.type);
                return (
                  <tr key={row.col.name} className="hover:bg-slate-50/70 transition-colors">
                    <td className="py-2.5 pl-5 pr-3 font-mono text-[12.5px] font-medium text-slate-900 whitespace-nowrap">
                      {row.col.name}
                    </td>
                    <td className="px-3 py-2.5 text-[12px] text-slate-600 whitespace-nowrap">
                      {row.col.type}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <select
                        aria-label={`Encoding for column ${row.col.name}`}
                        value={selectedEnc}
                        onChange={(e) => {
                          const nextVal = e.target.value as EncodingType;
                          const nextEncodings = { ...options.columnEncodings };
                          if (nextVal === 'auto') delete nextEncodings[row.col.name];
                          else nextEncodings[row.col.name] = nextVal;
                          onChangeOptions({ ...options, columnEncodings: nextEncodings });
                        }}
                        className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[12px] text-slate-800 hover:border-slate-300"
                      >
                        {choices.map((c) => (
                          <option key={c} value={c}>
                            {ENCODING_LABELS[c]}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="px-3 py-2.5 text-[12px] text-slate-700 whitespace-nowrap">
                      <span>{row.activeEncoding}</span>
                      {row.activeCompression === 'lz-fast' && (
                        <span className="text-slate-400"> + lz</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-[12px] text-slate-500 tabular-nums whitespace-nowrap">
                      {formatBytes(row.rawBytes)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-[12px] font-medium text-slate-900 tabular-nums whitespace-nowrap">
                      {formatBytes(row.storedBytes)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-[12px] font-semibold text-emerald-700 tabular-nums whitespace-nowrap">
                      {row.ratio.toFixed(2)}×
                    </td>
                    <td className="pl-3 pr-5 py-2.5 text-right text-[12px] text-slate-500 tabular-nums whitespace-nowrap">
                      {row.nullCount > 0 ? `${row.nullCount.toLocaleString()} nulls` : 'dense'}
                      {row.bloomCount > 0 && ' · Bloom'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
