import { useMemo, useState } from 'react';
import { Play } from 'lucide-react';
import { queryStrata } from '../format/strata';
import { formatBytes } from '../format/specGenerator';
import type {
  EncodedStrataFile,
  PredicateOperator,
  QueryPredicate,
} from '../format/types';

interface QueryPushdownProps {
  encoded: EncodedStrataFile;
  initialPredicate: QueryPredicate;
}

const OPERATORS: PredicateOperator[] = ['=', '!=', '>', '>=', '<', '<=', 'contains'];

export function QueryPushdown({ encoded, initialPredicate }: QueryPushdownProps) {
  const { footer } = encoded;
  const allColumnNames = useMemo(() => footer.schema.map((c) => c.name), [footer.schema]);

  const [selectedCols, setSelectedCols] = useState<string[]>(() =>
    allColumnNames.slice(0, Math.min(3, allColumnNames.length))
  );
  const [enableFilter, setEnableFilter] = useState(true);
  const [predCol, setPredCol] = useState<string>(initialPredicate.column);
  const [predOp, setPredOp] = useState<PredicateOperator>(initialPredicate.operator);
  const [predVal, setPredVal] = useState<string>(initialPredicate.value);
  const [runNonce, setRunNonce] = useState(0);

  // Sync valid column selections when dataset changes
  const activeSelectedCols = useMemo(() => {
    const valid = selectedCols.filter((c) => allColumnNames.includes(c));
    return valid.length > 0 ? valid : allColumnNames.slice(0, Math.min(3, allColumnNames.length));
  }, [selectedCols, allColumnNames]);

  const activePredCol = allColumnNames.includes(predCol) ? predCol : allColumnNames[0] ?? '';

  const activePredicate: QueryPredicate | null = useMemo(() => {
    if (!enableFilter || !activePredCol || predVal.trim() === '') return null;
    return { column: activePredCol, operator: predOp, value: predVal.trim() };
  }, [enableFilter, activePredCol, predOp, predVal]);

  const result = useMemo(() => {
    return queryStrata(encoded, activeSelectedCols, activePredicate, 25);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [encoded, activeSelectedCols, activePredicate, runNonce]);

  const toggleCol = (colName: string) => {
    setSelectedCols((prev) => {
      const valid = prev.filter((c) => allColumnNames.includes(c));
      if (valid.includes(colName)) {
        if (valid.length <= 1) return valid; // require at least 1 projected column
        return valid.filter((c) => c !== colName);
      }
      return [...valid, colName];
    });
  };

  const prunedTotal = result.rowGroupsPrunedZone + result.rowGroupsPrunedBloom;
  const readPct = Math.max(2, (result.bytesRead / Math.max(1, result.totalFileBytes)) * 100);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold tracking-tight text-slate-900">
          Predicate Pushdown & Projection Simulator
        </h2>
        <p className="mt-1 text-sm text-slate-600">
          Executes real queries against the encoded <code className="font-mono text-[13px] text-slate-800">.strata</code> buffer, skipping unneeded columns and pruning row groups via Zone Maps and Bloom Filters.
        </p>
      </div>

      {/* Query builder */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 space-y-5">
        <div>
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-medium text-slate-700">
              SELECT — Column Projection ({activeSelectedCols.length} of {allColumnNames.length})
            </span>
            <div className="flex items-center gap-3 text-[12px]">
              <button
                type="button"
                onClick={() => setSelectedCols(allColumnNames.slice(0, Math.min(2, allColumnNames.length)))}
                className="text-[#1D4ED8] hover:underline"
              >
                Minimal (2 cols)
              </button>
              <button
                type="button"
                onClick={() => setSelectedCols([...allColumnNames])}
                className="text-slate-600 hover:text-slate-900"
              >
                Select All
              </button>
            </div>
          </div>

          <div className="mt-2.5 flex flex-wrap gap-2">
            {footer.schema.map((col) => {
              const active = activeSelectedCols.includes(col.name);
              return (
                <button
                  key={col.name}
                  type="button"
                  onClick={() => toggleCol(col.name)}
                  aria-pressed={active}
                  className={`rounded-md border px-2.5 py-1.5 font-mono text-[12px] transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'border-[#1D4ED8] bg-[#EFF4FF] text-[#1D4ED8] font-medium'
                      : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                  }`}
                >
                  {col.name}
                </button>
              );
            })}
          </div>
        </div>

        <div className="border-t border-slate-100 pt-4">
          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex items-center gap-2 text-[12px] font-medium text-slate-700">
              <input
                type="checkbox"
                checked={enableFilter}
                onChange={(e) => setEnableFilter(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 accent-[#1D4ED8]"
              />
              WHERE Filter
            </label>

            <select
              aria-label="Filter column"
              disabled={!enableFilter}
              value={activePredCol}
              onChange={(e) => setPredCol(e.target.value)}
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-[12.5px] text-slate-900 disabled:opacity-50"
            >
              {footer.schema.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name} ({c.type})
                </option>
              ))}
            </select>

            <select
              aria-label="Filter operator"
              disabled={!enableFilter}
              value={predOp}
              onChange={(e) => setPredOp(e.target.value as PredicateOperator)}
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-[12.5px] text-slate-900 disabled:opacity-50"
            >
              {OPERATORS.map((op) => (
                <option key={op} value={op}>
                  {op}
                </option>
              ))}
            </select>

            <input
              type="text"
              aria-label="Filter value"
              disabled={!enableFilter}
              value={predVal}
              onChange={(e) => setPredVal(e.target.value)}
              placeholder="Value to match..."
              className="min-w-[160px] flex-1 max-w-xs rounded-md border border-slate-300 bg-white px-3 py-1.5 font-mono text-[12.5px] text-slate-900 disabled:opacity-50"
            />

            <button
              type="button"
              onClick={() => setRunNonce((n) => n + 1)}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#1D4ED8] px-3.5 py-1.5 text-[13px] font-medium text-white hover:bg-[#1E40AF] whitespace-nowrap shrink-0"
            >
              <Play className="h-3.5 w-3.5" />
              Run Query
            </button>
          </div>
        </div>
      </section>

      {/* Results KPI bar */}
      <div className="grid grid-cols-2 lg:grid-cols-4 rounded-lg border border-slate-200 bg-white divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="p-5">
          <div className="text-[12px] font-medium text-slate-500">I/O Bytes Read</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-slate-900 tabular-nums">
            {formatBytes(result.bytesRead)}
          </div>
          <div className="mt-1 text-[12px] text-slate-500 tabular-nums">
            of {formatBytes(result.totalFileBytes)} total
          </div>
        </div>

        <div className="p-5 border-l border-slate-200 lg:border-l-0">
          <div className="text-[12px] font-medium text-slate-500">Data Skipped</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-emerald-700 tabular-nums">
            {result.readSavingsPct.toFixed(1)}%
          </div>
          <div className="mt-1 text-[12px] text-slate-500 tabular-nums">
            {formatBytes(result.bytesSkipped)} bypassed
          </div>
        </div>

        <div className="p-5">
          <div className="text-[12px] font-medium text-slate-500">Row Groups Pruned</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-[#1D4ED8] tabular-nums">
            {prunedTotal} / {result.rowGroupsTotal}
          </div>
          <div className="mt-1 text-[12px] text-slate-500 tabular-nums">
            {result.rowGroupsPrunedZone} zone · {result.rowGroupsPrunedBloom} bloom
          </div>
        </div>

        <div className="p-5 border-l border-slate-200 lg:border-l-0">
          <div className="text-[12px] font-medium text-slate-500">Matched Rows</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-slate-900 tabular-nums">
            {result.matchedCount.toLocaleString()}
          </div>
          <div className="mt-1 text-[12px] text-slate-500 tabular-nums">
            {result.executionMs.toFixed(2)} ms vs {result.fullScanMs.toFixed(2)} ms full scan
          </div>
        </div>
      </div>

      {/* I/O Read Breakdown bar + Row Group trace */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
        <div>
          <div className="flex items-baseline justify-between text-[13px]">
            <h3 className="font-semibold text-slate-900">
              Row Group Execution Trace
            </h3>
            <span className="font-mono text-[12px] text-slate-500 tabular-nums">
              Read {readPct.toFixed(1)}% · Skipped {(100 - readPct).toFixed(1)}%
            </span>
          </div>
          <div className="mt-2 flex h-3 w-full overflow-hidden rounded-sm bg-slate-100">
            <div
              className="h-full bg-[#1D4ED8] transition-all duration-200"
              style={{ width: `${readPct}%` }}
            />
            <div
              className="h-full bg-emerald-200 transition-all duration-200"
              style={{ width: `${Math.max(0, 100 - readPct)}%` }}
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-[13px]">
            <thead className="border-b border-slate-200 bg-slate-50 text-[12px] font-medium text-slate-600">
              <tr>
                <th className="py-2 pl-4 pr-3">Row Group</th>
                <th className="px-3 py-2">Decision</th>
                <th className="px-3 py-2">Reason</th>
                <th className="px-3 py-2 text-right">Rows Matched</th>
                <th className="px-3 py-2 text-right">Bytes Read</th>
                <th className="pl-3 pr-4 py-2 text-right">Bytes Skipped</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {result.traces.map((tr) => {
                const statusLabel =
                  tr.status === 'pruned-zone'
                    ? 'Pruned (Zone Map)'
                    : tr.status === 'pruned-bloom'
                      ? 'Pruned (Bloom)'
                      : 'Scanned';
                const statusColor =
                  tr.status === 'scanned' ? 'text-slate-700' : 'text-emerald-700 font-medium';
                return (
                  <tr key={tr.rowGroupIndex} className="hover:bg-slate-50/70">
                    <td className="py-2 pl-4 pr-3 font-mono text-[12px] font-medium text-slate-900 whitespace-nowrap">
                      RG{tr.rowGroupIndex}
                      <span className="ml-2 text-slate-400 font-normal">
                        [{tr.rowOffset.toLocaleString()}..{(tr.rowOffset + tr.rowCount).toLocaleString()})
                      </span>
                    </td>
                    <td className={`px-3 py-2 text-[12px] whitespace-nowrap ${statusColor}`}>
                      {statusLabel}
                    </td>
                    <td className="px-3 py-2 text-[12px] text-slate-600">
                      {tr.reason}
                    </td>
                    <td className="px-3 py-2 text-right font-mono text-[12px] text-slate-900 tabular-nums whitespace-nowrap">
                      {tr.matchedRows.toLocaleString()}
                    </td>
                    <td className="px-3 py-2 text-right font-mono text-[12px] text-slate-900 tabular-nums whitespace-nowrap">
                      {formatBytes(tr.bytesRead)}
                    </td>
                    <td className="pl-3 pr-4 py-2 text-right font-mono text-[12px] text-emerald-700 tabular-nums whitespace-nowrap">
                      {formatBytes(tr.bytesSkipped)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Matched Sample Rows */}
      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="border-b border-slate-200 px-5 py-3.5 flex items-baseline justify-between">
          <h3 className="text-[14px] font-semibold text-slate-900">
            Decoded Sample Results
          </h3>
          <span className="text-[12px] text-slate-500 tabular-nums">
            Showing {result.sampleRows.length} of {result.matchedCount.toLocaleString()} matched rows
          </span>
        </div>

        {result.sampleRows.length === 0 ? (
          <div className="px-5 py-10 text-center text-sm text-slate-500">
            No rows matched the active filter predicate. Adjust the filter value or disable the WHERE clause.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[12.5px]">
              <thead className="border-b border-slate-200 bg-slate-50 font-mono text-[11.5px] font-medium text-slate-600">
                <tr>
                  {result.selectedColumns.map((col) => (
                    <th key={col} className="px-4 py-2 whitespace-nowrap">
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono text-[12px]">
                {result.sampleRows.map((row, idx) => (
                  <tr key={idx} className="hover:bg-slate-50/70">
                    {result.selectedColumns.map((col) => {
                      const val = row[col];
                      return (
                        <td key={col} className="px-4 py-2 text-slate-800 whitespace-nowrap tabular-nums">
                          {val === null ? (
                            <span className="text-slate-400">null</span>
                          ) : (
                            String(val)
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
