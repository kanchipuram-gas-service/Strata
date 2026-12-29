import { useMemo, useState } from 'react';
import { formatBytes } from '../format/specGenerator';
import type { BinarySegment, EncodedStrataFile } from '../format/types';

interface BinaryInspectorProps {
  encoded: EncodedStrataFile;
  selectedSegmentId: string;
  onSelectSegment: (id: string) => void;
}

const BYTES_PER_ROW = 16;
const MAX_PREVIEW_BYTES = 512;

function toHex(b: number): string {
  return b.toString(16).toUpperCase().padStart(2, '0');
}

function toAscii(b: number): string {
  return b >= 32 && b <= 126 ? String.fromCharCode(b) : '.';
}

export function BinaryInspector({
  encoded,
  selectedSegmentId,
  onSelectSegment,
}: BinaryInspectorProps) {
  const [rgFilter, setRgFilter] = useState<'all' | string>('all');
  const [hexStartOffset, setHexStartOffset] = useState<number>(0);

  const selectedSegment: BinarySegment = useMemo(() => {
    return (
      encoded.segments.find((s) => s.id === selectedSegmentId) ??
      encoded.segments[0]
    );
  }, [encoded.segments, selectedSegmentId]);

  const filteredSegments = useMemo(() => {
    if (rgFilter === 'all') return encoded.segments;
    return encoded.segments.filter(
      (s) => s.kind !== 'chunk' || String(s.rowGroupIndex) === rgFilter
    );
  }, [encoded.segments, rgFilter]);

  const handleSelect = (seg: BinarySegment) => {
    onSelectSegment(seg.id);
    setHexStartOffset(0);
  };

  const viewLength = Math.min(MAX_PREVIEW_BYTES, Math.max(0, selectedSegment.byteLength - hexStartOffset));
  const sliceStart = selectedSegment.byteOffset + hexStartOffset;
  const slice = encoded.bytes.subarray(sliceStart, sliceStart + viewLength);

  const hexRows = useMemo(() => {
    const rows: { offset: number; hex: string[]; ascii: string }[] = [];
    for (let i = 0; i < slice.length; i += BYTES_PER_ROW) {
      const hex: string[] = [];
      let ascii = '';
      for (let k = 0; k < BYTES_PER_ROW; k++) {
        if (i + k < slice.length) {
          const byte = slice[i + k];
          hex.push(toHex(byte));
          ascii += toAscii(byte);
        } else {
          hex.push('  ');
          ascii += ' ';
        }
      }
      rows.push({
        offset: sliceStart + i,
        hex,
        ascii,
      });
    }
    return rows;
  }, [slice, sliceStart]);

  const footerPreviewJson = useMemo(() => {
    if (selectedSegment.kind !== 'footer') return null;
    const summary = {
      format: encoded.footer.format,
      version: encoded.footer.version,
      totalRows: encoded.footer.totalRows,
      rowGroupSize: encoded.footer.rowGroupSize,
      compression: encoded.footer.compression,
      enableZoneMaps: encoded.footer.enableZoneMaps,
      enableBloomFilters: encoded.footer.enableBloomFilters,
      schema: encoded.footer.schema,
      rowGroupCount: encoded.footer.rowGroups.length,
      sampleRowGroup0: encoded.footer.rowGroups[0]
        ? {
            index: 0,
            rowOffset: encoded.footer.rowGroups[0].rowOffset,
            rowCount: encoded.footer.rowGroups[0].rowCount,
            byteLength: encoded.footer.rowGroups[0].byteLength,
            firstChunk: encoded.footer.rowGroups[0].chunks[0],
          }
        : null,
    };
    return JSON.stringify(
      summary,
      (_key, value) => (value instanceof Uint8Array ? `<Uint8Array ${value.length} bytes>` : value),
      2
    );
  }, [selectedSegment.kind, encoded.footer]);

  const hasMoreBytes = hexStartOffset + MAX_PREVIEW_BYTES < selectedSegment.byteLength;
  const hasPrevBytes = hexStartOffset > 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-slate-900">
            Byte-Level Layout Inspector
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            {formatBytes(encoded.bytes.length)} total
            <span className="mx-2 text-slate-300" aria-hidden="true">·</span>
            {encoded.segments.length} structural segments
            <span className="mx-2 text-slate-300" aria-hidden="true">·</span>
            Magic STR2 · Little-Endian
          </p>
        </div>

        <div className="flex items-center gap-2">
          <label htmlFor="rg-filter" className="text-[12px] font-medium text-slate-600 whitespace-nowrap">
            Filter Row Group
          </label>
          <select
            id="rg-filter"
            value={rgFilter}
            onChange={(e) => setRgFilter(e.target.value)}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-[12px] text-slate-800"
          >
            <option value="all">All ({encoded.footer.rowGroups.length})</option>
            {encoded.footer.rowGroups.map((rg) => (
              <option key={rg.index} value={String(rg.index)}>
                Row Group {rg.index} ({rg.rowCount.toLocaleString()} rows)
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Main split: Segment directory + Hex/Detail Inspector */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Segment list */}
        <section className="lg:col-span-4 rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="border-b border-slate-200 bg-slate-50 px-4 py-2.5 text-[12px] font-medium text-slate-600">
            Container Segments
          </div>
          <div className="max-h-[580px] overflow-y-auto divide-y divide-slate-100">
            {filteredSegments.map((seg) => {
              const active = seg.id === selectedSegment.id;
              return (
                <button
                  key={seg.id}
                  type="button"
                  onClick={() => handleSelect(seg)}
                  className={`flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left transition-colors ${
                    active
                      ? 'bg-[#EFF4FF] text-[#1D4ED8]'
                      : 'text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <div className="min-w-0">
                    <div className={`truncate text-[13px] font-medium ${active ? 'text-[#1D4ED8]' : 'text-slate-900'}`}>
                      {seg.label}
                    </div>
                    <div className="truncate font-mono text-[11px] text-slate-500 tabular-nums">
                      0x{seg.byteOffset.toString(16).padStart(6, '0')} · {seg.sublabel}
                    </div>
                  </div>
                  <span className="font-mono text-[11.5px] text-slate-600 tabular-nums shrink-0">
                    {formatBytes(seg.byteLength)}
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Right detail + hex viewer */}
        <div className="lg:col-span-8 space-y-5">
          {/* Metadata summary */}
          <section className="rounded-lg border border-slate-200 bg-white p-5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  {selectedSegment.label}
                </h3>
                <p className="mt-0.5 text-[13px] text-slate-500">
                  Offset <span className="font-mono text-slate-800">0x{selectedSegment.byteOffset.toString(16).padStart(6, '0')}</span>
                  <span className="mx-2 text-slate-300" aria-hidden="true">·</span>
                  Length <span className="font-mono text-slate-800 tabular-nums">{selectedSegment.byteLength.toLocaleString()} bytes</span>
                  {selectedSegment.crc32 !== undefined && (
                    <>
                      <span className="mx-2 text-slate-300" aria-hidden="true">·</span>
                      CRC32 <span className="font-mono text-slate-800">0x{selectedSegment.crc32.toString(16).toUpperCase().padStart(8, '0')}</span>
                    </>
                  )}
                </p>
              </div>
              <span className="text-[12px] font-medium text-slate-500">
                {selectedSegment.kind === 'chunk' ? 'Column Chunk Page' : selectedSegment.sublabel}
              </span>
            </div>

            {selectedSegment.chunk && (
              <dl className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-4 border-t border-slate-100 pt-4 text-[12px]">
                <div>
                  <dt className="text-slate-500">Encoding</dt>
                  <dd className="mt-0.5 font-mono font-medium text-slate-900">
                    {selectedSegment.chunk.encoding}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Compression</dt>
                  <dd className="mt-0.5 font-mono font-medium text-slate-900">
                    {selectedSegment.chunk.compression}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Distinct / Nulls</dt>
                  <dd className="mt-0.5 font-mono font-medium text-slate-900 tabular-nums">
                    {selectedSegment.chunk.distinctCount.toLocaleString()} / {selectedSegment.chunk.nullCount.toLocaleString()}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Validity Bitmap</dt>
                  <dd className="mt-0.5 font-mono font-medium text-slate-900 tabular-nums">
                    {selectedSegment.chunk.hasNullBitmap
                      ? `${selectedSegment.chunk.bitmapBytes} B`
                      : 'omitted (0 nulls)'}
                  </dd>
                </div>
                {selectedSegment.chunk.min !== undefined && (
                  <div className="col-span-2">
                    <dt className="text-slate-500">Zone Map Min</dt>
                    <dd className="mt-0.5 font-mono text-slate-900 truncate">
                      {String(selectedSegment.chunk.min)}
                    </dd>
                  </div>
                )}
                {selectedSegment.chunk.max !== undefined && (
                  <div className="col-span-2">
                    <dt className="text-slate-500">Zone Map Max</dt>
                    <dd className="mt-0.5 font-mono text-slate-900 truncate">
                      {String(selectedSegment.chunk.max)}
                    </dd>
                  </div>
                )}
              </dl>
            )}
          </section>

          {/* Hex & ASCII viewer */}
          <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-2.5">
              <span className="text-[12px] font-medium text-slate-700">
                Raw Hex Dump
                <span className="ml-2 font-mono text-slate-500 tabular-nums">
                  showing {viewLength} of {selectedSegment.byteLength.toLocaleString()} bytes
                </span>
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!hasPrevBytes}
                  onClick={() => setHexStartOffset((o) => Math.max(0, o - MAX_PREVIEW_BYTES))}
                  className="rounded border border-slate-200 bg-white px-2.5 py-1 text-[11.5px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40"
                >
                  Prev 512 B
                </button>
                <button
                  type="button"
                  disabled={!hasMoreBytes}
                  onClick={() => setHexStartOffset((o) => o + MAX_PREVIEW_BYTES)}
                  className="rounded border border-slate-200 bg-white px-2.5 py-1 text-[11.5px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40"
                >
                  Next 512 B
                </button>
              </div>
            </div>

            <div className="overflow-x-auto bg-[#0F172A] px-4 py-4 font-mono text-[12px] leading-6 text-slate-200">
              {hexRows.map((row) => (
                <div key={row.offset} className="flex gap-5 whitespace-pre">
                  <span className="w-[74px] shrink-0 text-slate-500 tabular-nums select-none">
                    0x{row.offset.toString(16).padStart(6, '0')}
                  </span>
                  <span className="w-[392px] shrink-0 text-sky-200">
                    {row.hex.slice(0, 8).join(' ')}  {row.hex.slice(8, 16).join(' ')}
                  </span>
                  <span className="text-slate-400 border-l border-slate-700 pl-4">
                    {row.ascii}
                  </span>
                </div>
              ))}
            </div>
          </section>

          {/* Decoded Header Byte Breakdown */}
          {selectedSegment.kind === 'header' && (() => {
            const flags = encoded.bytes[5] ?? 0;
            return (
              <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
                <div className="border-b border-slate-200 bg-slate-50 px-4 py-2.5 text-[12px] font-medium text-slate-700">
                  Decoded Header Fields (6 bytes)
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-[12.5px]">
                    <thead className="border-b border-slate-200 bg-slate-50/60 text-[11.5px] font-medium text-slate-500">
                      <tr>
                        <th className="py-2 pl-4 pr-3">Offset</th>
                        <th className="px-3 py-2">Field</th>
                        <th className="px-3 py-2">Hex</th>
                        <th className="pl-3 pr-4 py-2">Decoded Value</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      <tr>
                        <td className="py-2 pl-4 pr-3 font-mono text-slate-500">0x00..0x03</td>
                        <td className="px-3 py-2 font-medium text-slate-900">Magic Signature</td>
                        <td className="px-3 py-2 font-mono text-slate-700">53 54 52 32</td>
                        <td className="pl-3 pr-4 font-mono text-slate-800">STR2</td>
                      </tr>
                      <tr>
                        <td className="py-2 pl-4 pr-3 font-mono text-slate-500">0x04</td>
                        <td className="px-3 py-2 font-medium text-slate-900">Format Version</td>
                        <td className="px-3 py-2 font-mono text-slate-700">0x{toHex(encoded.bytes[4] ?? 2)}</td>
                        <td className="pl-3 pr-4 text-slate-700">Version {encoded.bytes[4] ?? 2}</td>
                      </tr>
                      <tr>
                        <td className="py-2 pl-4 pr-3 font-mono text-slate-500">0x05</td>
                        <td className="px-3 py-2 font-medium text-slate-900">Feature Flags</td>
                        <td className="px-3 py-2 font-mono text-slate-700">0x{toHex(flags)}</td>
                        <td className="pl-3 pr-4 text-slate-700">
                          {[
                            (flags & 1) ? 'CRC32' : null,
                            (flags & 2) ? 'Bloom Filters' : null,
                            (flags & 4) ? 'Zone Maps' : null,
                            (flags & 8) ? 'Compact Binary Footer' : null,
                          ].filter(Boolean).join(' · ') || 'None'}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </section>
            );
          })()}

          {/* Decoded Trailer Byte Breakdown */}
          {selectedSegment.kind === 'trailer' && (() => {
            const view = new DataView(
              encoded.bytes.buffer,
              encoded.bytes.byteOffset,
              encoded.bytes.byteLength
            );
            const len = encoded.bytes.length;
            const footerLen = view.getUint32(len - 12, true);
            const footerCrc = view.getUint32(len - 8, true);
            return (
              <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
                <div className="border-b border-slate-200 bg-slate-50 px-4 py-2.5 text-[12px] font-medium text-slate-700">
                  Decoded Trailer Fields (12 bytes)
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-[12.5px]">
                    <thead className="border-b border-slate-200 bg-slate-50/60 text-[11.5px] font-medium text-slate-500">
                      <tr>
                        <th className="py-2 pl-4 pr-3">Position</th>
                        <th className="px-3 py-2">Field</th>
                        <th className="px-3 py-2">Type</th>
                        <th className="pl-3 pr-4 py-2">Decoded Value</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      <tr>
                        <td className="py-2 pl-4 pr-3 font-mono text-slate-500">end-12..end-8</td>
                        <td className="px-3 py-2 font-medium text-slate-900">Footer Byte Length</td>
                        <td className="px-3 py-2 font-mono text-slate-600">uint32 LE</td>
                        <td className="pl-3 pr-4 font-mono text-slate-800 tabular-nums">{footerLen.toLocaleString()} bytes</td>
                      </tr>
                      <tr>
                        <td className="py-2 pl-4 pr-3 font-mono text-slate-500">end-8..end-4</td>
                        <td className="px-3 py-2 font-medium text-slate-900">Footer CRC32</td>
                        <td className="px-3 py-2 font-mono text-slate-600">uint32 LE</td>
                        <td className="pl-3 pr-4 font-mono text-slate-800">0x{footerCrc.toString(16).toUpperCase().padStart(8, '0')}</td>
                      </tr>
                      <tr>
                        <td className="py-2 pl-4 pr-3 font-mono text-slate-500">end-4..end</td>
                        <td className="px-3 py-2 font-medium text-slate-900">Trailer Magic</td>
                        <td className="px-3 py-2 font-mono text-slate-600">ASCII[4]</td>
                        <td className="pl-3 pr-4 font-mono text-slate-800">STR2</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </section>
            );
          })()}

          {/* Decoded Footer Preview */}
          {footerPreviewJson && (
            <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
              <div className="border-b border-slate-200 bg-slate-50 px-4 py-2.5 text-[12px] font-medium text-slate-700">
                Decoded Binary Footer Metadata (Preview)
              </div>
              <pre className="max-h-[300px] overflow-auto p-4 font-mono text-[12px] leading-relaxed text-slate-800">
                {footerPreviewJson}
              </pre>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
