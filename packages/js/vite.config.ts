// vite.config.ts
import { defineConfig } from 'vite';
import path from 'node:path';
import MacroPlugin from 'unplugin-macros/vite';
import fs from 'node:fs';
import { normalizePath, type Plugin } from 'vite';

const IS_UMD_BUILD_MODE = process.env.VITE_IS_UMD_BUILD_MODE === 'true';

/** `lipilekhika/wasm` (per export condition) and `lipilekhika/wasm/slim` */
const WASM_ENTRIES = {
  wasm: path.resolve(__dirname, 'src/wasm.ts'),
  'wasm.workerd': path.resolve(__dirname, 'src/wasm.workerd.ts'),
  'wasm.edge-light': path.resolve(__dirname, 'src/wasm.edge-light.ts'),
  'wasm.browser': path.resolve(__dirname, 'src/wasm.browser.ts'),
  wasm_slim: path.resolve(__dirname, 'src/wasm_slim.ts')
};
const WASM_SOURCE_PATH = path.resolve(__dirname, 'wasm/pkg/lipilekhika_wasm_bg.wasm');
/** The `.wasm` file shipped in the package (`lipilekhika/lipilekhika.wasm`) */
const WASM_DIST_PATH = path.resolve(__dirname, 'dist/lipilekhika.wasm');

export default defineConfig({
  resolve: {
    // UMD must not see dynamic JSON imports — Rolldown still resolves them even when branched away.
    alias: {
      '@lipilekhika/script-data-source': IS_UMD_BUILD_MODE
        ? path.resolve(__dirname, 'src/utils/get_script_data/get_umd.ts')
        : path.resolve(__dirname, 'src/utils/get_script_data/get_esm.ts')
    }
  },
  plugins: [
    MacroPlugin(),
    ...(IS_UMD_BUILD_MODE
      ? [copyAndMinifyJsonPlugin()]
      : [copyNativeBinariesPlugin(), nativeDirPlugin(), wasmModuleImportsPlugin()])
  ],
  build: {
    lib: {
      // Duplicates rolldownOptions.input (library mode needs an entry)
      entry: IS_UMD_BUILD_MODE
        ? path.resolve(__dirname, 'src/index.umd.ts')
        : {
            index: path.resolve(__dirname, 'src/index.ts'),
            node: path.resolve(__dirname, 'src/node.ts'),
            typing: path.resolve(__dirname, 'src/typing.ts'),
            ...WASM_ENTRIES
          },
      name: 'lipilekhika', // used for UMD/iife global when loaded via <script>
      // formats: ["es", "cjs", "iife", "umd"],
      fileName: (format, entryName) => {
        // For multi-entry ESM/CJS builds, emit `index.*` and `typing.*`
        const base = entryName ?? 'index';
        return `${base}.${format === 'es' ? 'mjs' : 'cjs'}`;
      }
    },
    rolldownOptions: {
      external: (id) => id.startsWith('node:'),
      input: IS_UMD_BUILD_MODE
        ? { index: path.resolve(__dirname, 'src/index.umd.ts') }
        : {
            index: path.resolve(__dirname, 'src/index.ts'),
            node: path.resolve(__dirname, 'src/node.ts'),
            typing: path.resolve(__dirname, 'src/typing.ts'),
            ...WASM_ENTRIES
          },
      output: !IS_UMD_BUILD_MODE
        ? [
            {
              format: 'es',
              dir: 'dist/esm',
              entryFileNames: '[name].mjs',
              preserveModules: false
            },
            {
              format: 'cjs',
              dir: 'dist/cjs',
              entryFileNames: '[name].cjs',
              exports: 'named',
              preserveModules: false
            }
          ]
        : [
            {
              format: 'umd',
              dir: 'dist',
              entryFileNames: 'lipilekhika.umd.js',
              name: 'lipilekhika',
              exports: 'named',
              preserveModules: false
            }
          ]
    }
  }
});

function copyNativeBinariesPlugin(): Plugin {
  return {
    name: 'copy-native-binaries',
    closeBundle: async () => {
      const srcDir = path.resolve(__dirname, 'binding/pkg');
      const destDir = path.resolve(__dirname, 'dist/native');

      if (!fs.existsSync(srcDir)) return;

      const nativeBinaryFiles = fs.readdirSync(srcDir).filter((file) => file.endsWith('.node'));

      fs.rmSync(destDir, { recursive: true, force: true });
      if (nativeBinaryFiles.length === 0) return;

      fs.mkdirSync(destDir, { recursive: true });
      for (const nativeBinaryFile of nativeBinaryFiles) {
        fs.copyFileSync(path.join(srcDir, nativeBinaryFile), path.join(destDir, nativeBinaryFile));
      }
    }
  };
}

/**
 * Writes `PACKAGED_NATIVE_DIR` of `src/native_binding.ts` (`dist/native`) as a plain expression per
 * output format, which file tracers (`@vercel/nft`: Vercel, Next.js, SvelteKit's adapter-vercel)
 * evaluate to copy the native binaries into a deployment. A path computed on first use (from
 * `import.meta.url` or `__filename`, as the module is shared by both builds) or behind a condition is
 * not evaluated by them, the deployment then has no binary. `scripts/package_check.mjs` checks it
 * with `@vercel/nft`.
 * - ESM: `new URL(/* webpackIgnore: true *\/ /* turbopackIgnore: true *\/ '../native/',
 *   import.meta.url || 'file:///')`: without the comments webpack and Turbopack (Next.js) take the
 *   URL as an asset and fail on the directory, without the base the module throws as it is loaded
 *   when a bundler writes it as CommonJS (esbuild `--format=cjs`: `import.meta` is `{}`)
 * - CommonJS: `require('node:path').join(__dirname, '..', 'native')` (no `import.meta` there), in a
 *   `try`: a bundler writing the package as an ES module has no `__dirname`, the module would
 *   throw as it is loaded (nft evaluates the expression inside the `try`)
 *
 * No condition around the expressions (`typeof ... ?`): nft does not evaluate one. `scripts/bundler_check.mjs`
 * checks the package with the common bundlers and frameworks.
 *
 * Every entry is in `dist/esm` or `dist/cjs`, one level below `dist/native`.
 */
function nativeDirPlugin(): Plugin {
  const NATIVE_BINDING_PATH = normalizePath(path.resolve(__dirname, 'src/native_binding.ts'));
  const SOURCE = 'const PACKAGED_NATIVE_DIR: string | URL | null = null;';
  // an undeclared global: kept as it is by the bundler and the minifier until the chunk is written
  const PLACEHOLDER = '__LIPILEKHIKA_PACKAGED_NATIVE_DIR__';
  const EXPRESSIONS: Record<string, string> = {
    es: "new URL(/* webpackIgnore: true */ /* turbopackIgnore: true */ '../native/', import.meta.url || 'file:///')",
    cjs: "(() => { try { return require('node:path').join(__dirname, '..', 'native'); } catch { return null; } })()"
  };
  let transformed = false;
  const written = new Set<string>();
  return {
    name: 'lipilekhika-native-dir',
    enforce: 'pre',
    apply: 'build',
    transform(code, rawId) {
      if (normalizePath(path.resolve(rawId.split('?')[0])) !== NATIVE_BINDING_PATH) return null;
      if (!code.includes(SOURCE)) this.error(`\`${SOURCE}\` not found in ${rawId}`);
      transformed = true;
      return code.replace(
        SOURCE,
        `const PACKAGED_NATIVE_DIR: string | URL | null = ${PLACEHOLDER};`
      );
    },
    buildEnd(error) {
      if (!error && !transformed)
        this.error(`native dir: ${NATIVE_BINDING_PATH} was not rewritten`);
    },
    renderChunk(code, _chunk, outputOptions) {
      if (!code.includes(PLACEHOLDER)) return null;
      const expression = EXPRESSIONS[outputOptions.format];
      if (!expression)
        this.error(`native dir: no expression for the ${outputOptions.format} format`);
      written.add(outputOptions.format);
      return code.replaceAll(PLACEHOLDER, expression);
    },
    generateBundle(outputOptions) {
      // a rewrite that silently did not apply would ship a package whose binaries are not traced
      if (!written.has(outputOptions.format)) {
        this.error(`native dir: not written in the ${outputOptions.format} build`);
      }
    }
  };
}

/**
 * - `import wasm from '<pkg>/lipilekhika_wasm_bg.wasm'` (and `?module`) in the `workerd` /
 *   `edge-light` bindings stays an import in the output, of `dist/lipilekhika.wasm` (copied there),
 *   for the consumer's tooling (wrangler, the Cloudflare Vite plugin, Next.js) to load as a
 *   `WebAssembly.Module`.
 * - `wasm/bind.ts` (the default binding) gets the module as `bytesFromBase64('<base64>')`, written
 *   in place of its `new URL('./pkg/lipilekhika_wasm_bg.wasm', import.meta.url)`. Leaving that to
 *   library mode's asset inlining gives `new URL('data:...', '' + import.meta.url)`, which throws
 *   in the CommonJS build (no `import.meta.url` there, the base is "undefined") and needs `fetch`
 *   of a `data:` URL.
 * - The wasm-bindgen glue's `init()` falls back to `new URL('lipilekhika_wasm_bg.wasm',
 *   import.meta.url)`, which library mode would inline as base64 into the glue chunk that every
 *   WASM entry shares. The bindings always pass the module explicitly, so the fallback is removed:
 *   only the chunk of `wasm/bind.ts` carries the base64 copy.
 * - The glue's `typeof Response` / `typeof Request` checks are skipped for a `WebAssembly.Module`
 *   or bytes: in Node.js the first access of those globals loads `undici` (~20 ms of cold start),
 *   though the embedded module and most `initWasm` sources are never a `Response` / `Request`.
 */
function wasmModuleImportsPlugin(): Plugin {
  // Vite ids use `/` on every OS: compare normalized paths (without a query)
  const GLUE_PATH = normalizePath(path.resolve(__dirname, 'wasm/pkg/lipilekhika_wasm.js'));
  const DEFAULT_URL = "module_or_path = new URL('lipilekhika_wasm_bg.wasm', import.meta.url);";
  const notBytes = (v: string) =>
    `!(${v} instanceof WebAssembly.Module || ArrayBuffer.isView(${v}) || ${v} instanceof ArrayBuffer)`;
  const RESPONSE_CHECK = "typeof Response === 'function' && module instanceof Response";
  const REQUEST_CHECK = "(typeof Request === 'function' && module_or_path instanceof Request)";
  /** glue text -> its replacement */
  const GLUE_REWRITES: [string, string][] = [
    [DEFAULT_URL, "throw new Error('lipilekhika: the WASM module must be passed to init()');"],
    [RESPONSE_CHECK, `${notBytes('module')} && ${RESPONSE_CHECK}`],
    [REQUEST_CHECK, `(${notBytes('module_or_path')} && ${REQUEST_CHECK.slice(1)}`]
  ];
  const BIND_PATH = normalizePath(path.resolve(__dirname, 'wasm/bind.ts'));
  const BIND_URL = "new URL('./pkg/lipilekhika_wasm_bg.wasm', import.meta.url)";
  const BROWSER_BIND_PATH = normalizePath(path.resolve(__dirname, 'wasm/bind_browser.ts'));
  const rewritten = new Set<string>();
  const idPath = (id: string) => normalizePath(path.resolve(id.split('?')[0]));
  // hidden from Vite's own `new URL(..., import.meta.url)` handling (which would inline it) until
  // the chunk is written
  const BROWSER_URL_PLACEHOLDER = '__LIPILEKHIKA_WASM_FILE_URL__';
  return {
    name: 'lipilekhika-wasm-module-imports',
    enforce: 'pre',
    apply: 'build',
    resolveId(source, importer) {
      const [file, query] = source.split('?');
      if (!importer || !file.endsWith('.wasm')) return null;
      const resolved = path.resolve(path.dirname(importer.split('?')[0]), file);
      if (normalizePath(resolved) !== normalizePath(WASM_SOURCE_PATH)) return null;
      // kept as written: every entry is in `dist/esm` or `dist/cjs`, one level below the file
      return {
        id: `../${path.basename(WASM_DIST_PATH)}${query ? `?${query}` : ''}`,
        external: true
      };
    },
    transform(code, rawId) {
      const id = idPath(rawId);
      if (id === BIND_PATH) {
        if (!code.includes(BIND_URL)) {
          this.error(`\`${BIND_URL}\` not found in ${id}`);
        }
        const base64 = fs.readFileSync(WASM_SOURCE_PATH).toString('base64');
        rewritten.add(id);
        return code.replace(BIND_URL, `bytesFromBase64(${JSON.stringify(base64)})`);
      }
      if (id === BROWSER_BIND_PATH) {
        if (!code.includes(BIND_URL)) {
          this.error(`\`${BIND_URL}\` not found in ${id}`);
        }
        rewritten.add(id);
        return code.replace(BIND_URL, BROWSER_URL_PLACEHOLDER);
      }
      if (id !== GLUE_PATH) return null;
      for (const [from, to] of GLUE_REWRITES) {
        if (code.split(from).length !== 2) {
          this.error(`wasm-bindgen glue changed: \`${from}\` not found once in ${id}`);
        }
        code = code.replace(from, to);
      }
      rewritten.add(id);
      return code;
    },
    buildEnd(error) {
      if (error) return;
      // a rewrite that silently did not apply would ship a broken package (eg. ids not matching)
      for (const expected of [BIND_PATH, BROWSER_BIND_PATH, GLUE_PATH]) {
        if (!rewritten.has(expected)) this.error(`wasm build: ${expected} was not rewritten`);
      }
    },
    renderChunk(code, _chunk, outputOptions) {
      if (!code.includes(BROWSER_URL_PLACEHOLDER)) return null;
      return code.replaceAll(
        BROWSER_URL_PLACEHOLDER,
        outputOptions.format === 'es'
          ? `new URL('../${path.basename(WASM_DIST_PATH)}', import.meta.url)`
          : // the browser build is ESM only (its `.cjs` file is removed by build.ts), and rolldown
            // rejects `import.meta` in a CommonJS chunk
            "(() => { throw new Error('lipilekhika: the browser WASM build is ESM only'); })()"
      );
    },
    closeBundle() {
      fs.mkdirSync(path.dirname(WASM_DIST_PATH), { recursive: true });
      fs.copyFileSync(WASM_SOURCE_PATH, WASM_DIST_PATH);
    }
  };
}

// minify and copy json files for umd module
function copyAndMinifyJsonPlugin(): Plugin {
  return {
    name: 'copy-minify-json',
    closeBundle: async () => {
      try {
        const srcDir = path.resolve(__dirname, 'src/script_data');
        const destDir = path.resolve(__dirname, 'dist/umd_json/script_data');

        const copyJsonDir = (fromDir: string, toDir: string) => {
          if (!fs.existsSync(fromDir)) return;
          fs.mkdirSync(toDir, { recursive: true });
          for (const file of fs.readdirSync(fromDir)) {
            if (!file.endsWith('.json')) continue;
            const content = fs.readFileSync(path.join(fromDir, file), 'utf-8');
            const minified = JSON.stringify(JSON.parse(content));
            fs.writeFileSync(path.join(toDir, file), minified, 'utf-8');
          }
        };

        // script data files and shared typing map files
        copyJsonDir(srcDir, destDir);
        copyJsonDir(path.join(srcDir, 'typing_maps'), path.join(destDir, 'typing_maps'));
      } catch (error) {
        console.error('Error copying and minifying JSON files:', error);
      }
    }
  };
}
