# Changelog

## Unreleased

First version of the Zig package (`zig-lib@0.1.0` when released), in development.

- Transliteration between every script of Lipi Lekhika (`transliterate`, `Transliterator`), custom options, and realtime typing (`TypingContext`, `emulateTyping`), tested on the full shared `test_data` corpus
- Script data read in place from the embedded `lipi_data.bin` (zero heap allocations)
- WebAssembly build (`zig build wasm`) with a 3 KB JS loader
- Memory-safety suite (hardened `DebugAllocator`, OOM injection, concurrency) and fuzzing in CI
- Installable with `zig fetch` from the GitHub release tarball (`release_zig.yml`)
