# Lipi Lekhika — JavaScript/TypeScript

> A powerful, typesafe transliteration library for Indian Brahmic scripts with real-time typing support

[![npm version](https://img.shields.io/npm/v/lipilekhika.svg)](https://www.npmjs.com/package/lipilekhika)
[![npm downloads](https://img.shields.io/npm/dm/lipilekhika.svg)](https://www.npmjs.com/package/lipilekhika)
[![Tests](https://github.com/shubhattin/lipilekhika/actions/workflows/js_ci.yml/badge.svg)](https://github.com/shubhattin/lipilekhika/actions/workflows/js_ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

📖 **[Documentation](https://lipilekhika.in/getting-started/javascript/)** • 🌐 **[Website](https://lipilekhika.in)** • 📝 **[Changelog](./CHANGELOG.md)**

## ✨ Features

- 🔄 **Bidirectional Transliteration** — Supports all the modern Indian scripts, along with the standard romanization schemes such as IAST, ITRANS, SLP1 and Harvard-Kyoto ([script guide](https://lipilekhika.in/reference/script_guide/))
- 🛡️ **Full TypeScript Support** — Type-safe script/language names and options
- 📦 **Multiple Module Formats** — Tree-shakable ESM, CommonJS, and UMD builds
- ⚡ **Real-time Typing** — Low-latency typing engine for browser environments
- 🚀 **WASM Support** - Use Blazing fast Rust 🦀 in JS environments
- 🔧 **Native N-API Module** — Near-native Rust performance for Node.js/Bun/Deno
- 🧩 **Effect Integration** — Optional [Effect](https://effect.website) v4 API with typed errors and swappable engine layers (`lipilekhika/effect`)
- 🎯 **Highly Customizable** — Fine-tune transliteration with custom options
- 🌍 **Universal Runtime** — Works in Node.js, browsers, Deno, Bun, and more
- 🪶 **Lightweight & Offline** — ~23 KB gzipped (~20 KB brotli) with the data of all scripts built in: no network requests, synchronous API ([sizes](#-bundle-size))

## ⚡ Performance

Fast enough for most web and Node apps out of the box. When you need more throughput, use the [WebAssembly](https://lipilekhika.in/getting-started/wasm/) (`transliterate_wasm`) or native [N-API](https://lipilekhika.in/getting-started/javascript/#nodejs-native-module) (`transliterate_node`) bindings—both are Rust-powered. [Compare all implementations →](https://github.com/shubhattin/lipilekhika#-performance)

## 📦 Bundle Size

The pure JS engine carries the data of all 24 scripts (and their typing maps) in a compact encoded form, read per script on first use. The Rust WASM module is separate and only loaded when you use `transliterate_wasm`.

| What you load                                                                |          Raw |        gzip |      brotli |
| ---------------------------------------------------------------------------- | -----------: | ----------: | ----------: |
| UMD build (`dist/lipilekhika.umd.js`, transliteration + typing, all scripts) |      66.6 KB |     22.9 KB |     19.7 KB |
| `lipilekhika` (ESM, `transliterate`; the WASM module is not part of it)      |      74.7 KB |     22.7 KB |     19.0 KB |
| `lipilekhika/typing` (ESM, typing + transliteration engine)                  |      81.7 KB |     24.8 KB |     20.9 KB |
| `lipilekhika/wasm` in the browser: JS glue                                   |      16.3 KB |      5.6 KB |      4.9 KB |
| + `lipilekhika.wasm` (Rust engine with the data of all scripts)              |     187.6 KB |     75.0 KB |     58.1 KB |
| **`lipilekhika/wasm` total**                                                 | **203.9 KB** | **80.6 KB** | **63.0 KB** |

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

The data of all scripts is part of the package, so `transliterate` and the typing API are synchronous and make no network request (each script's data is read on its first use). Upgrading from 1.x? See [Migrating to 2.0](#-migrating-to-20).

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

**Note:** Uses the fast Rust-based WASM implementation for improved performance. Works with no setup in Node.js, Bun, Deno and browsers (any bundler). On Cloudflare Workers and Vercel Edge, import it from `lipilekhika/wasm` (same API), which in browsers fetches the `.wasm` as a separate file. `lipilekhika/wasm/slim` (`initWasm`) takes the `.wasm` file (`lipilekhika/lipilekhika.wasm`) from you, eg. to host or fetch it yourself.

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

Available via `lipilekhika/node`. `isNativeAvailable()` tells whether the native binary can be loaded (never throws). `setNativeFallback('js')` (or `LIPILEKHIKA_NATIVE_FALLBACK=js`) makes `transliterate_node` use the pure JS engine when it can not, with one warning; by default it throws. [More →](https://lipilekhika.in/getting-started/javascript/#js-fallback)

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

| Export                   | Description                                              |
| ------------------------ | -------------------------------------------------------- |
| `SCRIPT_LIST`            | Array of all supported script names                      |
| `LANG_LIST`              | Array of all supported language names mapped to scripts  |
| `ALL_LANG_SCRIPT_LIST`   | Combined list of all scripts and languages               |
| `ScriptLangType`         | Type for script/language identifiers (includes aliases)  |
| `TransliterateInput`     | `string                                                  | readonly string[]` accepted by transliterate APIs |
| `TransliterateOutput<T>` | Return type inferred from input (`string` or `string[]`) |
| `TransliterationOptions` | Type for custom transliteration options                  |
| `ScriptListType`         | Type for the script list                                 |
| `LangListType`           | Type for the language list                               |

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

- `takeKeyInput(char: string)` — Process character input and return diff (usable right away: the context is ready as soon as it is created)
- `ready: Promise<void>` — _Deprecated_, an already resolved promise (no need to await it); kept for code written for 1.x and for the N-API context of `lipilekhika/node`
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

**Returns:** `void` — the key is handled synchronously, within the event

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

// Every text a script reads, with the other spellings of its letters (`R^i` beside `RRi` in ITRANS)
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

The UMD build is standalone: the data of all scripts is in the file, it fetches nothing.

</details>

## 🔀 Migrating to 2.0

2.0 embeds the script data in the package (ESM, CommonJS and UMD) and makes the pure JS API synchronous:

- `transliterate`, `getAllOptions`, `getSchwaStatusForScript` and, from `lipilekhika/typing`, `getScriptKramaData`, `getScriptInputTexts`, `getScriptTypingDataMap` return their value instead of a promise. `await` on them still works, `.then(...)` does not: use the value directly. Errors are thrown, not rejected
- `preloadScriptData` and `preloadAllScriptData` are removed: there is nothing to load
- `createTypingContext` is ready when it is created; `ctx.ready` is deprecated (an already resolved promise)
- `handleTypingBeforeInputEvent` / `handleTypingInputEvent` return `void`, not a promise
- Unchanged and still async: `transliterate_wasm` / `preloadWasm` / `initWasm` and `lipilekhika/node` (`transliterate_node`, `preloadNode`, its `createTypingContext` with `ready`)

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
