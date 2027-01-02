# Lipi Lekhika

> A powerful, fast, and open-source transliteration tool for Indian Brahmic scripts

[![Website](https://img.shields.io/badge/Website-lipilekhika.in-blue)](https://lipilekhika.in)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](https://opensource.org/licenses/MIT)
[![GitHub](https://img.shields.io/github/stars/shubhattin/lipilekhika?style=social)](https://github.com/shubhattin/lipilekhika)

## ✨ Features

- 🔄 **Bidirectional Transliteration** - Supports all the modern Indian scripts, along with the standard romanization schemes such as IAST, ITRANS, SLP1 and Harvard-Kyoto ([script guide](https://lipilekhika.in/reference/script_guide/))
- ⚡ **Real-time Typing** - Type in any Indian language using English keyboard with a intuitive map
- 🎯 **Highly Customizable** - Custom Transliteration and Typing Options
- 🚀 **Blazing Fast** - Optimized for performance in Rust, Zig, Go, and JavaScript
- 📚 **Multiple Language Bindings** - Available as packages for JavaScript, Rust, Python, and Go (Zig in development)
- 🌐 **Multi-platform** - Use on multiple devices. Web, Windows, macOS, Linux, Android

## Apps

Get them all from **[lipilekhika.in/download](https://lipilekhika.in/download/)**.

- 🌐 **Web** - Use it in the browser at [lipilekhika.in/app](https://lipilekhika.in/app), nothing to install
- 🪟 **Windows** - MSI installer or portable zip: type in Indian scripts in every app, and convert text
- 🍎 **macOS** - `.dmg` (Apple silicon and Intel, macOS 12+): type in every app, and convert text
- 🤖 **Android** - APK: convert selected text in any app, from Share, or the clipboard
- 🐧 **Linux** - [fcitx5 plugin](./plugins/fcitx5/README.md) for typing, and Lipi Parivartaka for converting text

## 📦 Packages

- **JavaScript/TypeScript** - [`lipilekhika`](https://www.npmjs.com/package/lipilekhika) on NPM · [![npm version](https://img.shields.io/npm/v/lipilekhika.svg)](https://www.npmjs.com/package/lipilekhika) [![npm downloads](https://img.shields.io/npm/dm/lipilekhika.svg)](https://www.npmjs.com/package/lipilekhika) · [Docs](https://lipilekhika.in/getting-started/javascript)

- **Rust** 🦀 - [`lipilekhika`](https://crates.io/crates/lipilekhika) on Crates.io · [![crates.io](https://img.shields.io/crates/v/lipilekhika.svg)](https://crates.io/crates/lipilekhika) [![crates.io](https://img.shields.io/crates/d/lipilekhika.svg)](https://crates.io/crates/lipilekhika) · [Docs](https://lipilekhika.in/getting-started/rust)

- **Python** 🐍 - [`lipilekhika`](https://pypi.org/project/lipilekhika/) on PyPI · [![PyPI version](https://img.shields.io/pypi/v/lipilekhika.svg)](https://pypi.org/project/lipilekhika/) [![PyPI downloads](https://img.shields.io/pypi/dm/lipilekhika.svg)](https://pypi.org/project/lipilekhika/) · [Docs](https://lipilekhika.in/getting-started/python)

- **WebAssembly** : Rust-powered [WebAssembly module](https://lipilekhika.in/getting-started/wasm)

- **Go** - [`github.com/shubhattin/lipilekhika/packages/go/lipilekhika`](https://pkg.go.dev/github.com/shubhattin/lipilekhika/packages/go/lipilekhika) · [Package README](./packages/go/lipilekhika/README.md) · [Docs](https://lipilekhika.in/getting-started/go)

- **Zig** ⚡ _(in development)_ - installed with `zig fetch` straight from the [GitHub releases](https://github.com/shubhattin/lipilekhika/releases) (no registry needed) · [Package README](./packages/zig/README.md)

  ```sh
  zig fetch --save=lipilekhika https://github.com/shubhattin/lipilekhika/releases/download/zig-lib%40v<version>/lipilekhika-zig-v<version>.tar.gz
  ```

## 🚀 Quick Start

**Web App**: [lipilekhika.in/app](https://lipilekhika.in/app) - Try it instantly in your browser

**Documentation**: [lipilekhika.in](https://lipilekhika.in/getting-started/introduction/) - Comprehensive guides and API reference

**Key Resources**:

- [Introduction](https://lipilekhika.in/getting-started/introduction) - Learn the basics
- [JavaScript Guide](https://lipilekhika.in/getting-started/javascript) - Integration guide for JavaScript/TypeScript
- [Python Guide](https://lipilekhika.in/getting-started/python) - Integration guide for Python
- [Supported Scripts](https://lipilekhika.in/reference/supported_scripts) - Full list of scripts
- [Browser Typing Tool](https://lipilekhika.in/getting-started/browser_typing_tool) - Real-time typing setup

## ⚡ Performance

Benchmarks on the shared [`test_data`](./test_data) corpus. **Speed** is how many times faster than pure JavaScript on Node.js (1.00×), higher is better. Multi-thread runs (10 threads) are compared with the same single-thread JavaScript time. See [**Performance & Architecture Notes**](./docs/PERFORMANCE.md) for per-category breakdowns, `p75`/`p99` latencies, memory usage, and optimization history.

`Benchmark machine: Intel Core i5-12450H (12 threads, up to 4.40 GHz)`

**Transliteration** (one pass over 9,778 cases, ~2.41 MB)

| Implementation          | Time (ms) |      Speed |
| ----------------------- | --------: | ---------: |
| **Rust**, multi-thread  |       1.4 | **10.63×** |
| Zig, multi-thread       |       1.5 |     10.14× |
| Go, multi-thread        |       2.6 |      5.73× |
| **Zig**                 |       4.9 |  **3.00×** |
| **Rust**                |       5.2 |  **2.83×** |
| N-API ¹², Node.js       |       7.2 |      2.04× |
| Kotlin ¹, JVM/JNI       |       7.6 |      1.93× |
| Go                      |       8.8 |      1.67× |
| Python ¹²               |       9.0 |      1.64× |
| Dart ¹, FFI             |       9.8 |      1.51× |
| WebAssembly ¹, Node.js  |      10.1 |      1.46× |
| N-API ¹², Bun           |      10.2 |      1.44× |
| WebAssembly ¹, Bun      |      11.5 |      1.28× |
| JavaScript, Bun         |      13.9 |      1.06× |
| **JavaScript**, Node.js |      14.7 |      1.00× |

**Typing** (the 4,010 `Normal` cases, typed key by key)

| Implementation          | Time (ms) |     Speed |
| ----------------------- | --------: | --------: |
| **Zig**                 |      16.4 | **7.55×** |
| **Rust**                |      21.6 | **5.74×** |
| Go                      |      51.3 |     2.41× |
| Kotlin ¹, JVM/JNI       |      81.8 |     1.51× |
| N-API ¹², Node.js       |      86.9 |     1.42× |
| Dart ¹, FFI             |      90.0 |     1.38× |
| Python ¹²               |     117.3 |     1.06× |
| **JavaScript**, Node.js |     123.8 |     1.00× |
| N-API ¹², Bun           |     156.2 |     0.79× |
| JavaScript, Bun         |     157.1 |     0.79× |

Zig: `ReleaseFast`, in development, see [the Zig README](./packages/zig/README.md). ¹ via the Rust core. ² the released binaries are built with LLVM PGO, which makes them another 4–9% faster than the standard release builds measured here (see [docs/PERFORMANCE.md](./docs/PERFORMANCE.md#6-llvm-pgo--what-we-tested-and-skipped)).

Averages of the statistical suites: Rust [criterion](./packages/rust/src/benches/benchmark.rs), Zig [its own](./packages/zig/bench/suite.zig), JS / WASM / N-API [mitata](./packages/js/scripts/bench_suite.mjs) (built package), Go [`testing.B`](./packages/go/lipilekhika/benchmark_test.go), Python [pytest-benchmark](./packages/python/benchmarks/bench_lipilekhika.py), Kotlin [JUnit](./packages/kotlin/lipilekhika/src/test/kotlin/com/shubhattin/lipilekhika/core/Benchmark.kt), Dart [its benchmark script](./packages/dart/lipilekhika/scripts/benchmark.dart). See [Contributing](./CONTRIBUTING.md#benchmarks) for how to run them, and [docs/PERFORMANCE.md](./docs/PERFORMANCE.md) for full details.

## 🤝 Contributing

Contributions are welcome! Help us improve Lipi Lekhika through bug reports, feature requests, or code contributions.

See [CONTRIBUTING.md](CONTRIBUTING.md) for development and testing setup.

**GitHub Repository**: [github.com/shubhattin/lipilekhika](https://github.com/shubhattin/lipilekhika) · **Issues**: [Report here](https://github.com/shubhattin/lipilekhika/issues)

---

## 📚 Legacy

**Old Lipi Lekhika** (archived version):

- [GitHub Archive](https://github.com/shubhattin/old_lipi_lekhika_archive) · [Old Web App](https://lipilekhika.in/old/) · [Windows/Android Binaries](https://github.com/shubhattin/lipilekhika/releases/tag/old)
