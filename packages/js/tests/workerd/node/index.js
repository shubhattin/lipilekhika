// `lipilekhika/node` in a Worker (no native code can run there): importing it does not throw,
// `transliterate_node` throws the missing binary error, and with the JS fallback it gives the JS
// output (used with and without `nodejs_compat`)
import { transliterate } from 'lipilekhika';
import { isNativeAvailable, setNativeFallback, transliterate_node } from 'lipilekhika/node';
import { CASES, handle } from '../cases.js';

export default handle(async () => {
  const [text, from, to] = CASES[0];
  const native = await isNativeAvailable();
  const error = await transliterate_node(text, from, to).then(
    (out) => `loaded (${out})`,
    (e) => String(e?.message ?? e)
  );
  setNativeFallback('js');
  return {
    native,
    error,
    results: [
      {
        label: 'transliterate_node (JS fallback)',
        js: await transliterate(text, from, to),
        wasm: await transliterate_node(text, from, to)
      }
    ]
  };
});
