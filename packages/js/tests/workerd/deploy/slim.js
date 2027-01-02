// `lipilekhika/wasm/slim` alone with the `.wasm` file imported as a module, for
// `wrangler deploy --dry-run` (see `wasm.js`)
import { initWasm, transliterate_wasm } from 'lipilekhika/wasm/slim';
import wasmModule from 'lipilekhika/lipilekhika.wasm';

export default {
  async fetch() {
    await initWasm(wasmModule);
    return new Response(await transliterate_wasm('namaskAra', 'Normal', 'Devanagari'));
  }
};
