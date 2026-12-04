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
- 🎯 **Highly Customizable** — Fine-tune transliteration with custom options
- 🌍 **Universal Runtime** — Works in Node.js, browsers, Deno, Bun, and more
- 🪶 **Lightweight** — Only 7 KB gzipped

## ⚡ Performance

Fast enough for most web and Node apps out of the box. When you need more throughput, use the [WebAssembly](https://lipilekhika.in/getting-started/wasm/) (`transliterate_wasm`) or native [N-API](https://lipilekhika.in/getting-started/javascript/#nodejs-native-module) (`transliterate_node`) bindings—both are Rust-powered. [Compare all implementations →](https://github.com/shubhattin/lipilekhika#-performance)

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

// Transliterate from Normal script to Devanagari
const result = await transliterate('na jAyatE mriyatE vA', 'Normal', 'Devanagari');
console.log(result); // न जायते म्रियते वा
```

### With Custom Options

```typescript
import { transliterate } from 'lipilekhika';

const result = await transliterate('गङ्गा', 'Devanagari', 'Gujarati', {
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

**Returns:** `Promise<TransliterateOutput<T>>` — `string` when `text` is a string, `string[]` when `text` is an array

</details>

<details>
<summary><strong><code>preloadScriptData(name)</code></strong> — Preload script data to avoid fetch latency</summary>

**Parameters:**

- `name: ScriptLangType` — Script/language name to preload

**Returns:** `Promise<ScriptData>`

**Note:** Useful in browsers to avoid initial loading delay.

</details>

<details>
<summary><strong><code>getAllOptions(from, to)</code></strong> — Get available custom options for a script pair</summary>

**Parameters:**

- `from: ScriptLangType` — Source script/language
- `to: ScriptLangType` — Target script/language

**Returns:** `Promise<string[]>`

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

**Note:** Uses the fast Rust-based WASM implementation for improved performance. Works with no setup in Node.js, Bun, Deno and browsers (any bundler). On Cloudflare Workers and Vercel Edge, import it from `lipilekhika/wasm` (same API), which in browsers fetches the `.wasm` as a separate file. `lipilekhika/wasm/slim` (`initWasm`) takes the `.wasm` file (`lipilekhika/lipilekhika.wasm`) from you, eg. for a strict CSP.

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

Available via `lipilekhika/node`.

- `isNativeAvailable(): Promise<boolean>` — whether the native binary can be loaded (never throws)
- `setNativeFallback('js' | 'none')` — with `'js'`, `transliterate_node` and `preloadNode` use the pure JS engine (same output as `transliterate`, slower) when the native binary can not be loaded, with a one-time `console.warn`. The default is `'none'`: they throw, so a missing binary is never a silent slowdown. The env var `LIPILEKHIKA_NATIVE_FALLBACK=js` does the same (`setNativeFallback` takes precedence). The N-API `createTypingContext` has no fallback (use the one from `lipilekhika/typing`)

```typescript
import { setNativeFallback, transliterate_node } from 'lipilekhika/node';

setNativeFallback('js');
await transliterate_node('namaskAra', 'Normal', 'Telugu');
```

</details>

### Bundlers and serverless (`lipilekhika/node`)

The native binaries are in the package at `dist/native/index.<platform>.node` (eg. `index.linux-x64-gnu.node`), next to `dist/esm` and `dist/cjs`, and are loaded at runtime. A deployment needs the binary of the platform it runs on.

- **File tracers** — Vercel (`@vercel/nft`), SvelteKit's `adapter-vercel`, Nitro / Nuxt and Next.js with webpack (`next build --webpack`; `output: 'standalone'` or Vercel) find the binaries from the package's code and copy them into the deployment, for `import` and `require` alike. 1.0.14 – 1.1.0 were not traced (the deployment threw `Missing native Lipilekhika binary`), update to a newer version.
- **Next.js with Turbopack** (the default since Next.js 16) — builds, but its tracer does not copy the binaries: add them with [`outputFileTracingIncludes`](https://nextjs.org/docs/app/api-reference/config/next-config-js/output) in `next.config`: `outputFileTracingIncludes: { '/**': ['./node_modules/lipilekhika/dist/native/**'] }`.
- **Bundlers that put the package into the output** (esbuild, Rollup, Rolldown, webpack, Vite SSR with `noExternal`, `bun build`; ESM or CommonJS) — the output loads, but the binary is not next to it: mark `lipilekhika` as external (Vite SSR keeps it external by default), or ship `dist/native` and point `LIPILEKHIKA_NATIVE_LIBRARY_PATH` to the binary.
- **`LIPILEKHIKA_NATIVE_LIBRARY_PATH`** (or `NAPI_RS_NATIVE_LIBRARY_PATH`) — the full path of the `.node` file to load, in place of the one in the package.
- **Fallback** — `setNativeFallback('js')` / `LIPILEKHIKA_NATIVE_FALLBACK=js` keeps `transliterate_node` working (slower) where the binary is missing; `isNativeAvailable()` tells whether it is there. Where native code can not run at all (Edge, Cloudflare Workers), use `transliterate_wasm` from `lipilekhika/wasm`.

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

- `ready: Promise<void>` — Await before using (ensures script data loaded). With `handleTypingBeforeInputEvent`, keys typed before it resolves are shown as typed and transliterated once it does: create the context early and await `ready` before the user can type to avoid this. A React controlled input (`value`) also needs `onChange`, as these keys are inserted by the browser
- `takeKeyInput(char: string)` — Process character input and return diff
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

</details>

<details>
<summary><strong><code>clearTypingContextOnKeyDown(event, ctx)</code></strong> — Handle keyboard events</summary>

Handles keyboard events (Arrow keys, Esc, etc.) to clear context appropriately.

**Parameters:**

- `event: KeyboardEvent` — The keydown event
- `ctx: TypingContext` — Typing context to clear

</details>

### Additional Utilities

```typescript
import { getScriptKramaData, getScriptTypingDataMap } from 'lipilekhika/typing';

// Get sequential character array (krama) for a script
const kramaData = await getScriptKramaData('Devanagari');
// Returns: [['ॐ', 'anya'], ['अ', 'svara'], ['', 'mAtrA'], ...] (`[text, type]` in krama order)

// Get detailed typing mappings for a script
const typingMap = await getScriptTypingDataMap('Telugu');
// Useful for building typing helper UIs
```

## 🌐 CDN Usage (No Build Step)

<details>
<summary><strong>ESM (Module)</strong></summary>

```html
<script type="module">
  import { transliterate } from 'https://cdn.jsdelivr.net/npm/lipilekhika/dist/esm/index.mjs';

  const text = await transliterate('namaste', 'Normal', 'Devanagari');
  console.log(text); // नमस्ते
</script>
```

</details>

<details>
<summary><strong>UMD (Global)</strong></summary>

```html
<script src="https://cdn.jsdelivr.net/npm/lipilekhika"></script>
<script>
  lipilekhika.transliterate('namaste', 'Normal', 'Devanagari').then((text) => console.log(text)); // नमस्ते
</script>
```

</details>

---

## 📖 Resources

- **[Documentation Home](https://lipilekhika.in)** — Complete guides and API reference
- **[JavaScript Guide](https://lipilekhika.in/getting-started/javascript)** — Getting started with JS/TS
- **[Browser Typing Tool](https://lipilekhika.in/getting-started/browser_typing_tool)** — Real-time typing integration
- **[Supported Scripts](https://lipilekhika.in/reference/supported_scripts)** — Full list of scripts
- **[Custom Options](https://lipilekhika.in/reference/custom_trans_options)** — Transliteration options reference
- **[GitHub Repository](https://github.com/shubhattin/lipilekhika)** — Source code and issues
- **[Changelog](./CHANGELOG.md)** — Version history and updates
