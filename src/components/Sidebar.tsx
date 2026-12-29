import React from 'react';
import {
  Binary,
  Bookmark,
  FileCode2,
  Filter,
  Gauge,
  GitBranch,
  Layers3,
  Trash2,
  X,
} from 'lucide-react';
import { DATASET_BLUEPRINTS } from '../format/datasets';
import type { FormatPreset } from '../format/types';

export type WorkbenchView =
  | 'studio'
  | 'inspector'
  | 'query'
  | 'lakehouse'
  | 'benchmarks'
  | 'spec';

interface SidebarProps {
  activeView: WorkbenchView;
  onSelectView: (view: WorkbenchView) => void;
  activeDatasetId: string;
  customDatasetName: string | null;
  onSelectDataset: (blueprintId: string) => void;
  presets: FormatPreset[];
  onLoadPreset: (preset: FormatPreset) => void;
  onDeletePreset: (id: string) => void;
  onOpenSavePreset: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const NAV_ITEMS: { id: WorkbenchView; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: 'studio', label: 'Format Studio', icon: Layers3 },
  { id: 'inspector', label: 'Binary Inspector', icon: Binary },
  { id: 'query', label: 'Query Pushdown', icon: Filter },
  { id: 'lakehouse', label: 'Lakehouse Table', icon: GitBranch },
  { id: 'benchmarks', label: 'Benchmarks', icon: Gauge },
  { id: 'spec', label: 'Format Spec', icon: FileCode2 },
];

export function Sidebar({
  activeView,
  onSelectView,
  activeDatasetId,
  customDatasetName,
  onSelectDataset,
  presets,
  onLoadPreset,
  onDeletePreset,
  onOpenSavePreset,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const handleNav = (view: WorkbenchView) => {
    onSelectView(view);
    onCloseMobile();
  };

  const content = (
    <div className="flex h-full flex-col bg-white border-r border-slate-200">
      {/* Brand mark */}
      <div className="flex h-14 items-center justify-between px-5 border-b border-slate-200 shrink-0">
        <span
          className="text-[17px] font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          style={{ fontFamily: 'var(--font-display)' }}
        >
          Strata
        </span>
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation menu"
          className="lg:hidden rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-3 py-5 space-y-7">
        {/* Primary views */}
        <nav aria-label="Workbench views" className="space-y-0.5">
          <div className="px-2.5 pb-2 text-[11px] font-medium text-slate-500">
            Workspace
          </div>
          {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
            const active = activeView === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => handleNav(id)}
                aria-current={active ? 'page' : undefined}
                className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-[#EFF4FF] text-[#1D4ED8]'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="truncate">{label}</span>
              </button>
            );
          })}
        </nav>

        {/* Sample Datasets */}
        <div className="space-y-0.5">
          <div className="px-2.5 pb-2 text-[11px] font-medium text-slate-500">
            Sample Datasets
          </div>
          {DATASET_BLUEPRINTS.map((bp) => {
            const active = activeDatasetId === bp.id;
            return (
              <button
                key={bp.id}
                type="button"
                onClick={() => {
                  onSelectDataset(bp.id);
                  onCloseMobile();
                }}
                className={`flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors ${
                  active
                    ? 'bg-slate-100 font-medium text-slate-900'
                    : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                }`}
              >
                <span className="truncate">{bp.name}</span>
              </button>
            );
          })}
          {customDatasetName && (
            <div className="px-2.5 pt-1 text-[12px] font-medium text-[#1D4ED8] truncate">
              Imported: {customDatasetName}
            </div>
          )}
        </div>

        {/* Saved Presets */}
        <div className="space-y-1">
          <div className="flex items-center justify-between px-2.5 pb-1">
            <span className="text-[11px] font-medium text-slate-500">
              Saved Presets
            </span>
            <button
              type="button"
              onClick={onOpenSavePreset}
              className="text-[11px] font-medium text-[#1D4ED8] hover:underline whitespace-nowrap shrink-0"
            >
              Save Current
            </button>
          </div>
          {presets.length === 0 ? (
            <p className="px-2.5 py-1.5 text-[12px] text-slate-500 leading-relaxed">
              No saved presets yet. Save a configuration to compare across datasets.
            </p>
          ) : (
            presets.map((preset) => (
              <div
                key={preset.id}
                className="group flex items-center justify-between rounded-md px-2.5 py-1.5 text-[13px] text-slate-700 hover:bg-slate-50"
              >
                <button
                  type="button"
                  onClick={() => {
                    onLoadPreset(preset);
                    onCloseMobile();
                  }}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                >
                  <Bookmark className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span className="truncate">{preset.name}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onDeletePreset(preset.id)}
                  aria-label={`Delete preset '${preset.name}'`}
                  className="ml-1 rounded p-1 text-slate-400 opacity-70 hover:bg-slate-200/70 hover:text-red-600 hover:opacity-100"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Subtle spec footer */}
      <div className="border-t border-slate-200 px-5 py-3 text-[12px] text-slate-500">
        STR2 container · Client-side codec
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop rail */}
      <aside className="hidden lg:block lg:w-[248px] lg:shrink-0 lg:sticky lg:top-0 lg:h-screen">
        {content}
      </aside>

      {/* Mobile drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div
            className="absolute inset-0 bg-slate-900/35 backdrop-blur-[1px]"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside className="relative z-10 h-full w-[264px] max-w-[82vw] shadow-xl">
            {content}
          </aside>
        </div>
      )}
    </>
  );
}
