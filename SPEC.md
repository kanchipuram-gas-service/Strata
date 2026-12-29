# Strata Binary Columnar Format Specification (`STR2`, v2)

This document defines the exact wire layout of `.strata` (`STR2`) files and the accompanying Iceberg-style lakehouse `metadata.json` (v2) manifest format implemented in `src/format/`.

All multi-byte fixed integers and IEEE 754 floats are **little-endian (`LE`)**. Variable-length unsigned integers (`varuint`) use **unsigned LEB128** (7 payload bits per byte, MSB continuation bit). Signed integers use **ZigZag** mapping (`(n << 1) ^ (n >> 31)` for int32, `(n << 1n) ^ (n >> 63n)` for BigInt) encoded as `varuint`.

---

## 1. Container File Layout

| Byte Range | Field | Type | Description |
| --- | --- | --- | --- |
| `0..4` | Header Magic | ASCII `"STR2"` (`0x53 0x54 0x52 0x32`) | Identifies a Strata v2 container |
| `4` | Format Version | `uint8` | Currently `2` |
| `5` | Header Flags | `uint8` bitmask | Container feature flags (see below) |
| `6..footerOffset` | Row Groups | Sequence of column chunks | Contiguous encoded column payloads |
| `footerOffset..end-12` | Metadata Footer | Compact Binary | Schema, row-group index, typed zone maps, raw Bloom filters |
| `end-12..end-8` | Footer Length | `uint32 LE` | Byte length of Metadata Footer |
| `end-8..end-4` | Footer CRC32 | `uint32 LE` | IEEE 802.3 CRC32 over `footerOffset..end-12` |
| `end-4..end` | Trailer Magic | ASCII `"STR2"` (`0x53 0x54 0x52 0x32`) | Confirms complete write |

### Header Flags (`byte 5`)

| Bit | Mask | Meaning |
| --- | --- | --- |
| 0 | `0x01` | Per-chunk IEEE 802.3 CRC32 checksums recorded |
| 1 | `0x02` | Bloom filters enabled |
| 2 | `0x04` | Min/Max zone maps enabled |
| 3 | `0x08` | Compact Binary Footer (`STR2`) |

### Tail-Range Reading

Readers can open a `.strata` file on S3/GCS with two tiny reads:

1. Read the last **12 bytes** (`end-12..end`) to obtain `footerLen`, `expectedCrc`, and confirm trailer `"STR2"`.
2. Read `footerLen` bytes immediately preceding the trailer (`end-12-footerLen..end-12`), verify IEEE 802.3 CRC32, and decode the binary footer.

---

## 2. Type Codes

| Code | Type | Footer Scalar Encoding |
| ---: | --- | --- |
| `0` | `int64` | `varint` (ZigZag BigInt) |
| `1` | `float64` | `float64 LE` (8 bytes) |
| `2` | `string` | `varuint` byte length + UTF-8 bytes |
| `3` | `boolean` | `uint8` (`0` = false, `1` = true) |
| `4` | `timestamp` | `varint` (ZigZag BigInt, epoch ms) |

In the footer schema section, bit 7 (`0x80`) of the column type byte indicates `nullable = true`; bits `0..6` hold the type code above.

---

## 3. Encoding Codes

| Code | Name | Supported Types | Summary |
| ---: | --- | --- | --- |
| `0` | `plain` | All | Fixed-width LE scalars, bit-packed booleans, or length-prefixed UTF-8 strings |
| `1` | `dictionary` | `int64`, `float64`, `string`, `timestamp` | Deduplicated dictionary table + bit-packed integer indices |
| `2` | `delta` | `int64`, `timestamp` | First value + ZigZag delta stream (fast int32 path when deltas fit) |
| `3` | `rle` | All | Run-length `(value, runLength)` pairs |
| `4` | `bss` | `float64` | Byte-Stream Split (transposes 8 IEEE 754 byte lanes for compression) |
| `5` | `prefix` | `string` | Incremental prefix-length + suffix UTF-8 bytes (batched ASCII decode path) |
| `6` | `alp` | `float64` | Adaptive Lossless floating-Point decimal scaling + delta bit-packing + exact IEEE 754 exception table |

---

## 4. Column Chunk Layout

Each chunk starts at `chunk.byteOffset` (from the footer) with total length `chunk.storedBytes`:

1. **Optional Validity Bitmap** (present only when `hasNullBitmap` bit `0x20` is set in footer `encByte`):
   - `ceil(rowCount / 8)` bytes, LSB-first (`1` = valid non-null, `0` = null).
   - Completely omitted when `nullCount == 0`.
2. **Column Payload** (`storedBytes - bitmapBytes` bytes):
   - If compression bit (`0x10`) is set: LZ-Fast compressed payload containing the raw encoded bytes.
   - Otherwise: raw encoded column bytes directly.
   - `STR2` automatically skips LZ-Fast on `alp`, `rle`, `plain` booleans, and payloads smaller than 128 bytes.

---

## 5. Compact Binary Footer Layout

All fields appear strictly in order:

```text
version             : varuint
totalRows           : varuint
rowGroupSize        : varuint
compression         : uint8        (0 = none, 1 = lz-fast)
footerFlags         : uint8        (bit0 = enableZoneMaps, bit1 = enableBloomFilters)
createdAtMs         : float64 LE

schemaCount         : varuint
schema[schemaCount] :
  name              : string       (varuint byteLen + UTF-8)
  typeAndNull       : uint8        (low 7 bits = type code, bit 7 = nullable)

rowGroupCount       : varuint
rowGroups[rowGroupCount] :
  rowOffset         : varuint
  rowCount          : varuint
  byteOffset        : varuint
  byteLength        : varuint
  chunkCount        : varuint
  chunks[chunkCount] :
    columnIndex     : varuint
    encByte         : uint8
      bits 0..3     : encoding code (0..6)
      bit 4 (0x10)  : compression == 'lz-fast'
      bit 5 (0x20)  : hasNullBitmap
      bit 6 (0x40)  : hasZoneMap (min + max present)
      bit 7 (0x80)  : hasBloomFilter
    byteOffset      : varuint
    storedBytes     : varuint
    encodedBytes    : varuint
    rawEstimateBytes: varuint
    [if hasNullBitmap]
      bitmapBytes   : varuint
      nullCount     : varuint
    distinctCount   : varuint
    crc32           : uint32 LE    (IEEE 802.3 over chunk bytes)
    [if hasZoneMap]
      min           : footer scalar (typed by column)
      max           : footer scalar (typed by column)
    [if hasBloomFilter]
      bitCount      : varuint
      hashCount     : uint8
      byteLen       : varuint
      bits          : byte[byteLen] (raw Bloom bitset, no base64)
```

---

## 6. Lakehouse Table Metadata (`metadata.json`, v2)

Strata tables layer an Iceberg-inspired immutable snapshot catalog on top of immutable `.strata` (`STR2`) files:

| Field | Description |
| --- | --- |
| `format-version` | `2` |
| `table-uuid` | Unique table identifier |
| `data-file-format` | `"STR2"` |
| `current-snapshot-id` | Active head snapshot ID (e.g., `"s4"`) |
| `current-schema-id` | Active logical schema version |
| `next-field-id` | Monotonic integer assigned to newly added columns |
| `partition-spec` | Array of `{ source-id, name, transform: "identity" }` |
| `schemas` | Versioned list of schemas; each field keeps a permanent integer `id` and optional lineage (`previous-names`, `widened-from`, `added-in-schema`) |
| `snapshots` | Immutable snapshot history (`create`, `append`, `delete`, `evolve-schema`, `compact`, `rollback`) referencing active `.strata` files with partition values and field-ID min/max bounds |

### Schema Reconciliation Rules

When reading an older `.strata` file under a newer table schema:

1. Columns match strictly by permanent integer `fieldId` (never by column name or position), so renames require **zero file rewrites**.
2. Fields missing from an older file read as `null`; predicates excluding `null` prune the file immediately at the manifest layer.
3. Safe type widenings (`int64 → float64 | string`, `float64 → string`, `boolean → string`, `timestamp → string`) convert on read. Bounds pruning runs only when the physical and logical column types match.
4. Dropped columns are hidden from the new schema version but remain queryable when time-traveling to earlier snapshots.

---

## 7. Security & Integrity Considerations

- Readers **must** validate both `"STR2"` magics, verify `footerLen <= fileLength - 18`, and verify the IEEE 802.3 CRC32 before trusting footer offsets or allocating buffers.
- Writers **must** treat committed `.strata` files as immutable; updates, deletes, and compactions write new files and atomically commit a new snapshot entry.
