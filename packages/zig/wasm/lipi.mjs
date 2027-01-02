// Minimal JS loader for the Zig WebAssembly build (`zig build wasm`), see `exports.zig`: the texts go
// through two buffers in the memory of the module, in UTF-16.

const ERRORS = { [-1]: 'out of memory', [-2]: 'unknown script id' };
const MIN_INPUT_UNITS = 2048;
// (shorter results are faster without the decoder)
const MIN_DECODER_UNITS = 40;

/**
 * @param {BufferSource | WebAssembly.Module} source the `.wasm` bytes or a compiled module
 * @param {string[]} optionKeys the custom option keys in `custom_options.json` order (bit `i` is key `i`)
 */
export async function loadLipi(source, optionKeys) {
  const module = source instanceof WebAssembly.Module ? source : await WebAssembly.compile(source);
  const { exports } = await WebAssembly.instantiate(module, {});
  const { memory, lipi_input, lipi_transliterate, lipi_output_address } = exports;
  const optionBits = new Map(optionKeys.map((key, i) => [key, 1 << i]));
  const outputAddress = lipi_output_address() >>> 2;
  const decoder = new TextDecoder('utf-16le', { ignoreBOM: true });
  const hasBuffer = typeof Buffer !== 'undefined';

  // Views of the memory, made again when it grew (its old buffer is detached then, and they are empty)
  let units = new Uint16Array(0);
  let words = new Uint32Array(0);
  let bytes = null;
  let inputStart = 0;
  let inputSize = 0;

  function updateViews() {
    if (units.length !== 0) return;
    units = new Uint16Array(memory.buffer);
    words = new Uint32Array(memory.buffer);
    if (hasBuffer) bytes = Buffer.from(memory.buffer);
  }

  /** @param {Record<string, boolean>} options */
  function bitsOf(options) {
    let bits = 0;
    for (const key in options) {
      const bit = optionBits.get(key);
      if (bit === undefined) throw new Error(`unknown custom option ${key}`);
      if (options[key]) bits |= bit;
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
    const { length } = text;
    if (length > inputSize) {
      inputSize = 0;
      const size = Math.max(MIN_INPUT_UNITS, length);
      inputStart = lipi_input(size) >>> 1;
      if (inputStart === 0) throw new Error(ERRORS[-1]);
      inputSize = size;
    }
    updateViews();
    if (bytes !== null) bytes.write(text, inputStart * 2, 'utf16le');
    else for (let i = 0; i < length; i++) units[inputStart + i] = text.charCodeAt(i);
    const outputLength = lipi_transliterate(length, fromId, toId, options ? bitsOf(options) : 0);
    if (outputLength < 0) throw new Error(ERRORS[outputLength]);
    updateViews();
    const start = words[outputAddress] >>> 1;
    const end = start + outputLength;
    if (bytes !== null) return bytes.toString('utf16le', start * 2, end * 2);
    if (outputLength >= MIN_DECODER_UNITS) return decoder.decode(units.subarray(start, end));
    return String.fromCharCode.apply(null, units.subarray(start, end));
  }

  return { transliterate, memory, exports };
}
