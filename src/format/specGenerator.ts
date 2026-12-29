/**
 * Formal Markdown specification and starter code generators tailored to the
 * active dataset schema and Strata write configuration.
 */

import type { EncodedStrataFile, StrataWriteOptions } from './types';

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function generateMarkdownSpec(encoded: EncodedStrataFile, options: StrataWriteOptions): string {
  const { footer } = encoded;
  const lines: string[] = [
    `# Strata Binary Columnar Format Specification (STR2)`,
    ``,
    `High-efficiency footer-last columnar binary format designed to cut serialized footprint and read/write latency below Apache Parquet and Apache Avro via ALP lossless float64 encoding, fast int32 Delta-ZigZag, batched ASCII Prefix-Delta strings, and a compact binary footer.`,
    ``,
    `## File Layout`,
    ``,
    `| Byte Range | Field | Encoding | Purpose |`,
    `| --- | --- | --- | --- |`,
    `| \`0..4\` | Header Magic | ASCII \`"STR2"\` | Fast format signature check |`,
    `| \`4\` | Version | \`uint8\` | Format version (\`2\`) |`,
    `| \`5\` | Flags | \`uint8\` bitmask | bit0=CRC32, bit1=Bloom, bit2=ZoneMap, bit3=Compact Binary Footer |`,
    `| \`6..footerOffset\` | Row Groups | Columnar chunks | Contiguous encoded pages per column |`,
    `| \`footerOffset..end-12\` | Metadata Footer | Compact Binary | Varint schema, offsets, typed min/max, raw Bloom bytes |`,
    `| \`end-12..end-8\` | Footer Length | \`uint32 LE\` | Enables single tail-range read |`,
    `| \`end-8..end-4\` | Footer CRC32 | \`uint32 LE\` | IEEE 802.3 footer integrity check |`,
    `| \`end-4..end\` | Trailer Magic | ASCII \`"STR2"\` | Confirms complete file write |`,
    ``,
    `## Active Container Settings`,
    ``,
    `- **Row group size**: ${options.rowGroupSize.toLocaleString()} rows`,
    `- **Block compression**: \`${options.compression}\``,
    `- **Zone maps (min/max)**: ${options.enableZoneMaps ? 'enabled' : 'disabled'}`,
    `- **Bloom filters**: ${options.enableBloomFilters ? `enabled (${options.bloomBitsPerKey} bits/key)` : 'disabled'}`,
    `- **Total rows**: ${footer.totalRows.toLocaleString()} across ${footer.rowGroups.length} row groups`,
    `- **Encoded file size**: ${formatBytes(encoded.bytes.length)} (${(encoded.jsonBytes / encoded.bytes.length).toFixed(2)}× smaller than JSON)`,
    ``,
    `## Schema & Column Encodings`,
    ``,
    `| Column | Type | Nullable | Active Encoding (RG0) | Compression | Nulls |`,
    `| --- | --- | --- | --- | --- | --- |`,
  ];

  const rg0 = footer.rowGroups[0];
  footer.schema.forEach((col, i) => {
    const ch = rg0?.chunks[i];
    lines.push(
      `| \`${col.name}\` | \`${col.type}\` | ${col.nullable ? 'yes' : 'no'} | \`${ch?.encoding ?? 'auto'}\` | \`${ch?.compression ?? options.compression}\` | ${ch?.nullCount ?? 0} |`
    );
  });

  lines.push(
    ``,
    `## Design Principles for Big Data`,
    ``,
    `1. **Footer-last layout** lets readers open a multi-gigabyte file on S3/GCS with one tail \`Range\` request.`,
    `2. **Zero-sentinel validity bitmaps** pack nullability into 1 bit per row and omit the bitmap completely when \`nullCount == 0\`.`,
    `3. **Adaptive encodings** choose **ALP** lossless decimal-delta bit-packing for float64 (with exact IEEE 754 exception table), Dictionary+BitPack for low-cardinality columns, fast int32 Delta+ZigZag for monotonic timestamps/IDs, RLE for sorted runs, Byte-Stream Split for high-entropy float64, and batched ASCII Prefix-Delta for high-cardinality strings.`,
    `4. **Compact binary footer** stores metadata in LEB128 varints with raw Bloom filter bytes—no JSON serialization, base64 expansion, or footer decompression overhead.`
  );

  return lines.join('\n');
}

export function generateReaderSnippet(
  lang: 'typescript' | 'python' | 'rust',
  encoded: EncodedStrataFile
): string {
  const { footer } = encoded;
  const schemaCols = footer.schema.map((c) => `${c.name}: ${c.type}`).join(', ');
  const firstCols = footer.schema.slice(0, 2).map((c) => `'${c.name}'`).join(', ');

  if (lang === 'typescript') {
    return `import { readFileSync } from 'node:fs';

// Active schema: ${schemaCols}
export function readStrataFooter(filePath: string) {
  const buf = readFileSync(filePath);
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = new TextDecoder().decode(bytes.subarray(0, 4));
  const trailer = new TextDecoder().decode(bytes.subarray(bytes.length - 4));
  if (magic !== 'STR2' || trailer !== 'STR2') {
    throw new Error('Not a valid Strata (STR2) file');
  }

  const flags = bytes[5]; // bit0=crc32, bit1=bloom, bit2=zonemap, bit3=compact binary footer
  const compactBinary = (flags & 0x08) !== 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const footerLen = view.getUint32(bytes.length - 12, true);
  const footerStart = bytes.length - 12 - footerLen;
  const footerBytes = bytes.subarray(footerStart, bytes.length - 12);
  // Decode varint schema, row group offsets, typed min/max zone maps, and raw Bloom bytes
  return { compactBinary, footerBytes };
}

// Column projection example: read only [${firstCols}]
const { footerBytes } = readStrataFooter('dataset.strata');
console.log('Footer bytes:', footerBytes.length);`;
  }

  if (lang === 'python') {
    return `import struct
import zlib

# Active schema: ${schemaCols}
def read_strata_footer_bytes(path: str) -> tuple[bool, bytes]:
    with open(path, "rb") as f:
        header = f.read(6)
        assert header[:4] == b"STR2", "Invalid Strata header magic"
        compact_binary = bool(header[5] & 0x08)
        f.seek(-12, 2)
        footer_len, expected_crc, trailer = struct.unpack("<II4s", f.read(12))
        assert trailer == b"STR2", "Invalid Strata trailer magic"
        f.seek(-(12 + footer_len), 2)
        footer_bytes = f.read(footer_len)
        assert (zlib.crc32(footer_bytes) & 0xFFFFFFFF) == expected_crc, "Footer CRC mismatch"
        return compact_binary, footer_bytes

compact, footer_bytes = read_strata_footer_bytes("dataset.strata")
print(f"STR2 compact={compact} footer_bytes={len(footer_bytes)} project={[${firstCols}]}")`;
  }

  return `use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

// Active schema: ${schemaCols}
pub fn read_strata_footer_bytes(path: &str) -> std::io::Result<(bool, Vec<u8>)> {
    let mut file = File::open(path)?;
    let mut header = [0u8; 6];
    file.read_exact(&mut header)?;
    assert_eq!(&header[0..4], b"STR2", "Invalid Strata header magic");
    let compact_binary = (header[5] & 0x08) != 0;

    file.seek(SeekFrom::End(-12))?;
    let mut trailer = [0u8; 12];
    file.read_exact(&mut trailer)?;
    let footer_len = u32::from_le_bytes(trailer[0..4].try_into().unwrap()) as i64;
    let _expected_crc = u32::from_le_bytes(trailer[4..8].try_into().unwrap());
    assert_eq!(&trailer[8..12], b"STR2", "Invalid Strata trailer magic");

    file.seek(SeekFrom::End(-(12 + footer_len)))?;
    let mut footer = vec![0u8; footer_len as usize];
    file.read_exact(&mut footer)?;
    // Decode LEB128 varint footer containing typed zone maps and raw Bloom bytes
    Ok((compact_binary, footer))
}`;
}
