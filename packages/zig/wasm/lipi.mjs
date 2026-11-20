// A minimal JS loader of the Zig WebAssembly build (`zig build wasm`): the input is written into
// the module's memory as UTF-8, the result is read back from it (see `wasm/exports.zig`).

const ERRORS = { [-1]: 'out of memory', [-2]: 'invalid UTF-8', [-3]: 'unknown script id', [-4]: 'input too long' };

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
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let inPtr = 0;
  let inCap = 0;

  /** @param {Record<string, boolean> | undefined} options */
  function optionBits(options) {
    let bits = 0;
    for (const [key, value] of Object.entries(options)) {
      const i = optionKeys.indexOf(key);
      if (i < 0) throw new Error(`unknown custom option ${key}`);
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
    // UTF-8 is at most 3 bytes per UTF-16 code unit
    const max = text.length * 3;
    if (max > inCap) {
      if (inCap) ex.lipi_free(inPtr, inCap);
      inCap = Math.max(max, 4096);
      inPtr = ex.lipi_alloc(inCap);
      if (!inPtr) throw new Error('out of memory');
    }
    // (new views every call: the memory may have grown, which detaches the old buffer)
    const { written } = encoder.encodeInto(text, new Uint8Array(ex.memory.buffer, inPtr, inCap));
    const n = ex.lipi_transliterate(inPtr, written, fromId, toId, options ? optionBits(options) : 0, options ? 1 : 0);
    if (n < 0) throw new Error(ERRORS[n] ?? `error ${n}`);
    return decoder.decode(new Uint8Array(ex.memory.buffer, ex.lipi_result_ptr(), n));
  }

  return { transliterate, preload: () => ex.lipi_preload(), memory: ex.memory };
}
