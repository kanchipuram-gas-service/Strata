/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import { BinaryInspector } from './components/BinaryInspector';
import { BenchmarksView } from './components/BenchmarksView';
import { FormatSpecView } from './components/FormatSpecView';
import { FormatStudio } from './components/FormatStudio';
import { Header } from './components/Header';
import { ImportModal } from './components/ImportModal';
import { LakehouseView } from './components/LakehouseView';
import { PresetSaveModal } from './components/PresetSaveModal';
import { QueryPushdown } from './components/QueryPushdown';
import { Sidebar, type WorkbenchView } from './components/Sidebar';
import { DATASET_BLUEPRINTS, generateDataset } from './format/datasets';
import { encodeStrata } from './format/strata';
import { createIcebergTable, type StrataTable } from './format/tableFormat';
import type {
  Dataset,
  FormatPreset,
  QueryPredicate,
  StrataWriteOptions,
} from './format/types';

const PRESETS_STORAGE_KEY = 'strata_saved_presets_v1';

const DEFAULT_OPTIONS: StrataWriteOptions = {
  rowGroupSize: 1500,
  compression: 'lz-fast',
  enableZoneMaps: true,
  enableBloomFilters: true,
  bloomBitsPerKey: 10,
  columnEncodings: {},
  sortColumn: null,
};

function loadSavedPresets(): FormatPreset[] {
  try {
    const raw = window.localStorage.getItem(PRESETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as FormatPreset[]) : [];
  } catch {
    return [];
  }
}

export default function App() {
  const [activeView, setActiveView] = useState<WorkbenchView>('studio');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [savePresetOpen, setSavePresetOpen] = useState(false);

  const [blueprintId, setBlueprintId] = useState<string>('iot-telemetry');
  const [rowCount, setRowCount] = useState<number>(6000);
  const [customDataset, setCustomDataset] = useState<Dataset | null>(null);
  const [options, setOptions] = useState<StrataWriteOptions>(DEFAULT_OPTIONS);
  const [selectedSegmentId, setSelectedSegmentId] = useState<string>('header');
  const [presets, setPresets] = useState<FormatPreset[]>(() => loadSavedPresets());
  const [notice, setNotice] = useState<string | null>(null);
  const [tablesByDataset, setTablesByDataset] = useState<Record<string, StrataTable>>({});

  useEffect(() => {
    try {
      window.localStorage.setItem(PRESETS_STORAGE_KEY, JSON.stringify(presets));
    } catch {
      // Ignore storage quota issues
    }
  }, [presets]);

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 2600);
    return () => window.clearTimeout(t);
  }, [notice]);

  const dataset = useMemo<Dataset>(() => {
    if (customDataset) return customDataset;
    return generateDataset(blueprintId, rowCount);
  }, [customDataset, blueprintId, rowCount]);

  const defaultPredicate = useMemo<QueryPredicate>(() => {
    if (customDataset) {
      const firstCol = customDataset.schema[0];
      const sampleVal = customDataset.rows[0]?.[firstCol?.name ?? ''];
      return {
        column: firstCol?.name ?? '',
        operator: '=',
        value: sampleVal !== null && sampleVal !== undefined ? String(sampleVal) : '',
      };
    }
    const bp = DATASET_BLUEPRINTS.find((b) => b.id === blueprintId) ?? DATASET_BLUEPRINTS[0];
    return {
      column: bp.defaultPredicate.column,
      operator: bp.defaultPredicate.operator,
      value: bp.defaultPredicate.value,
    };
  }, [customDataset, blueprintId]);

  const encoded = useMemo(() => {
    return encodeStrata(dataset, options);
  }, [dataset, options]);

  const activeTableKey = `${dataset.id}:${dataset.rows.length}`;
  const activeTable = useMemo<StrataTable | null>(() => {
    if (activeView !== 'lakehouse') return null;
    return tablesByDataset[activeTableKey] ?? createIcebergTable(dataset, options);
  }, [activeView, tablesByDataset, activeTableKey, dataset, options]);

  const handleUpdateTable = (next: StrataTable) => {
    setTablesByDataset((prev) => ({
      ...prev,
      [activeTableKey]: next,
    }));
  };

  const handleSelectBlueprint = (nextId: string) => {
    setCustomDataset(null);
    setBlueprintId(nextId);
    setOptions((prev) => ({
      ...prev,
      columnEncodings: {},
      sortColumn: null,
    }));
    setSelectedSegmentId('header');
  };

  const handleImportDataset = (ds: Dataset) => {
    setCustomDataset(ds);
    setOptions((prev) => ({
      ...prev,
      columnEncodings: {},
      sortColumn: null,
      rowGroupSize: Math.max(100, Math.min(prev.rowGroupSize, Math.ceil(ds.rows.length / 3))),
    }));
    setSelectedSegmentId('header');
    setActiveView('studio');
    setNotice(`Loaded ${ds.name} (${ds.rows.length.toLocaleString()} rows)`);
  };

  const handleSavePreset = (name: string, description: string) => {
    const preset: FormatPreset = {
      id: `preset-${Date.now()}`,
      name,
      description,
      options: {
        ...options,
        columnEncodings: { ...options.columnEncodings },
      },
      createdAt: new Date().toISOString(),
    };
    setPresets((prev) => [preset, ...prev]);
    setNotice(`Saved preset "${name}"`);
  };

  const handleLoadPreset = (preset: FormatPreset) => {
    setOptions({
      ...preset.options,
      columnEncodings: { ...preset.options.columnEncodings },
    });
    setNotice(`Applied preset "${preset.name}"`);
  };

  const handleDeletePreset = (id: string) => {
    setPresets((prev) => prev.filter((p) => p.id !== id));
  };

  const handleInspectSegment = (segmentId: string) => {
    setSelectedSegmentId(segmentId);
    setActiveView('inspector');
  };

  const handleDownloadStrata = () => {
    const safeName = dataset.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'dataset';
    const copy = new Uint8Array(encoded.bytes.byteLength);
    copy.set(encoded.bytes);
    const blob = new Blob([copy], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeName}.strata`;
    a.click();
    URL.revokeObjectURL(url);
    setNotice(`Downloaded ${safeName}.strata (${encoded.bytes.length.toLocaleString()} bytes)`);
  };

  return (
    <div className="flex min-h-screen bg-[#F6F8FA] text-[#0F172A]">
      <Sidebar
        activeView={activeView}
        onSelectView={setActiveView}
        activeDatasetId={customDataset ? '' : blueprintId}
        customDatasetName={customDataset?.name ?? null}
        onSelectDataset={handleSelectBlueprint}
        presets={presets}
        onLoadPreset={handleLoadPreset}
        onDeletePreset={handleDeletePreset}
        onOpenSavePreset={() => setSavePresetOpen(true)}
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <Header
          activeView={activeView}
          datasetName={dataset.name}
          onOpenMobileNav={() => setMobileNavOpen(true)}
          onOpenImport={() => setImportOpen(true)}
          onDownloadStrata={handleDownloadStrata}
          canDownload={encoded.bytes.length > 0}
        />

        <main className="mx-auto w-full max-w-[1220px] flex-1 px-4 py-6 sm:px-6 lg:px-8 lg:py-7">
          {notice && (
            <div
              role="status"
              className="mb-5 rounded-md border border-slate-200 bg-white px-4 py-2.5 text-[13px] font-medium text-slate-800 shadow-xs"
            >
              {notice}
            </div>
          )}

          {activeView === 'studio' && (
            <FormatStudio
              dataset={dataset}
              rowCount={rowCount}
              isCustomDataset={Boolean(customDataset)}
              onChangeRowCount={setRowCount}
              options={options}
              onChangeOptions={setOptions}
              encoded={encoded}
              onResetAuto={() => setOptions((prev) => ({ ...prev, columnEncodings: {} }))}
              onInspectSegment={handleInspectSegment}
            />
          )}

          {activeView === 'inspector' && (
            <BinaryInspector
              encoded={encoded}
              selectedSegmentId={selectedSegmentId}
              onSelectSegment={setSelectedSegmentId}
            />
          )}

          {activeView === 'query' && (
            <QueryPushdown
              key={`${dataset.id}-${defaultPredicate.column}-${defaultPredicate.value}`}
              encoded={encoded}
              initialPredicate={defaultPredicate}
            />
          )}

          {activeView === 'lakehouse' && activeTable && (
            <LakehouseView
              key={activeTableKey}
              table={activeTable}
              onUpdateTable={handleUpdateTable}
              defaultPredicate={defaultPredicate}
              onNotice={setNotice}
            />
          )}

          {activeView === 'benchmarks' && (
            <BenchmarksView
              dataset={dataset}
              options={options}
              defaultPredicate={defaultPredicate}
            />
          )}

          {activeView === 'spec' && (
            <FormatSpecView encoded={encoded} options={options} />
          )}
        </main>
      </div>

      <ImportModal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImport={handleImportDataset}
      />

      <PresetSaveModal
        open={savePresetOpen}
        onClose={() => setSavePresetOpen(false)}
        onSave={handleSavePreset}
      />
    </div>
  );
}
