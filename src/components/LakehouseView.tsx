import { useMemo, useState } from 'react';
import {
  Download,
  GitCommitHorizontal,
  Layers,
  Plus,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { formatBytes } from '../format/specGenerator';
import {
  appendDriftedBatch,
  compactSnapshot,
  deleteRowsByPredicate,
  evolveAddColumn,
  evolveDropColumn,
  evolveRenameColumn,
  evolveWidenColumn,
  exportTableMetadataJson,
  getActiveSchema,
  getSnapshot,
  getWideningTargets,
  queryTableSnapshot,
  rollbackToSnapshot,
  type StrataTable,
  type TableField,
} from '../format/tableFormat';
import type {
  ColumnType,
  PredicateOperator,
  QueryPredicate,
} from '../format/types';

interface LakehouseViewProps {
  table: StrataTable;
  onUpdateTable: (next: StrataTable) => void;
  defaultPredicate: QueryPredicate;
  onNotice: (msg: string) => void;
}

const COLUMN_TYPES: ColumnType[] = ['string', 'int64', 'float64', 'boolean', 'timestamp'];
const OPERATORS: PredicateOperator[] = ['=', '!=', '>', '>=', '<', '<=', 'contains'];

export function LakehouseView({
  table,
  onUpdateTable,
  defaultPredicate,
  onNotice,
}: LakehouseViewProps) {
  const [viewingSnapshotId, setViewingSnapshotId] = useState<string>(table.currentSnapshotId);
  const [newColName, setNewColName] = useState('humidity_pct');
  const [newColType, setNewColType] = useState<ColumnType>('float64');
  const [renamingFieldId, setRenamingFieldId] = useState<number | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [schemaError, setSchemaError] = useState<string | null>(null);

  const [predCol, setPredCol] = useState(defaultPredicate.column);
  const [predOp, setPredOp] = useState<PredicateOperator>(defaultPredicate.operator);
  const [predVal, setPredVal] = useState(defaultPredicate.value);
  const [predEnabled, setPredEnabled] = useState(true);

  const effectiveViewSnapId = table.snapshots.some((s) => s.snapshotId === viewingSnapshotId)
    ? viewingSnapshotId
    : table.currentSnapshotId;

  const viewedSnapshot = getSnapshot(table, effectiveViewSnapId);
  const viewedSchema = getActiveSchema(table, viewedSnapshot.schemaVersion);
  const isTimeTraveling = viewedSnapshot.snapshotId !== table.currentSnapshotId;

  // Keep predicate column aligned if a column is renamed/dropped during schema evolution
  const resolvedPredCol = viewedSchema.fields.some((f) => f.name === predCol)
    ? predCol
    : viewedSchema.fields[0]?.name ?? '';

  const queryResult = useMemo(() => {
    const predicate: QueryPredicate | null =
      predEnabled && resolvedPredCol && predVal.trim() !== ''
        ? { column: resolvedPredCol, operator: predOp, value: predVal }
        : null;
    return queryTableSnapshot(
      table,
      effectiveViewSnapId,
      viewedSchema.fields.map((f) => f.name),
      predicate,
      12
    );
  }, [table, effectiveViewSnapId, viewedSchema.fields, predEnabled, resolvedPredCol, predOp, predVal]);

  const runAction = (fn: () => StrataTable, successMsg: (next: StrataTable) => string) => {
    try {
      setSchemaError(null);
      const next = fn();
      onUpdateTable(next);
      setViewingSnapshotId(next.currentSnapshotId);
      onNotice(successMsg(next));
    } catch (err) {
      setSchemaError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddColumn = (e: React.FormEvent) => {
    e.preventDefault();
    runAction(
      () => evolveAddColumn(table, newColName, newColType, true),
      (next) => `Committed ${next.currentSnapshotId}: added column "${newColName.trim()}"`
    );
    setNewColName('');
  };

  const handleCommitRename = (field: TableField) => {
    const target = renameDraft.trim();
    if (!target || target === field.name) {
      setRenamingFieldId(null);
      return;
    }
    runAction(
      () => evolveRenameColumn(table, field.fieldId, target),
      (next) => `Committed ${next.currentSnapshotId}: renamed field #${field.fieldId} → "${target}"`
    );
    if (predCol === field.name) setPredCol(target);
    setRenamingFieldId(null);
  };

  const handleExportMetadata = () => {
    const json = exportTableMetadataJson(table);
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${table.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-metadata.json`;
    a.click();
    URL.revokeObjectURL(url);
    onNotice('Exported Iceberg-style metadata.json');
  };

  return (
    <div className="space-y-6">
      {/* Header + table operations */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-slate-900">
            Lakehouse Table Format
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            {table.partitionSpec
              ? `Hidden partition: identity(${table.partitionSpec.sourceName})`
              : 'Unpartitioned manifest'}
            <span className="mx-2 text-slate-300" aria-hidden="true">·</span>
            Field-ID schema evolution
            <span className="mx-2 text-slate-300" aria-hidden="true">·</span>
            Immutable STR2 snapshots
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() =>
              runAction(
                () => appendDriftedBatch(table, 400),
                (next) => `Appended 400 rows in ${next.currentSnapshotId} (schema v${next.currentSchemaVersion})`
              )
            }
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-[13px] font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <Plus className="h-3.5 w-3.5" />
            Append 400 Rows
          </button>
          <button
            type="button"
            disabled={getSnapshot(table).manifest.length <= 1}
            onClick={() =>
              runAction(
                () => compactSnapshot(table),
                (next) => `Compacted files into ${next.currentSnapshotId}`
              )
            }
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-[13px] font-medium text-slate-800 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Layers className="h-3.5 w-3.5" />
            Compact Files
          </button>
          <button
            type="button"
            onClick={handleExportMetadata}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-[13px] font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <Download className="h-3.5 w-3.5" />
            metadata.json
          </button>
        </div>
      </div>

      {/* Time-travel indicator bar */}
      {isTimeTraveling && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50/70 px-4 py-2.5 text-[13px] text-amber-950">
          <span>
            Time-traveling to snapshot <strong className="font-mono">{viewedSnapshot.snapshotId}</strong> (schema v{viewedSnapshot.schemaVersion}, {viewedSnapshot.totalRows.toLocaleString()} rows). Current head is <strong className="font-mono">{table.currentSnapshotId}</strong>.
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setViewingSnapshotId(table.currentSnapshotId)}
              className="rounded-md border border-amber-300 bg-white px-2.5 py-1 text-[12px] font-medium text-amber-900 hover:bg-amber-50 whitespace-nowrap"
            >
              Return to Head
            </button>
            <button
              type="button"
              onClick={() =>
                runAction(
                  () => rollbackToSnapshot(table, viewedSnapshot.snapshotId),
                  () => `Rolled table head back to ${viewedSnapshot.snapshotId}`
                )
              }
              className="inline-flex items-center gap-1 rounded-md bg-amber-700 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-amber-800 whitespace-nowrap"
            >
              <RotateCcw className="h-3 w-3" />
              Rollback Here
            </button>
          </div>
        </div>
      )}

      {/* KPI strip */}
      <section
        aria-label="Lakehouse table metrics"
        className="grid grid-cols-1 divide-y divide-slate-200 overflow-hidden rounded-lg border border-slate-200 bg-white sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x"
      >
        <div className="p-4">
          <div className="text-[12px] font-medium text-slate-500">Viewed Snapshot</div>
          <div className="mt-1 font-mono text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
            {viewedSnapshot.snapshotId}
          </div>
          <div className="mt-0.5 text-[12px] text-slate-500">
            {isTimeTraveling ? 'Historical view' : 'Current table head'} · {table.snapshots.length} total
          </div>
        </div>

        <div className="p-4 sm:border-l sm:border-slate-200 lg:border-l-0">
          <div className="text-[12px] font-medium text-slate-500">Live .strata Files</div>
          <div className="mt-1 font-mono text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
            {viewedSnapshot.manifest.length}
          </div>
          <div className="mt-0.5 font-mono text-[12px] text-slate-500 tabular-nums">
            {formatBytes(viewedSnapshot.totalBytes)} total
          </div>
        </div>

        <div className="p-4 border-t border-slate-200 lg:border-t-0">
          <div className="text-[12px] font-medium text-slate-500">Rows in Snapshot</div>
          <div className="mt-1 font-mono text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
            {viewedSnapshot.totalRows.toLocaleString()}
          </div>
          <div className="mt-0.5 text-[12px] text-slate-500">
            Operation: <span className="font-mono text-slate-700">{viewedSnapshot.operation}</span>
          </div>
        </div>

        <div className="p-4 border-t border-slate-200 sm:border-l sm:border-slate-200 lg:border-t-0 lg:border-l-0">
          <div className="text-[12px] font-medium text-slate-500">Schema Version</div>
          <div className="mt-1 font-mono text-2xl font-semibold tracking-tight text-[#1D4ED8] tabular-nums">
            v{viewedSchema.version}
          </div>
          <div className="mt-0.5 text-[12px] text-slate-500">
            {viewedSchema.fields.length} active fields
          </div>
        </div>
      </section>

      {/* Main 2-column grid: Snapshots & Schema Evolution */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Snapshot History / Time Travel */}
        <section className="lg:col-span-5 rounded-lg border border-slate-200 bg-white overflow-hidden flex flex-col">
          <div className="border-b border-slate-200 px-5 py-3.5">
            <h3 className="text-[15px] font-semibold text-slate-900">
              Snapshot History &amp; Time Travel
            </h3>
            <p className="mt-0.5 text-[12.5px] text-slate-500">
              Select any snapshot to query historical data and schemas without modifying files.
            </p>
          </div>
          <div className="divide-y divide-slate-100 max-h-[380px] overflow-y-auto">
            {[...table.snapshots].reverse().map((snap) => {
              const selected = snap.snapshotId === viewedSnapshot.snapshotId;
              const isHead = snap.snapshotId === table.currentSnapshotId;
              return (
                <button
                  key={snap.snapshotId}
                  type="button"
                  onClick={() => setViewingSnapshotId(snap.snapshotId)}
                  className={`w-full text-left px-5 py-3 transition-colors ${
                    selected ? 'bg-[#EFF4FF]/70' : 'hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <GitCommitHorizontal
                        className={`h-4 w-4 shrink-0 ${selected ? 'text-[#1D4ED8]' : 'text-slate-400'}`}
                      />
                      <span className="font-mono text-[13px] font-semibold text-slate-900">
                        {snap.snapshotId}
                      </span>
                      <span className="font-mono text-[11.5px] text-slate-500">
                        {snap.operation} · v{snap.schemaVersion}
                      </span>
                      {isHead && (
                        <span className="text-[11px] font-semibold text-[#1D4ED8]">head</span>
                      )}
                    </div>
                    <span className="font-mono text-[11.5px] text-slate-500 tabular-nums whitespace-nowrap">
                      {snap.manifest.length} files
                    </span>
                  </div>
                  <p className="mt-1 text-[12.5px] text-slate-600">{snap.summary}</p>
                  <div className="mt-0.5 font-mono text-[11.5px] text-slate-400 tabular-nums">
                    {snap.totalRows.toLocaleString()} rows · {formatBytes(snap.totalBytes)}
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Schema Evolution Studio */}
        <section className="lg:col-span-7 rounded-lg border border-slate-200 bg-white overflow-hidden flex flex-col">
          <div className="border-b border-slate-200 px-5 py-3.5">
            <h3 className="text-[15px] font-semibold text-slate-900">
              Schema Evolution (Zero-Rewrite Drift)
            </h3>
            <p className="mt-0.5 text-[12.5px] text-slate-500">
              Columns match by immutable field ID—add, rename, widen, or drop without rewriting old .strata files.
            </p>
          </div>

          {schemaError && (
            <div className="border-b border-rose-200 bg-rose-50 px-5 py-2 text-[12.5px] text-rose-800">
              {schemaError}
            </div>
          )}

          {/* Add Column form */}
          <form
            onSubmit={handleAddColumn}
            className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-slate-50/60 px-5 py-3"
          >
            <input
              type="text"
              value={newColName}
              onChange={(e) => setNewColName(e.target.value)}
              placeholder="new_column_name"
              aria-label="New column name"
              className="min-w-[150px] flex-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-[12.5px] text-slate-900 focus:border-[#1D4ED8] focus:outline-none"
            />
            <select
              value={newColType}
              onChange={(e) => setNewColType(e.target.value as ColumnType)}
              aria-label="New column type"
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-[12.5px] text-slate-800 focus:border-[#1D4ED8] focus:outline-none"
            >
              {COLUMN_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
            <button
              type="submit"
              disabled={!newColName.trim()}
              className="inline-flex items-center gap-1 rounded-md bg-[#1D4ED8] px-3 py-1.5 text-[12.5px] font-medium text-white hover:bg-[#1E40AF] disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Field
            </button>
          </form>

          <div className="overflow-x-auto max-h-[290px]">
            <table className="w-full text-left text-[12.5px]">
              <thead className="sticky top-0 border-b border-slate-200 bg-slate-50 text-[11.5px] font-medium text-slate-600">
                <tr>
                  <th className="py-2 pl-5 pr-2">ID</th>
                  <th className="px-2 py-2">Logical Column</th>
                  <th className="px-2 py-2">Type</th>
                  <th className="pl-2 pr-5 py-2 text-right">Evolve</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {getActiveSchema(table).fields.map((field) => {
                  const isPartition = table.partitionSpec?.sourceFieldId === field.fieldId;
                  const widenTargets = getWideningTargets(field.type);
                  const isRenaming = renamingFieldId === field.fieldId;
                  return (
                    <tr key={field.fieldId} className="hover:bg-slate-50/70">
                      <td className="py-2.5 pl-5 pr-2 font-mono text-slate-400 tabular-nums">
                        #{field.fieldId}
                      </td>
                      <td className="px-2 py-2.5">
                        {isRenaming ? (
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              autoFocus
                              value={renameDraft}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') handleCommitRename(field);
                                if (e.key === 'Escape') setRenamingFieldId(null);
                              }}
                              aria-label={`Rename ${field.name}`}
                              className="w-36 rounded border border-[#1D4ED8] bg-white px-2 py-0.5 font-mono text-[12px] text-slate-900 focus:outline-none"
                            />
                            <button
                              type="button"
                              onClick={() => handleCommitRename(field)}
                              className="text-[11.5px] font-medium text-[#1D4ED8] hover:underline"
                            >
                              Save
                            </button>
                          </div>
                        ) : (
                          <div>
                            <span className="font-mono font-medium text-slate-900">
                              {field.name}
                            </span>
                            {isPartition && (
                              <span className="ml-2 text-[11px] font-medium text-slate-500">
                                (partition)
                              </span>
                            )}
                            {field.previousNames && field.previousNames.length > 0 && (
                              <div className="text-[11px] text-slate-400 font-mono">
                                was: {field.previousNames.join(' → ')}
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-2.5 font-mono text-slate-600">
                        {field.type}
                        {field.widenedFrom && (
                          <div className="text-[11px] text-slate-400">
                            from {field.widenedFrom}
                          </div>
                        )}
                      </td>
                      <td className="pl-2 pr-5 py-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setRenamingFieldId(field.fieldId);
                              setRenameDraft(field.name);
                            }}
                            className="text-[12px] font-medium text-[#1D4ED8] hover:underline"
                          >
                            Rename
                          </button>
                          {widenTargets.length > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                runAction(
                                  () => evolveWidenColumn(table, field.fieldId, widenTargets[0]),
                                  (next) => `Committed ${next.currentSnapshotId}: widened ${field.name} → ${widenTargets[0]}`
                                )
                              }
                              className="text-[12px] font-medium text-slate-600 hover:text-slate-900 hover:underline"
                            >
                              → {widenTargets[0]}
                            </button>
                          )}
                          {!isPartition && (
                            <button
                              type="button"
                              onClick={() =>
                                runAction(
                                  () => evolveDropColumn(table, field.fieldId),
                                  (next) => `Committed ${next.currentSnapshotId}: dropped ${field.name}`
                                )
                              }
                              aria-label={`Drop column ${field.name}`}
                              className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* Multi-Layer Manifest Pruning & Time-Travel Query */}
      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="border-b border-slate-200 px-5 py-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <h3 className="text-[15px] font-semibold text-slate-900">
              Manifest Pruning &amp; Query on {viewedSnapshot.snapshotId}
            </h3>
            <p className="mt-0.5 text-[12.5px] text-slate-500">
              Layer 1 skips whole files via hidden partitions, Layer 2 skips via manifest min/max bounds, Layer 3 pushes predicates into STR2 row groups.
            </p>
          </div>
          <div className="font-mono text-[12px] text-slate-600 tabular-nums whitespace-nowrap">
            {queryResult.filesPrunedPartition + queryResult.filesPrunedStats}/{queryResult.totalFiles} files skipped
            <span className="mx-1.5 text-slate-300" aria-hidden="true">·</span>
            <strong className="text-emerald-700">{queryResult.readSavingsPct.toFixed(1)}% I/O saved</strong>
          </div>
        </div>

        {/* Filter & ACID Delete bar */}
        <div className="flex flex-wrap items-center gap-2.5 border-b border-slate-200 bg-slate-50/60 px-5 py-3">
          <label className="inline-flex items-center gap-2 text-[12.5px] font-medium text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={predEnabled}
              onChange={(e) => setPredEnabled(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 accent-[#1D4ED8]"
            />
            WHERE
          </label>
          <select
            value={resolvedPredCol}
            onChange={(e) => setPredCol(e.target.value)}
            aria-label="Filter column"
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-[12.5px] text-slate-800"
          >
            {viewedSchema.fields.map((f) => (
              <option key={f.fieldId} value={f.name}>
                {f.name} ({f.type})
              </option>
            ))}
          </select>
          <select
            value={predOp}
            onChange={(e) => setPredOp(e.target.value as PredicateOperator)}
            aria-label="Filter operator"
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-[12.5px] text-slate-800"
          >
            {OPERATORS.map((op) => (
              <option key={op} value={op}>
                {op}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={predVal}
            onChange={(e) => setPredVal(e.target.value)}
            placeholder="value"
            aria-label="Filter value"
            className="min-w-[140px] flex-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-[12.5px] text-slate-900"
          />
          <button
            type="button"
            disabled={!predEnabled || !resolvedPredCol || !predVal.trim() || isTimeTraveling}
            onClick={() =>
              runAction(
                () =>
                  deleteRowsByPredicate(table, {
                    column: resolvedPredCol,
                    operator: predOp,
                    value: predVal,
                  }),
                (next) => `Committed ACID delete snapshot ${next.currentSnapshotId}`
              )
            }
            className="inline-flex items-center gap-1.5 rounded-md border border-rose-200 bg-white px-3 py-1.5 text-[12.5px] font-medium text-rose-700 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete Matching
          </button>
        </div>

        {/* Manifest File Trace table */}
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[12.5px]">
            <thead className="border-b border-slate-200 bg-slate-50 text-[11.5px] font-medium text-slate-600">
              <tr>
                <th className="py-2.5 pl-5 pr-3">File</th>
                <th className="px-3 py-2.5">Partition</th>
                <th className="px-3 py-2.5">Schema</th>
                <th className="px-3 py-2.5">Decision</th>
                <th className="px-3 py-2.5 text-right">Read / Size</th>
                <th className="pl-3 pr-5 py-2.5">Reason</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {queryResult.traces.map((tr) => {
                const pruned = tr.status !== 'scanned';
                return (
                  <tr
                    key={tr.fileId}
                    className={pruned ? 'bg-slate-50/40' : 'hover:bg-slate-50/70'}
                  >
                    <td className="py-2.5 pl-5 pr-3 font-mono font-medium text-slate-900 whitespace-nowrap">
                      {tr.fileId}.strata
                    </td>
                    <td className="px-3 py-2.5 font-mono text-slate-600 whitespace-nowrap">
                      {tr.partitionLabel}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-slate-500 whitespace-nowrap">
                      v{tr.schemaVersion}
                    </td>
                    <td
                      className={`px-3 py-2.5 font-mono text-[12px] font-medium whitespace-nowrap ${
                        tr.status === 'pruned-partition'
                          ? 'text-emerald-700'
                          : tr.status === 'pruned-stats'
                            ? 'text-teal-700'
                            : 'text-[#1D4ED8]'
                      }`}
                    >
                      {tr.status === 'pruned-partition'
                        ? 'pruned (partition)'
                        : tr.status === 'pruned-stats'
                          ? 'pruned (stats)'
                          : 'scanned'}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-slate-700 tabular-nums whitespace-nowrap">
                      {formatBytes(tr.bytesRead)} / {formatBytes(tr.fileBytes)}
                    </td>
                    <td className="pl-3 pr-5 py-2.5 text-slate-600">{tr.reason}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Reconciled sample rows preview */}
        {queryResult.sampleRows.length > 0 && (
          <div className="border-t border-slate-200">
            <div className="px-5 py-2.5 bg-slate-50/70 border-b border-slate-200 flex items-center justify-between text-[12px] text-slate-600">
              <span>
                Reconciled sample ({queryResult.sampleRows.length} of {queryResult.matchedCount.toLocaleString()} matching rows under schema v{viewedSchema.version})
              </span>
              <span className="font-mono tabular-nums">
                {queryResult.executionMs.toFixed(1)} ms
              </span>
            </div>
            <div className="overflow-x-auto max-h-[260px]">
              <table className="w-full text-left text-[12px]">
                <thead className="sticky top-0 border-b border-slate-200 bg-white font-mono text-slate-600">
                  <tr>
                    {viewedSchema.fields.map((f) => (
                      <th key={f.fieldId} className="px-3 py-2 whitespace-nowrap">
                        {f.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono">
                  {queryResult.sampleRows.map((row, idx) => (
                    <tr key={idx} className="hover:bg-slate-50/60">
                      {viewedSchema.fields.map((f) => {
                        const v = row[f.name];
                        return (
                          <td
                            key={f.fieldId}
                            className={`px-3 py-1.5 whitespace-nowrap ${
                              v === null || v === undefined ? 'italic text-slate-400' : 'text-slate-800'
                            }`}
                          >
                            {v === null || v === undefined ? 'null' : String(v)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
