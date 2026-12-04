import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { transliterate } from '../src/index';

/**
 * `transliterate_node` without a native binary: it throws by default, and uses the pure JS engine
 * when the fallback is on. Each test imports a fresh copy of `src/node.ts` (the binding and the
 * fallback setting are module state).
 */
const OVERRIDE = 'LIPILEKHIKA_NATIVE_LIBRARY_PATH';
const FALLBACK = 'LIPILEKHIKA_NATIVE_FALLBACK';
const saved = { [OVERRIDE]: process.env[OVERRIDE], [FALLBACK]: process.env[FALLBACK] };

const restoreEnv = (name: keyof typeof saved) => {
  if (saved[name] === undefined) delete process.env[name];
  else process.env[name] = saved[name];
};

const freshNode = async () => {
  vi.resetModules();
  return import('../src/node');
};

describe('transliterate_node with a missing native binary', () => {
  beforeAll(() => {
    process.env[OVERRIDE] = '/nonexistent/lipilekhika.node';
  });
  afterAll(() => {
    restoreEnv(OVERRIDE);
    restoreEnv(FALLBACK);
    vi.resetModules();
  });
  beforeEach(() => {
    delete process.env[FALLBACK];
    // the warning is logged once per process (a flag on globalThis)
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('lipilekhika.nativeFallbackWarned')];
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('throws by default', async () => {
    const node = await freshNode();
    await expect(node.transliterate_node('namaskAra', 'Normal', 'Devanagari')).rejects.toThrow(
      'Missing native Lipilekhika binary'
    );
    await expect(node.preloadNode()).rejects.toThrow('Missing native Lipilekhika binary');
    expect(await node.isNativeAvailable()).toBe(false);
  });

  it("falls back to the JS engine with setNativeFallback('js'), warning once", async () => {
    const node = await freshNode();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    node.setNativeFallback('js');
    await node.preloadNode();
    expect(await node.transliterate_node('namaskAra', 'Normal', 'Devanagari')).toBe('नमस्कार');
    const texts = ['rAmaH', 'kRShNaH'];
    expect(await node.transliterate_node(texts, 'Normal', 'Telugu')).toEqual(
      await transliterate(texts, 'Normal', 'Telugu')
    );
    const options = { 'normal_to_brahmic:include_inherent_vowel': true };
    expect(await node.transliterate_node('kamal', 'Normal', 'Devanagari', options)).toBe('कमल');
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0][0]);
    // short: what failed (the binary looked for), and where the fix is
    expect(message).toContain(
      'native binary not found: LIPILEKHIKA_NATIVE_LIBRARY_PATH=/nonexistent/lipilekhika.node'
    );
    expect(message).toContain('slower JS engine');
    expect(message).toContain(
      'https://lipilekhika.in/getting-started/javascript/#bundlers-and-serverless'
    );
    // once per process, also from a fresh copy of the module
    const again = await freshNode();
    again.setNativeFallback('js');
    await again.transliterate_node('ka', 'Normal', 'Devanagari');
    expect(warn).toHaveBeenCalledTimes(1);
    // the input checks are the same with the fallback
    await expect(node.transliterate_node('ka', 'Normal', 'Nope' as 'Normal')).rejects.toThrow(
      'Invalid script name'
    );
    expect(await node.isNativeAvailable()).toBe(false);
  });

  it('falls back with LIPILEKHIKA_NATIVE_FALLBACK=js, setNativeFallback overrides it', async () => {
    process.env[FALLBACK] = 'js';
    const node = await freshNode();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await node.transliterate_node('namaskAra', 'Normal', 'Devanagari')).toBe('नमस्कार');
    node.setNativeFallback('none');
    await expect(node.transliterate_node('namaskAra', 'Normal', 'Devanagari')).rejects.toThrow(
      'Missing native Lipilekhika binary'
    );
  });

  it('rejects an invalid fallback value', async () => {
    const node = await freshNode();
    expect(() => node.setNativeFallback('wasm' as 'js')).toThrow(TypeError);
  });
});

describe('isNativeAvailable with the native binary', () => {
  it('is true and the fallback is not used', async () => {
    const node = await freshNode();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    node.setNativeFallback('js');
    expect(await node.isNativeAvailable()).toBe(true);
    expect(await node.transliterate_node('namaskAra', 'Normal', 'Devanagari')).toBe('नमस्कार');
    expect(warn).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
