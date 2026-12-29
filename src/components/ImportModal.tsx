import React, { useEffect, useRef, useState } from 'react';
import { Upload, X } from 'lucide-react';
import { parseCustomDataset } from '../format/datasets';
import type { Dataset } from '../format/types';

interface ImportModalProps {
  open: boolean;
  onClose: () => void;
  onImport: (dataset: Dataset) => void;
}

const SAMPLE_CSV = `event_ts,service,region,latency_ms,status_code,ok
1735689600100,auth-api,us-east,14.2,200,true
1735689600250,auth-api,us-east,15.8,200,true
1735689600400,billing-api,eu-west,42.1,200,true
1735689600550,billing-api,eu-west,312.6,503,false
1735689600700,search-api,ap-south,28.4,200,true
1735689600850,search-api,ap-south,25.9,200,true`;

export function ImportModal({ open, onClose, onImport }: ImportModalProps) {
  const [name, setName] = useState('Custom Dataset');
  const [rawText, setRawText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      setError(null);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      setRawText(text);
      setName(file.name.replace(/\.(csv|json|ndjson|txt)$/i, '') || 'Imported Dataset');
      setError(null);
    } catch {
      setError('Could not read the selected file.');
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const ds = parseCustomDataset(rawText, name.trim() || 'Imported Dataset');
      setError(null);
      onImport(ds);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to parse input data.');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="import-modal-title"
    >
      <div className="w-full max-w-xl rounded-lg border border-slate-200 bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <h2 id="import-modal-title" className="text-base font-semibold text-slate-900">
            Import CSV or JSON Data
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close import dialog"
            className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-5">
          <div>
            <label htmlFor="import-dataset-name" className="block text-[13px] font-medium text-slate-700">
              Dataset Name
            </label>
            <input
              id="import-dataset-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Service Latency Logs"
              className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-[#1D4ED8] focus:outline-none"
            />
          </div>

          <div>
            <div className="flex items-center justify-between">
              <label htmlFor="import-raw-text" className="block text-[13px] font-medium text-slate-700">
                CSV Rows or JSON Array
              </label>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => {
                    setRawText(SAMPLE_CSV);
                    setError(null);
                  }}
                  className="text-[12px] font-medium text-[#1D4ED8] hover:underline"
                >
                  Insert sample CSV
                </button>
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  className="inline-flex items-center gap-1 text-[12px] font-medium text-slate-600 hover:text-slate-900"
                >
                  <Upload className="h-3.5 w-3.5" />
                  Choose file
                </button>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".csv,.json,.txt"
                  onChange={handleFile}
                  className="sr-only"
                />
              </div>
            </div>
            <textarea
              id="import-raw-text"
              rows={8}
              value={rawText}
              onChange={(e) => {
                setRawText(e.target.value);
                if (error) setError(null);
              }}
              placeholder="Paste CSV (header + rows) or a JSON array of objects..."
              className="mt-1.5 w-full rounded-md border border-slate-300 bg-slate-50/70 px-3 py-2 font-mono text-[12px] leading-relaxed text-slate-900 focus:border-[#1D4ED8] focus:bg-white focus:outline-none"
            />
          </div>

          {error && (
            <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-700">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2.5 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-slate-200 bg-white px-4 py-2 text-[13px] font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="rounded-md bg-[#1D4ED8] px-4 py-2 text-[13px] font-medium text-white hover:bg-[#1E40AF]"
            >
              Load & Encode
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
