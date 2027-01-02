// `lipilekhika/wasm` alone, for `wrangler deploy --dry-run`: what a user's Worker uploads (the
// other Workers also import `lipilekhika` for the JS output to compare with, which is much larger)
import { transliterate_wasm } from 'lipilekhika/wasm';

export default {
  async fetch() {
    return new Response(await transliterate_wasm('namaskAra', 'Normal', 'Devanagari'));
  }
};
