# Strata (`STR2`)

**A compact, high-speed columnar binary file format and Iceberg-style lakehouse table engine — built in TypeScript with an interactive browser workbench.**

Strata stores tabular data in immutable `.strata` (`STR2`) files with adaptive encodings, zero-sentinel null bitmaps, compact binary footers, and multi-layer predicate pushdown — paired with a zero-rewrite lakehouse table layer supporting field-ID schema evolution, hidden partitioning, ACID snapshots, compaction, and Time Travel.

---

## Key Features

- **Columnar Binary Format (`STR2` v2)** — Footer-last container for single tail-range reads on object storage (S3/GCS), IEEE 802.3 CRC32 footer verification, and zero-copy integrity checks.
- **Adaptive Per-Column Encodings**:
  - **ALP** lossless decimal-delta bit-packing for `float64` (with an exact IEEE 754 exception table covering `-0`, `NaN`, `Infinity`, and high-precision decimals).
  - **Fast int32 Delta + ZigZag** for monotonic timestamps and integer IDs.
  - **Dictionary + BitPack** and **RLE** with cost-based selection.
  - **Byte-Stream Split (BSS)** for high-entropy `float64` columns.
  - **Batched ASCII Prefix-Delta** for high-cardinality strings.
  - Optional **LZ-Fast** block compression (automatically skipped for `alp`, `rle`, plain booleans, and tiny chunks).
- **3-Layer Data Skipping** — Typed min/max zone maps, raw-byte Bloom filters (on unsorted low/medium-cardinality columns), and late materialization.
- **Compact Binary Footer** — LEB128 varint metadata with raw Bloom bytes (no JSON footer, no base64 overhead).
- **Iceberg-Style Lakehouse Table Layer**:
  - Stable integer `fieldId`s for **zero-rewrite schema evolution** (`add`, `rename`, safe `widen`, `drop`).
  - **Hidden partitioning** (`identity`) with manifest-level partition and min/max file pruning.
  - **Immutable ACID snapshots** (`create`, `append`, `delete`, `evolve-schema`, `compact`, `rollback`).
  - **Copy-on-write deletes**, per-partition **file compaction**, **Time Travel** queries, and Iceberg v2–style `metadata.json` export.
- **Interactive Workbench** — Format Studio, Binary Hex Inspector, Query Pushdown debugger, Lakehouse Table explorer, Live Benchmarks (including real lossless Apache Avro, Arrow IPC, and Parquet encoders/decoders), CSV/JSON import, and `.strata` file export.

---

## Benchmark Snapshot

Measured on the built-in **IoT Sensor Telemetry** dataset (6,000 rows, 9 columns, `rowGroupSize = 1500`, `WHERE region = 'eu-west'`, Node.js via `tsx`, 1 warmup pass + 3-iteration average):

| Format | Serialized Size | Write Time | Full Decode | Selective I/O Saved |
| --- | ---: | ---: | ---: | ---: |
| JSON | 1,201,069 B | 16.3 ms | 8.7 ms | 0.0% |
| Apache Arrow IPC (`.arrow`) | 488,710 B | 30.7 ms | 14.1 ms | 0.0% |
| Row Binary | 468,432 B | 32.3 ms | 24.2 ms | 0.0% |
| CSV | 453,182 B | 17.4 ms | 3.3 ms | 0.0% |
| Apache Avro (`.avro`) | 373,002 B | 28.7 ms | 18.0 ms | 0.0% |
| Apache Parquet (`.parquet`) | 97,063 B | 29.3 ms | 7.5 ms | 76.7% |
| **Strata (`STR2`, full)** | **38,214 B** | **18.7 ms** | **2.9 ms** | **78.8%** |

> All formats in the benchmark suite are encoded and decoded losslessly in pure TypeScript for an apples-to-apples comparison in the same runtime. Actual ratios vary by data cardinality, null density, and sort order. Run the **Benchmarks** view in the app to measure your own CSV/JSON files live.

---

## Quick Start

```bash
npm install
npm run dev
```

Open `http://localhost:3000` in your browser.

### Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Start the interactive Vite workbench on port 3000 |
| `npm run build` | Build the production bundle to `dist/` |
| `npm run lint` | Type-check with `tsc --noEmit` |
| `npm test` | Run all pure-codec & lakehouse unit tests (`node:test` via `tsx`) |

---

## Repository Structure

```text
├── SPEC.md                 # Formal STR2 binary wire format & table metadata spec
├── LICENSE                 # Apache License 2.0
├── CONTRIBUTING.md         # Contributor guide & wire-format change policy
├── .github/workflows/ci.yml# CI pipeline (type-check, unit tests, production build)
└── src/
    ├── format/             # Pure TypeScript codec & lakehouse engine (zero React deps)
    │   ├── primitives.ts   # LEB128 varints, ZigZag, bit-packing, CRC32, Bloom, LZ-Fast
    │   ├── encodings.ts    # ALP, Delta, Dictionary, RLE, BSS, Prefix-Delta, null bitmaps
    │   ├── strata.ts       # STR2 container encoder/decoder, binary footer, pushdown query
    │   ├── tableFormat.ts  # Iceberg-style schemas, manifests, snapshots, compaction, time travel
    │   ├── competitors.ts  # Reference Avro, Arrow IPC, and Parquet codecs for benchmarking
    │   ├── benchmarks.ts   # Multi-iteration benchmark runner
    │   ├── datasets.ts     # Built-in dataset generators & CSV/JSON importer
    │   ├── specGenerator.ts# Dynamic Markdown spec & TS/Python/Rust starter readers
    │   └── codec.test.ts   # Round-trip, corruption, pushdown, benchmark, and lakehouse tests
    └── components/         # Interactive workbench views (React + Tailwind CSS)
```

---

## Roadmap

- Extract `src/format/` into a standalone zero-dependency npm package (`@strata-format/core`).
- Publish golden `.strata` conformance fixtures for cross-language readers (**Rust**, **Python**, **Go**, **DuckDB**).
- Add zstd / LZ4 optional compression codec flags alongside `lz-fast`.
- Add partitioned transform specs (`bucket`, `truncate`, `year`/`month`/`day`).
- Support streaming row-group reads via HTTP `Range` requests.

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
