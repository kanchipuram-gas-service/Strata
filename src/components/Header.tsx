import { Download, Menu, Upload } from 'lucide-react';
import type { WorkbenchView } from './Sidebar';

interface HeaderProps {
  activeView: WorkbenchView;
  datasetName: string;
  onOpenMobileNav: () => void;
  onOpenImport: () => void;
  onDownloadStrata: () => void;
  canDownload: boolean;
}

const VIEW_TITLES: Record<WorkbenchView, string> = {
  studio: 'Format Studio',
  inspector: 'Binary Inspector',
  query: 'Query Pushdown',
  lakehouse: 'Lakehouse Table',
  benchmarks: 'Benchmarks',
  spec: 'Format Spec',
};

export function Header({
  activeView,
  datasetName,
  onOpenMobileNav,
  onOpenImport,
  onDownloadStrata,
  canDownload,
}: HeaderProps) {
  return (
    <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-4 border-b border-slate-200 bg-white/95 px-4 backdrop-blur-sm sm:px-6">
      <div className="flex min-w-0 items-center gap-3">
        <button
          type="button"
          onClick={onOpenMobileNav}
          aria-label="Open navigation menu"
          className="rounded-md p-2 text-slate-600 hover:bg-slate-100 hover:text-slate-900 lg:hidden"
        >
          <Menu className="h-4 w-4" />
        </button>

        <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-2 text-sm">
          <span className="hidden text-slate-500 sm:inline whitespace-nowrap shrink-0">
            {datasetName}
          </span>
          <span className="hidden text-slate-300 sm:inline" aria-hidden="true">
            /
          </span>
          <h1 className="truncate font-semibold text-slate-900 whitespace-nowrap">
            {VIEW_TITLES[activeView]}
          </h1>
        </nav>
      </div>

      <div className="flex items-center gap-2.5 shrink-0">
        <button
          type="button"
          onClick={onOpenImport}
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-[13px] font-medium text-slate-700 transition-colors hover:bg-slate-50 hover:text-slate-900 whitespace-nowrap shrink-0"
        >
          <Upload className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Import Data</span>
          <span className="sm:hidden">Import</span>
        </button>
        <button
          type="button"
          onClick={onDownloadStrata}
          disabled={!canDownload}
          className="inline-flex items-center gap-1.5 rounded-md bg-[#1D4ED8] px-3 py-1.5 text-[13px] font-medium text-white transition-colors hover:bg-[#1E40AF] disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0 sm:px-3.5"
        >
          <Download className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Download .strata</span>
          <span className="sm:hidden">.strata</span>
        </button>
      </div>
    </header>
  );
}
