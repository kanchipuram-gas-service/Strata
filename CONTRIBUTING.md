# Contributing to Strata

Thank you for contributing to Strata (`STR2`). Every contribution—bug reports, performance improvements, encoding research, cross-language readers, or documentation—is welcome.

## Local Setup

1. Fork and clone the repository.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Run the verification suite before opening a pull request:
   ```bash
   npm run lint
   npm test
   npm run build
   ```

## Project Layout Guidelines

- **Keep `src/format/` framework-free.** The core codec, encodings, benchmarks, and lakehouse table engine must remain pure TypeScript with zero React or DOM-only dependencies so they run identically in Node.js, browsers, and future standalone packages.
- **No mock metrics.** Benchmark outputs and inspection panels must always reflect real encoded byte buffers and actual encode/decode timings.
- **Lossless round-trips only.** Every new encoding or compression path must preserve exact values (including `null`, `-0`, `NaN`, `Infinity`, and multi-byte UTF-8).

## Wire-Format & Metadata Changes

Changes to the `STR2` binary container layout or the lakehouse `metadata.json` schema affect cross-language interoperability:

1. Open an issue first to discuss the change and backwards compatibility.
2. Update `SPEC.md` and `src/format/specGenerator.ts` in the same pull request.
3. Bump the format version byte (`STRATA_VERSION`) or allocate a new header/chunk flag bit if existing `STR2` readers cannot decode the output.
4. Add unit tests in `src/format/codec.test.ts` covering:
   - Exact round-trip fidelity (edge cases and empty/single-row inputs).
   - Footer CRC32 corruption detection (if footer layout changes).
   - Predicate pushdown equivalence against full scans.
   - Benchmark sanity checks across the built-in datasets.

## Building Readers in Other Languages

If you are implementing a `STR2` reader or writer in Rust, Python, Go, C++, or Java:

- Follow the exact byte layout, LEB128 varint rules, encoding IDs, and footer bitmasks in [`SPEC.md`](SPEC.md).
- Verify both header and trailer ASCII magic (`STR2`) and the IEEE 802.3 CRC32 checksum of the metadata footer.
- Consider contributing your test vectors back to help establish a shared conformance suite.

## Pull Request Checklist

- [ ] `npm run lint` passes with zero errors.
- [ ] `npm test` passes (all unit tests green).
- [ ] `npm run build` completes cleanly.
- [ ] `SPEC.md` updated if any wire bytes, flags, or encoding IDs changed.
- [ ] No secrets, tokens, or local `.env` files committed.

## Licensing

By submitting a contribution to this repository, you agree that your contribution will be licensed under the [Apache License, Version 2.0](LICENSE).
