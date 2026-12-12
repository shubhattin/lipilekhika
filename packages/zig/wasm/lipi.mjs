// Minimal JS loader for the Zig WebAssembly build (`zig build wasm`):
// caches linear-memory views and reuses a single scratch input buffer (`lipi_in_buf` +
// `lipi_transliterate_buf` + `lipi_result_ptr_addr`) for one WASM crossing per call.

const ERRORS = {
  [-1]: 'out of memory',
  [-2]: 'invalid UTF-8',
  [-3]: 'unknown script id',
  [-4]: 'input too long',
};

/**
 * @param {BufferSource | WebAssembly.Module} source the `.wasm` bytes or a compiled module
 * @param {string[]} optionKeys the custom option keys in `custom_options.json` order (bit `i` is key `i`)
 */
export async function loadLipi(source, optionKeys) {
  const instance =
    source instanceof WebAssembly.Module
      ? await WebAssembly.instantiate(source, {})
      : (await WebAssembly.instantiate(source, {})).instance;
  const ex = instance.exports;
  const memory = ex.memory;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

  const optionIndex = new Map(optionKeys.map((k, i) => [k, i]));
  const outPtrU32Index = ex.lipi_result_ptr_addr() >>> 2;

  let cachedU8 = null;
  let cachedU32 = null;
  let cachedInView = null;
  let inPtr = 0;
  let inCap = 0;

  function refreshViews() {
    const buf = memory.buffer;
    if (cachedU8 === null || cachedU8.buffer !== buf) {
      cachedU8 = new Uint8Array(buf);
      cachedU32 = new Uint32Array(buf);
      cachedInView = inCap > 0 ? cachedU8.subarray(inPtr, inPtr + inCap) : null;
    }
    return cachedU8;
  }

  /** @param {Record<string, boolean>} options */
  function optionBits(options) {
    let bits = 0;
    for (const [key, value] of Object.entries(options)) {
      const i = optionIndex.get(key);
      if (i === undefined) throw new Error(`unknown custom option ${key}`);
      if (value) bits |= 1 << i;
    }
    return bits;
  }

  /**
   * @param {string} text
   * @param {number} fromId script id of `script_list.json`
   * @param {number} toId
   * @param {Record<string, boolean>} [options]
   */
  function transliterate(text, fromId, toId, options) {
    if (text.length === 0) return '';
    // UTF-8 is at most 3 bytes per UTF-16 code unit
    const max = text.length * 3;
    if (max > inCap) {
      const nextCap = Math.max(max, 4096);
      inPtr = ex.lipi_in_buf(nextCap) >>> 0;
      if (!inPtr) throw new Error('out of memory');
      inCap = nextCap;
      cachedInView = refreshViews().subarray(inPtr, inPtr + inCap);
    } else if (cachedU8 === null || cachedU8.buffer !== memory.buffer) {
      refreshViews();
    }
    const { written } = encoder.encodeInto(text, cachedInView);
    const n = ex.lipi_transliterate_buf(
      written,
      fromId,
      toId,
      options ? optionBits(options) : 0,
      options ? 1 : 0,
    );
    if (n < 0) throw new Error(ERRORS[n] ?? `error ${n}`);
    if (n === 0) return '';
    const outMem = refreshViews();
    const outPtr = cachedU32[outPtrU32Index] >>> 0;
    return decoder.decode(outMem.subarray(outPtr, outPtr + n));
  }

  return { transliterate, preload: () => ex.lipi_preload(), memory, exports: ex };
}
