# Changelog

## Unreleased

First version of the Zig package (`zig-lib@0.1.0` when released), in development.

- Transliteration between every script of Lipi Lekhika (`transliterate`, `Transliterator`), custom options, and realtime typing (`TypingContext`, `emulateTyping`), tested on the full shared `test_data` corpus
- The engine, script data (`script_data.txt`, 15 KB) and fixes of `rust-lib@2.0.0`, and faster: 4.9 ms for the whole corpus and 30 ns per typed key
- UTF-16 without a conversion: `transliterateUtf16`, `TransliteratorUtf16`, `TypingContext.takeKeyInputCharUtf16`
- Script data decoded per script into static storage on its first use (zero heap allocations)
- WebAssembly build (`zig build wasm`, 48 KB) with a 3 KB JS loader
- Memory-safety suite (hardened `DebugAllocator`, OOM injection, concurrency) and fuzzing in CI
- Installable with `zig fetch` from the GitHub release tarball (`release_zig.yml`)
