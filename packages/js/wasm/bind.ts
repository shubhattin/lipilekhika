// Default binding (`transliterate_wasm` from `lipilekhika` and the `node`/`browser`/default
// conditions of `lipilekhika/wasm`): in the built package the `.wasm` file is inlined as base64,
// so it works with every bundler and runtime that can compile WebAssembly from bytes, with no
// asset handling. Cloudflare Workers and Vercel Edge do not allow that: `lipilekhika/wasm` imports
// the `.wasm` file as a module there (`bind_workerd.ts` / `bind_edge_light.ts`).
// The build writes the module here as base64 decoded to bytes (see `vite.config.ts`): no
// `import.meta.url` (CommonJS has none) and no `fetch` of a `data:` URL (missing in some
// environments, eg. jsdom, and blocked by a Content Security Policy `connect-src` without `data:`).
import init, { initSync, type InitOutput } from './pkg/lipilekhika_wasm.js';
import { createWasmBackend } from './core';

/**
 * base64 to bytes: `Uint8Array.fromBase64` where available (Node 25+, Bun, Deno, current
 * browsers), else Node's `Buffer` (Node 22/24, much faster than the loop), else `atob`.
 * `Buffer` is read from `globalThis`: a bare `Buffer` makes browser bundlers inject a polyfill.
 */
export function bytesFromBase64(base64: string): Uint8Array<ArrayBuffer> {
  const from_base64 = (Uint8Array as { fromBase64?: (b: string) => Uint8Array<ArrayBuffer> })
    .fromBase64;
  if (typeof from_base64 === 'function') return from_base64(base64);
  const buffer = (
    globalThis as {
      Buffer?: { from(s: string, encoding: 'base64'): Uint8Array<ArrayBuffer> };
    }
  ).Buffer;
  if (typeof buffer?.from === 'function') {
    const buf = buffer.from(base64, 'base64');
    // a plain view (no copy) of the `Buffer`'s memory
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// The build replaces the `new URL(...)` with `bytesFromBase64('...')`. Called lazily, inside the
// error handling below.
const wasmSource = (): URL | Uint8Array<ArrayBuffer> =>
  new URL('./pkg/lipilekhika_wasm_bg.wasm', import.meta.url);

/** Loads the embedded module into the glue (also the fallback of `bind_browser.ts`). */
export async function loadEmbeddedWasm(): Promise<InitOutput> {
  // @ts-expect-error Bun is a runtime global when executed under Bun
  const isBun = typeof Bun !== 'undefined';
  if (isBun || import.meta.env.PROD) {
    // (Bun keeps running while this is pending: see `createWasmBackend`)
    try {
      return await init({ module_or_path: wasmSource() });
    } catch (cause) {
      throw new Error(
        'Failed to load the embedded Lipi Lekhika WASM module. In browsers, ensure your Content ' +
          "Security Policy allows 'wasm-unsafe-eval' in script-src. On runtimes that do not allow " +
          "compiling WebAssembly from bytes (Cloudflare Workers, Vercel Edge) use 'lipilekhika/wasm'.",
        { cause }
      );
    }
  } else {
    // fallback to run with `vite-node` "locally"
    const fs = await import('node:fs');
    return initSync({ module: fs.readFileSync(wasmSource() as URL) });
  }
}

const backend = createWasmBackend(loadEmbeddedWasm);

export const transliterate = backend.transliterate;
export const transliterateSync = backend.transliterateSync;
export const isReady = backend.isReady;
export const preloadWasm = backend.preloadWasm;
