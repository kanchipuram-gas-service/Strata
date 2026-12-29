import { useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { runFormatBenchmarks } from '../format/benchmarks';
import { formatBytes } from '../format/specGenerator';
import type {
  Dataset,
  QueryPredicate,
  StrataWriteOptions,
} from '../format/types';

interface BenchmarksViewProps {
  dataset: Dataset;
  options: StrataWriteOptions;
  defaultPredicate: QueryPredicate;
}

export function BenchmarksView({
  dataset,
  options,
  defaultPredicate,
}: BenchmarksViewProps) {
  const [runCount, setRunCount] = useState(0);
  const [metric, setMetric] = useState<'size' | 'write' | 'read' | 'selective' | 'throughput'>('size');

  const results = useMemo(() => {
    return runFormatBenchmarks(dataset, options, defaultPredicate);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataset, options, defaultPredicate, runCount]);

  const maxSize = Math.max(...results.map((r) => r.sizeBytes), 1);
  const maxWriteMs = Math.max(...results.map((r) => r.encodeMs), 0.01);
  const maxReadMs = Math.max(...results.map((r) => r.decodeMs), 0.01);
  const maxSelective = Math.max(...results.map((r) => r.selectiveReadBytes), 1);
  const maxThroughput = Math.max(...results.map((r) => r.decodeThroughputMBs), 1);

  const parquet = results.find((r) => r.id === 'parquet');
  const avro = results.find((r) => r.id === 'avro');
  const strata = results.find((r) => r.id === 'strata-full');

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-slate-900">
            Live Format Benchmarks
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            Measured in-browser on {dataset.name} ({dataset.rows.length.toLocaleString()} rows) with filter{' '}
            <span className="font-mono text-slate-800">
              {defaultPredicate.column} {defaultPredicate.operator} {defaultPredicate.value}
            </span>
          </p>
        </div>

        <button
          type="button"
          onClick={() => setRunCount((c) => c + 1)}
          className="inline-flex items-center gap-1.5 self-start rounded-md border border-slate-200 bg-white px-3.5 py-1.5 text-[13px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Re-run Benchmark
        </button>
      </div>

      {/* Head-to-head STR2 vs Parquet & Avro summary strip */}
      {parquet && avro && strata && (
        <section
          aria-label="Strata compared to Parquet and Avro"
          className="grid grid-cols-1 divide-y divide-slate-200 overflow-hidden rounded-lg border border-slate-200 bg-white sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x"
        >
          <div className="p-4">
            <div className="text-[12px] font-medium text-slate-500">Size vs Parquet</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
                {((strata.sizeBytes / Math.max(1, parquet.sizeBytes)) * 100).toFixed(1)}%
              </span>
              <span className={`font-mono text-[12px] font-medium tabular-nums ${strata.sizeBytes <= parquet.sizeBytes ? 'text-emerald-700' : 'text-amber-700'}`}>
                {strata.sizeBytes <= parquet.sizeBytes
                  ? `${(parquet.sizeBytes / Math.max(1, strata.sizeBytes)).toFixed(2)}× smaller`
                  : `${(strata.sizeBytes / Math.max(1, parquet.sizeBytes)).toFixed(2)}× larger`}
              </span>
            </div>
            <div className="mt-0.5 font-mono text-[12px] text-slate-500 tabular-nums">
              {formatBytes(strata.sizeBytes)} vs {formatBytes(parquet.sizeBytes)}
            </div>
          </div>

          <div className="p-4 sm:border-l sm:border-slate-200 lg:border-l-0">
            <div className="text-[12px] font-medium text-slate-500">Write Time vs Parquet</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
                {((strata.encodeMs / Math.max(0.01, parquet.encodeMs)) * 100).toFixed(1)}%
              </span>
              <span className={`font-mono text-[12px] font-medium tabular-nums ${strata.encodeMs <= parquet.encodeMs ? 'text-emerald-700' : 'text-amber-700'}`}>
                {strata.encodeMs <= parquet.encodeMs
                  ? `${(parquet.encodeMs / Math.max(0.01, strata.encodeMs)).toFixed(2)}× faster`
                  : `${(strata.encodeMs / Math.max(0.01, parquet.encodeMs)).toFixed(2)}× slower`}
              </span>
            </div>
            <div className="mt-0.5 font-mono text-[12px] text-slate-500 tabular-nums">
              {strata.encodeMs.toFixed(1)} ms vs {parquet.encodeMs.toFixed(1)} ms
            </div>
          </div>

          <div className="p-4 border-t border-slate-200 lg:border-t-0">
            <div className="text-[12px] font-medium text-slate-500">Read Time vs Parquet</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
                {((strata.decodeMs / Math.max(0.01, parquet.decodeMs)) * 100).toFixed(1)}%
              </span>
              <span className={`font-mono text-[12px] font-medium tabular-nums ${strata.decodeMs <= parquet.decodeMs ? 'text-emerald-700' : 'text-amber-700'}`}>
                {strata.decodeMs <= parquet.decodeMs
                  ? `${(parquet.decodeMs / Math.max(0.01, strata.decodeMs)).toFixed(2)}× faster`
                  : `${(strata.decodeMs / Math.max(0.01, parquet.decodeMs)).toFixed(2)}× slower`}
              </span>
            </div>
            <div className="mt-0.5 font-mono text-[12px] text-slate-500 tabular-nums">
              {strata.decodeMs.toFixed(1)} ms vs {parquet.decodeMs.toFixed(1)} ms
            </div>
          </div>

          <div className="p-4 border-t border-slate-200 sm:border-l sm:border-slate-200 lg:border-t-0 lg:border-l-0">
            <div className="text-[12px] font-medium text-slate-500">vs Apache Avro</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-2xl font-semibold tracking-tight text-[#1D4ED8] tabular-nums">
                {(avro.sizeBytes / Math.max(1, strata.sizeBytes)).toFixed(1)}×
              </span>
              <span className="font-mono text-[12px] font-medium text-emerald-700 tabular-nums">
                smaller
              </span>
            </div>
            <div className="mt-0.5 font-mono text-[12px] text-slate-500 tabular-nums">
              Read {(avro.decodeMs / Math.max(0.01, strata.decodeMs)).toFixed(1)}× faster
            </div>
          </div>
        </section>
      )}

      {/* Visual comparison chart */}
      <section className="rounded-lg border border-slate-200 bg-white p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 className="text-[15px] font-semibold text-slate-900">
              {metric === 'size'
                ? 'On-Disk File Size (lower is better)'
                : metric === 'write'
                  ? 'Write / Encode Time (lower is better)'
                  : metric === 'read'
                    ? 'Read / Decode Time (lower is better)'
                    : metric === 'selective'
                      ? 'Bytes Read for Selective 2-Column Query (lower is better)'
                      : 'Decode Throughput (higher is better)'}
            </h3>
          </div>

          <div
            className="inline-flex flex-wrap items-center gap-1 rounded-md bg-slate-100 p-1 self-start"
            role="tablist"
            aria-label="Benchmark chart metric"
          >
            {(
              [
                { id: 'size', label: 'File Size' },
                { id: 'write', label: 'Write ms' },
                { id: 'read', label: 'Read ms' },
                { id: 'selective', label: 'Selective I/O' },
                { id: 'throughput', label: 'Decode MB/s' },
              ] as const
            ).map((tab) => {
              const active = metric === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setMetric(tab.id)}
                  className={`rounded px-3 py-1 text-[12px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="mt-5 space-y-4">
          {results.map((entry) => {
            const isStrata = entry.kind.startsWith('strata');
            const isFull = entry.kind === 'strata-compressed';
            let pct = 0;
            let valueText = '';

            if (metric === 'size') {
              pct = Math.max(2, (entry.sizeBytes / maxSize) * 100);
              valueText = `${formatBytes(entry.sizeBytes)} · ${entry.ratioVsJson.toFixed(2)}× vs JSON`;
            } else if (metric === 'write') {
              pct = Math.max(2, (entry.encodeMs / maxWriteMs) * 100);
              valueText = `${entry.encodeMs.toFixed(2)} ms`;
            } else if (metric === 'read') {
              pct = Math.max(2, (entry.decodeMs / maxReadMs) * 100);
              valueText = `${entry.decodeMs.toFixed(2)} ms`;
            } else if (metric === 'selective') {
              pct = Math.max(2, (entry.selectiveReadBytes / maxSelective) * 100);
              valueText = `${formatBytes(entry.selectiveReadBytes)}${
                entry.selectiveSavingsPct > 0
                  ? ` · ${entry.selectiveSavingsPct.toFixed(1)}% skipped`
                  : ' · full scan'
              }`;
            } else {
              pct = Math.max(2, (entry.decodeThroughputMBs / maxThroughput) * 100);
              valueText = `${entry.decodeThroughputMBs.toFixed(1)} MB/s (${entry.decodeMs.toFixed(1)} ms)`;
            }

            return (
              <div key={entry.id}>
                <div className="flex flex-wrap items-baseline justify-between gap-2 text-[13px]">
                  <span className={isFull ? 'font-semibold text-slate-900' : 'text-slate-700'}>
                    {entry.label}
                  </span>
                  <span className="font-mono text-[12px] text-slate-600 tabular-nums">
                    {valueText}
                  </span>
                </div>
                <div className="mt-1.5 h-3 w-full overflow-hidden rounded-sm bg-slate-100">
                  <div
                    className={`h-full rounded-sm transition-all duration-200 ${
                      isFull
                        ? 'bg-[#1D4ED8]'
                        : entry.kind === 'parquet'
                          ? 'bg-teal-600'
                          : entry.kind === 'arrow-ipc'
                            ? 'bg-slate-600'
                            : entry.kind === 'avro'
                              ? 'bg-amber-500'
                              : isStrata
                                ? 'bg-[#60A5FA]'
                                : 'bg-slate-300'
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Full quantitative matrix */}
      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="border-b border-slate-200 px-5 py-3.5">
          <h3 className="text-[14px] font-semibold text-slate-900">
            Detailed Comparison Matrix
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[13px]">
            <thead className="border-b border-slate-200 bg-slate-50 text-[12px] font-medium text-slate-600">
              <tr>
                <th className="py-2.5 pl-5 pr-3">Format</th>
                <th className="px-3 py-2.5 text-right">Size</th>
                <th className="px-3 py-2.5 text-right">B / Row</th>
                <th className="px-3 py-2.5 text-right">Ratio</th>
                <th className="px-3 py-2.5 text-right">Encode</th>
                <th className="px-3 py-2.5 text-right">Decode</th>
                <th className="pl-3 pr-5 py-2.5 text-right">Selective I/O</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {results.map((entry) => {
                const isFull = entry.kind === 'strata-compressed';
                return (
                  <tr
                    key={entry.id}
                    className={isFull ? 'bg-[#EFF4FF]/50' : 'hover:bg-slate-50/70'}
                  >
                    <td className="py-3 pl-5 pr-3">
                      <div className={`font-medium ${isFull ? 'text-[#1D4ED8]' : 'text-slate-900'}`}>
                        {entry.label}
                      </div>
                      <div className="text-[12px] text-slate-500">{entry.notes}</div>
                    </td>
                    <td className="px-3 py-3 text-right font-mono text-[12px] text-slate-900 tabular-nums whitespace-nowrap">
                      {formatBytes(entry.sizeBytes)}
                    </td>
                    <td className="px-3 py-3 text-right font-mono text-[12px] text-slate-700 tabular-nums whitespace-nowrap">
                      {entry.bytesPerRow.toFixed(1)}
                    </td>
                    <td className="px-3 py-3 text-right font-mono text-[12px] font-semibold text-emerald-700 tabular-nums whitespace-nowrap">
                      {entry.ratioVsJson.toFixed(2)}×
                    </td>
                    <td className="px-3 py-3 text-right font-mono text-[12px] text-slate-700 tabular-nums whitespace-nowrap">
                      {entry.encodeMs.toFixed(1)} ms
                    </td>
                    <td className="px-3 py-3 text-right font-mono text-[12px] text-slate-700 tabular-nums whitespace-nowrap">
                      {entry.decodeMs.toFixed(1)} ms
                    </td>
                    <td className="pl-3 pr-5 py-3 text-right font-mono text-[12px] text-slate-900 tabular-nums whitespace-nowrap">
                      {formatBytes(entry.selectiveReadBytes)}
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
