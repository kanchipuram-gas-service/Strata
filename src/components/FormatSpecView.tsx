import { useMemo, useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import {
  generateMarkdownSpec,
  generateReaderSnippet,
} from '../format/specGenerator';
import type { EncodedStrataFile, StrataWriteOptions } from '../format/types';

interface FormatSpecViewProps {
  encoded: EncodedStrataFile;
  options: StrataWriteOptions;
}

const SPEC_LAYOUT_ROWS = [
  { range: '0 .. 4', field: 'Header Magic', encoding: 'ASCII "STR2"', purpose: 'Immediate signature verification' },
  { range: '4', field: 'Format Version', encoding: 'uint8', purpose: 'Container schema version (2)' },
  { range: '5', field: 'Flags', encoding: 'uint8 bitmask', purpose: 'bit0=CRC32, bit1=Bloom, bit2=ZoneMap, bit3=Compact Binary Footer' },
  { range: '6 .. footerOffset', field: 'Row Groups', encoding: 'Columnar pages', purpose: 'ALP float64, fast int32 Delta, Dict+BP, RLE, batched ASCII Prefix-Delta' },
  { range: 'footerOffset .. end-12', field: 'Metadata Footer', encoding: 'Compact Binary', purpose: 'Varint schema, chunk offsets, typed min/max zone maps, raw Bloom bytes' },
  { range: 'end-12 .. end-8', field: 'Footer Length', encoding: 'uint32 LE', purpose: 'Enables single tail Range request on object storage' },
  { range: 'end-8 .. end-4', field: 'Footer CRC32', encoding: 'uint32 LE', purpose: 'IEEE 802.3 checksum guarding metadata integrity' },
  { range: 'end-4 .. end', field: 'Trailer Magic', encoding: 'ASCII "STR2"', purpose: 'Confirms complete, non-truncated write' },
];

export function FormatSpecView({ encoded, options }: FormatSpecViewProps) {
  const [lang, setLang] = useState<'typescript' | 'python' | 'rust'>('typescript');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const snippet = useMemo(() => generateReaderSnippet(lang, encoded), [lang, encoded]);
  const markdownSpec = useMemo(
    () => generateMarkdownSpec(encoded, options),
    [encoded, options]
  );

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      setCopiedKey(null);
    }
  };

  const downloadMarkdown = () => {
    const blob = new Blob([markdownSpec], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'strata-format-spec.md';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-slate-900">
            Strata Binary Format Specification
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            Wire layout, encoding rules, and starter reader code generated directly from your active schema and configuration.
          </p>
        </div>

        <button
          type="button"
          onClick={downloadMarkdown}
          className="inline-flex items-center gap-1.5 self-start rounded-md border border-slate-200 bg-white px-3.5 py-1.5 text-[13px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
        >
          <Download className="h-3.5 w-3.5" />
          Export Spec (.md)
        </button>
      </div>

      {/* Wire Format Table */}
      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="border-b border-slate-200 px-5 py-3.5">
          <h3 className="text-[14px] font-semibold text-slate-900">
            Container Byte Layout (STR2)
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[13px]">
            <thead className="border-b border-slate-200 bg-slate-50 text-[12px] font-medium text-slate-600">
              <tr>
                <th className="py-2.5 pl-5 pr-3">Byte Range</th>
                <th className="px-3 py-2.5">Field</th>
                <th className="px-3 py-2.5">Representation</th>
                <th className="pl-3 pr-5 py-2.5">Purpose</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {SPEC_LAYOUT_ROWS.map((row) => (
                <tr key={row.range} className="hover:bg-slate-50/70">
                  <td className="py-2.5 pl-5 pr-3 font-mono text-[12px] text-[#1D4ED8] whitespace-nowrap">
                    {row.range}
                  </td>
                  <td className="px-3 py-2.5 font-medium text-slate-900 whitespace-nowrap">
                    {row.field}
                  </td>
                  <td className="px-3 py-2.5 font-mono text-[12px] text-slate-600 whitespace-nowrap">
                    {row.encoding}
                  </td>
                  <td className="pl-3 pr-5 py-2.5 text-slate-600">
                    {row.purpose}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Starter Reader Code */}
      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3">
          <div className="flex items-center gap-3">
            <h3 className="text-[14px] font-semibold text-slate-900">
              Starter Reader Code
            </h3>
            <div className="inline-flex items-center gap-1 rounded-md bg-slate-100 p-0.5" role="tablist" aria-label="Reader code language">
              {(['typescript', 'python', 'rust'] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  role="tab"
                  aria-selected={lang === item}
                  onClick={() => setLang(item)}
                  className={`rounded px-2.5 py-1 text-[12px] font-medium capitalize transition-colors whitespace-nowrap shrink-0 ${
                    lang === item
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {item === 'typescript' ? 'TypeScript' : item === 'python' ? 'Python' : 'Rust'}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            onClick={() => copyText('snippet', snippet)}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[12px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            {copiedKey === 'snippet' ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-600" />
                Copied
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                Copy Code
              </>
            )}
          </button>
        </div>
        <pre className="overflow-x-auto bg-[#0F172A] p-5 font-mono text-[12px] leading-relaxed text-slate-100">
          <code>{snippet}</code>
        </pre>
      </section>

      {/* Markdown Spec Preview */}
      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3">
          <h3 className="text-[14px] font-semibold text-slate-900">
            Generated Specification Document
          </h3>
          <button
            type="button"
            onClick={() => copyText('md', markdownSpec)}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[12px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            {copiedKey === 'md' ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-600" />
                Copied
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                Copy Markdown
              </>
            )}
          </button>
        </div>
        <pre className="max-h-[340px] overflow-auto p-5 font-mono text-[12px] leading-relaxed text-slate-700 whitespace-pre-wrap">
          {markdownSpec}
        </pre>
      </section>
    </div>
  );
}
