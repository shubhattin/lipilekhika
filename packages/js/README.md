# Lipi Lekhika — JavaScript/TypeScript

> A powerful, typesafe transliteration library for Indian Brahmic scripts with real-time typing support

[![npm version](https://img.shields.io/npm/v/lipilekhika.svg)](https://www.npmjs.com/package/lipilekhika)
[![npm downloads](https://img.shields.io/npm/dm/lipilekhika.svg)](https://www.npmjs.com/package/lipilekhika)
[![Tests](https://github.com/shubhattin/lipilekhika/actions/workflows/js_ci.yml/badge.svg)](https://github.com/shubhattin/lipilekhika/actions/workflows/js_ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

📖 **[Documentation](https://lipilekhika.in/getting-started/javascript/)** • 🌐 **[Website](https://lipilekhika.in)** • 📝 **[Changelog](./CHANGELOG.md)**

## ✨ Features

- 🔄 **Bidirectional Transliteration** — Supports all modern Indian scripts alongside standard romanization schemes such as IAST, ITRANS, SLP1, and Harvard-Kyoto ([script guide](https://lipilekhika.in/reference/script_guide/))
- 🛡️ **Full TypeScript Support** — Type-safe script/language names and options
- 📦 **Multiple Module Formats** — Tree-shakable ESM, CommonJS, and UMD builds
- ⚡ **Real-time Typing** — Low-latency typing engine for browser environments
- 🚀 **WASM Support** — Use blazing-fast Rust 🦀 in JS environments
- 🔧 **Native N-API Module** — Near-native Rust performance for Node.js/Bun/Deno
- 🧩 **Effect Integration** — Optional [Effect](https://effect.website) v4 API with typed errors and swappable engine layers (`lipilekhika/effect`)
- 🎯 **Highly Customizable** — Fine-tune transliteration with custom options
- 🌍 **Universal Runtime** — Works in Node.js, browsers, Deno, Bun, and more
- 🪶 **Lightweight & Offline** — ~19 KB gzipped (~17 KB brotli) with all script data built in — no network requests, synchronous API ([sizes](#-bundle-size))

## ⚡ Performance

The pure JS engine transliterates about 130 MB of text per second on Node.js (170 MB/s on Bun), so most apps need nothing else. For more throughput on Node.js use the native [N-API](https://lipilekhika.in/getting-started/javascript/#nodejs-native-module) binding (`transliterate_node`, about 2.5× faster). [WebAssembly](https://lipilekhika.in/getting-started/wasm/) (`transliterate_wasm`) is about 1.8× faster on Node.js and 1.1–1.2× on Bun and in browsers. Both run the Rust engine. [Compare all implementations →](https://github.com/shubhattin/lipilekhika#-performance)

## 📦 Bundle Size

The pure JS engine bundles data for all 24 scripts (and their typing maps) in a compact encoded format, decoded per script on first use. The Rust WASM module is separate and only loaded when you call `transliterate_wasm`.

| What you load                                                                |         Raw |        gzip |      brotli |
| ---------------------------------------------------------------------------- | ----------: | ----------: | ----------: |
| UMD build (`dist/lipilekhika.umd.js`, transliteration + typing, all scripts) |     49.9 KB |     19.4 KB |     16.9 KB |
| `lipilekhika` (ESM, `transliterate`; excludes the WASM module)               |     54.7 KB |     19.1 KB |     16.2 KB |
| `lipilekhika/typing` (ESM, typing + transliteration engine)                  |     60.4 KB |     21.2 KB |     17.9 KB |
| `lipilekhika/wasm` in the browser: JS glue                                   |     14.2 KB |      4.9 KB |      4.4 KB |
| + `lipilekhika.wasm` (Rust engine with all script data)                      |     70.0 KB |     32.4 KB |     27.6 KB |
| **`lipilekhika/wasm` total**                                                 | **84.2 KB** | **37.3 KB** | **32.0 KB** |

The ESM sizes include their static imports; an app that imports both `lipilekhika` and `lipilekhika/typing` loads the shared engine once. Measured on the built package (gzip level 9, brotli quality 11).

## 📥 Installation

```bash
npm install lipilekhika
```

<details>
<summary>Other package managers</summary>

```bash
pnpm add lipilekhika
bun add lipilekhika
yarn add lipilekhika
```

</details>

## 🚀 Quick Start

### Basic Transliteration

```typescript
import { transliterate } from 'lipilekhika';

// Transliterate from Normal script to Devanagari (synchronous)
const result = transliterate('na jAyatE mriyatE vA', 'Normal', 'Devanagari');
console.log(result); // न जायते म्रियते वा
```

All script data is bundled with the package, so `transliterate` and the typing API run synchronously with no network requests (each script's data is decoded lazily on first use). Upgrading from 1.x? See [Migrating to 2.0](#-migrating-to-20).

### With Custom Options

```typescript
import { transliterate } from 'lipilekhika';

const result = transliterate('गङ्गा', 'Devanagari', 'Gujarati', {
  'brahmic_to_brahmic:replace_pancham_varga_varna_with_anusvAra': true
});
console.log(result); // ગંગા (instead of ગઙ્ગા)
```

📖 See all [Custom Transliteration Options](https://lipilekhika.in/reference/custom_trans_options/)

## 📚 Core API

### Functions

<details open>
<summary><strong><code>transliterate(text, from, to, options?)</code></strong> — Transliterate text between scripts</summary>

**Parameters:**

- `text: string | string[]` — Text to transliterate (see `TransliterateInput`)
- `from: ScriptLangType` — Source script/language
- `to: ScriptLangType` — Target script/language
- `options?: TransliterationOptions` — Custom transliteration options

**Returns:** `TransliterateOutput<T>` (synchronously) — `string` when `text` is a string, `string[]` when `text` is an array

</details>

<details>
<summary><strong><code>getAllOptions(from, to)</code></strong> — Get available custom options for a script pair</summary>

**Parameters:**

- `from: ScriptLangType` — Source script/language
- `to: ScriptLangType` — Target script/language

**Returns:** `string[]`

</details>

<details>
<summary><strong><code>getSchwaStatusForScript(script)</code></strong> — Whether a script writes an inherent vowel (schwa)</summary>

**Returns:** `boolean | null` — `null` for the non-Brahmic scripts

</details>

<details>
<summary><strong><code>transliterate_wasm(text, from, to, options?)</code></strong> — WASM-based transliteration using Rust</summary>

Read more about [WASM Module](https://lipilekhika.in/getting-started/wasm/)

**Parameters:**

- `text: string | string[]` — Text to transliterate (see `TransliterateInput`)
- `from: ScriptLangType` — Source script/language
- `to: ScriptLangType` — Target script/language
- `options?: TransliterationOptions` — Custom transliteration options

**Returns:** `Promise<TransliterateOutput<T>>` — `string` when `text` is a string, `string[]` when `text` is an array

**Note:** Uses the fast Rust-based WASM implementation for higher throughput. Works with zero setup in Node.js, Bun, Deno, and browsers (with any bundler). On Cloudflare Workers and Vercel Edge, import from `lipilekhika/wasm` (same API), which also fetches the `.wasm` binary as a separate file in browsers. `lipilekhika/wasm/slim` (`initWasm`) lets you supply the `.wasm` file (`lipilekhika/lipilekhika.wasm`) yourself—for example, to self-host or custom-fetch it.

</details>

<details>
<summary><strong><code>preloadWasm()</code></strong> — Preload the WASM module</summary>

**Returns:** `Promise<void>`

**Note:** Preloads the WASM module to avoid initial loading delay when using `transliterate_wasm`.

</details>

<details>
<summary><strong><code>transliterate_node(text, from, to, options?)</code></strong> — Native N-API transliteration (Rust)</summary>

Available via `lipilekhika/node`. Uses a native Rust N-API binding for near-native performance. Only works in **Node.js, Bun, and Deno** on **Linux/macOS/Windows (x86_64 & aarch64)**.

**Parameters:** Same as `transliterate` (`text: string | string[]`, etc.).

**Returns:** `Promise<TransliterateOutput<T>>` — `string` when `text` is a string, `string[]` when `text` is an array

</details>

<details>
<summary><strong><code>preloadNode()</code></strong> — Preload the native module</summary>

Available via `lipilekhika/node`.

**Returns:** `Promise<void>`

</details>

<details>
<summary><strong><code>isNativeAvailable()</code></strong> / <strong><code>setNativeFallback(fallback)</code></strong> — Check the native module, opt-in JS fallback</summary>

Available via `lipilekhika/node`. `isNativeAvailable()` returns whether the native binary can be loaded (never throws). `setNativeFallback('js')` (or `LIPILEKHIKA_NATIVE_FALLBACK=js`) makes `transliterate_node` fall back to the pure JS engine when the native binary cannot be loaded, logging a single warning; by default it throws. [More →](https://lipilekhika.in/getting-started/javascript/#js-fallback)

</details>

**Deploying `lipilekhika/node`** (Vercel, Next.js, Nitro, Netlify, bundlers, Cloudflare): see [Bundlers and Serverless](https://lipilekhika.in/getting-started/javascript/#bundlers-and-serverless).

### Effect

Optional [Effect](https://effect.website) v4 integration (`npm install lipilekhika effect`, ESM only) available from `lipilekhika/effect`, `lipilekhika/effect/wasm`, `lipilekhika/effect/wasm/slim`, `lipilekhika/effect/node`, and `lipilekhika/effect/typing`:

```typescript
import { Effect } from 'effect';
import { transliterate } from 'lipilekhika/effect';

const result = Effect.runSync(transliterate('namaste', 'Normal', 'Devanagari')); // नमस्ते
```

Every invalid-argument and module-load failure is a `Data.TaggedError` (catchable with `Effect.catchTag`), and the `Transliterator` service lets you swap between `PureJsLayer`, `WasmLayer`, `WasmSlimLayer`, and `NodeLayer`. 📖 [Effect Guide](https://lipilekhika.in/getting-started/effect/)

### Constants & Types

```typescript
import { SCRIPT_LIST, LANG_LIST, ALL_LANG_SCRIPT_LIST } from 'lipilekhika';
import type {
  ScriptLangType,
  TransliterateInput,
  TransliterateOutput,
  TransliterationOptions
} from 'lipilekhika';
```

| Export                   | Description                                                  |
| ------------------------ | ------------------------------------------------------------ |
| `SCRIPT_LIST`            | Array of all supported script names                          |
| `LANG_LIST`              | Array of all supported language names mapped to scripts      |
| `ALL_LANG_SCRIPT_LIST`   | Combined list of all scripts and languages                   |
| `ScriptLangType`         | Type for script/language identifiers (includes aliases)      |
| `TransliterateInput`     | `string \| readonly string[]` accepted by transliterate APIs |
| `TransliterateOutput<T>` | Return type inferred from input (`string` or `string[]`)     |
| `TransliterationOptions` | Type for custom transliteration options                      |
| `ScriptListType`         | Type for the script list                                     |
| `LangListType`           | Type for the language list                                   |

## ⌨️ Real-time Typing

Enable real-time transliteration as users type in `<textarea>` and `<input>` elements.

```typescript
import {
  createTypingContext,
  handleTypingBeforeInputEvent,
  clearTypingContextOnKeyDown
} from 'lipilekhika/typing';
```

📖 **[Browser Typing Tool Guide](https://lipilekhika.in/getting-started/browser_typing_tool)** • **[API Reference](https://lipilekhika.in/reference/realtime_typing)**

### Quick Example

```tsx
import {
  createTypingContext,
  handleTypingBeforeInputEvent,
  clearTypingContextOnKeyDown
} from 'lipilekhika/typing';

const ctx = createTypingContext('Telugu');

<textarea
  onBeforeInput={(e) => handleTypingBeforeInputEvent(ctx, e, setText)}
  onBlur={() => ctx.clearContext()}
  onKeyDown={(e) => clearTypingContextOnKeyDown(e, ctx)}
/>;
```

### API

<details>
<summary><strong><code>createTypingContext(script, options?)</code></strong> — Create a typing context</summary>

**Parameters:**

- `script: ScriptLangType` — Target script/language for typing
- `options?: TypingContextOptions` — Custom typing options
  - `autoContextClearTimeMs?: number` (default: `4500`)
  - `useNativeNumerals?: boolean` (default: `true`)
  - `includeInherentVowel?: boolean` (default: `false`)

**Returns:** `TypingContext` with:

- `takeKeyInput(char: string)` — Process character input and return a diff (ready immediately on creation)
- `ready: Promise<void>` — _Deprecated_; an already-resolved promise (no need to await it), kept for 1.x compatibility and parity with the `lipilekhika/node` N-API context
- `clearContext()` — Clear internal state
- `updateUseNativeNumerals(value: boolean)` — Update numeral preference
- `updateIncludeInherentVowel(value: boolean)` — Update inherent vowel inclusion

</details>

<details>
<summary><strong><code>handleTypingBeforeInputEvent(ctx, event, callback?, enabled?)</code></strong> — Handle beforeinput events</summary>

**Parameters:**

- `ctx: TypingContext` — Typing context
- `event: InputEvent` — The beforeinput event
- `callback?: (newValue: string) => void` — Called with updated value
- `enabled?: boolean` — `false` lets the input through as it is (default: `true`)

**Returns:** `void` — each key is handled synchronously within the event

</details>

<details>
<summary><strong><code>clearTypingContextOnKeyDown(event, ctx)</code></strong> — Handle keyboard events</summary>

Handles keyboard events (Arrow keys, Esc, etc.) to clear context appropriately.

**Parameters:**

- `event: KeyboardEvent` — The keydown event
- `ctx: TypingContext` — Typing context to clear

</details>

### Additional Utilities

All synchronous:

```typescript
import {
  getScriptKramaData,
  getScriptTypingDataMap,
  getScriptInputTexts
} from 'lipilekhika/typing';

// Get sequential character array (krama) for a script
const kramaData = getScriptKramaData('Devanagari');
// Returns: [['ॐ', 'anya'], ['अ', 'svara'], ['', 'mAtrA'], ...] (`[text, type]` in krama order)

// Get detailed typing mappings for a script
const typingMap = getScriptTypingDataMap('Telugu');
// Useful for building typing helper UIs

// Every input token a script recognizes, including alternate spellings (`R^i` alongside `RRi` in ITRANS)
const inputTexts = getScriptInputTexts('ITRANS'); // string[]
```

📖 [Realtime Typing reference](https://lipilekhika.in/reference/realtime_typing#getscriptinputtexts)

## 🌐 CDN Usage (No Build Step)

<details>
<summary><strong>ESM (Module)</strong></summary>

```html
<script type="module">
  import { transliterate } from 'https://cdn.jsdelivr.net/npm/lipilekhika/dist/esm/index.mjs';

  const text = transliterate('namaste', 'Normal', 'Devanagari');
  console.log(text); // नमस्ते
</script>
```

</details>

<details>
<summary><strong>UMD (Global)</strong></summary>

```html
<script src="https://cdn.jsdelivr.net/npm/lipilekhika"></script>
<script>
  console.log(lipilekhika.transliterate('namaste', 'Normal', 'Devanagari')); // नमस्ते
</script>
```

The UMD build is completely standalone—all script data is embedded in the file, with no network fetches.

</details>

## 🔀 Migrating to 2.0

2.0 embeds all script data in the package (ESM, CommonJS, and UMD) and makes the pure JS API synchronous:

- `transliterate`, `getAllOptions`, and `getSchwaStatusForScript` (plus `getScriptKramaData`, `getScriptInputTexts`, and `getScriptTypingDataMap` from `lipilekhika/typing`) now return values directly instead of promises. `await` still works, but `.then(...)` does not—use the return value directly, and catch errors with `try`/`catch` rather than `.catch(...)`
- `preloadScriptData` and `preloadAllScriptData` have been removed, since script data is now embedded
- `createTypingContext` is ready immediately upon creation; `ctx.ready` is deprecated (it is now an already-resolved promise)
- `handleTypingBeforeInputEvent` and `handleTypingInputEvent` now return `void` instead of a promise
- Unchanged (still async): `transliterate_wasm`, `preloadWasm`, `initWasm`, and `lipilekhika/node` (`transliterate_node`, `preloadNode`, and its `createTypingContext` with `ready`)

See the [changelog](./CHANGELOG.md) for the details.

---

## 📖 Resources

- **[Documentation Home](https://lipilekhika.in)** — Complete guides and API reference
- **[JavaScript Guide](https://lipilekhika.in/getting-started/javascript)** — Getting started with JS/TS
- **[Browser Typing Tool](https://lipilekhika.in/getting-started/browser_typing_tool)** — Real-time typing integration
- **[Supported Scripts](https://lipilekhika.in/reference/supported_scripts)** — Full list of scripts
- **[Custom Options](https://lipilekhika.in/reference/custom_trans_options)** — Transliteration options reference
- **[GitHub Repository](https://github.com/shubhattin/lipilekhika)** — Source code and issues
- **[Changelog](./CHANGELOG.md)** — Version history and updates
