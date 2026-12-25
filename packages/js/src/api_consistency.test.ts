import { describe, expect, it } from 'vitest';
import * as lipilekhika from './index';
import {
  SCRIPT_LIST,
  getAllOptions,
  getSchwaStatusForScript,
  transliterate,
  transliterate_wasm
} from './index';
import {
  createTypingContext,
  getScriptInputTexts,
  getScriptKramaData,
  getScriptTypingDataMap
} from './typing';
import { getScriptData } from './utils/get_script_data';

describe('Custom options are validated like in the Rust based bindings', () => {
  it('rejects an unknown option key', () => {
    expect(() => transliterate('k', 'Normal', 'Devanagari', { foo: true } as never)).toThrow(
      'unknown trans_options key: foo'
    );
    // also when the scripts are the same (nothing to transliterate)
    expect(() => transliterate('k', 'Hindi', 'Sanskrit', { foo: true } as never)).toThrow(
      'unknown trans_options key: foo'
    );
  });

  it('rejects a value that is not a boolean', () => {
    // the string 'false' turned the option on (`!!'false'`)
    expect(() =>
      transliterate('f', 'Normal', 'Devanagari', {
        'normal_to_all:use_typing_chars': 'false'
      } as never)
    ).toThrow('trans_options value must be a boolean');
  });

  it('takes an undefined value as not set', () => {
    expect(
      transliterate('f', 'Normal', 'Devanagari', {
        'normal_to_all:use_typing_chars': undefined
      } as never)
    ).toBe('f');
  });
});

describe('Script pairs that resolve to the same script', () => {
  it('have no options, the text is returned as it is', () => {
    expect(getAllOptions('Hindi', 'Sanskrit')).toEqual([]);
    expect(getAllOptions('Devanagari', 'Devanagari')).toEqual([]);
  });
});

describe('getSchwaStatusForScript', () => {
  it('accepts language names and aliases', () => {
    expect(getSchwaStatusForScript('Hindi' as never)).toBe(false);
    expect(getSchwaStatusForScript('Bengali')).toBe(true);
    expect(getSchwaStatusForScript('Normal')).toBe(null);
  });

  it('throws for an invalid script name', () => {
    expect(() => getSchwaStatusForScript('Klingon' as never)).toThrow(
      'Invalid script name: Klingon'
    );
  });
});

describe('Typing data map', () => {
  type Item = [string, string, string[]];
  const keysOf = (items: Item[], text: string) =>
    items.filter((item) => item[0] === text).flatMap((item) => item[2]);

  it('shows the keys which are read from the Normal krama (not only the typing map)', () => {
    const { common_krama_map } = getScriptTypingDataMap('Devanagari');
    expect(keysOf(common_krama_map, 'म')).toEqual(['m']);
    expect(keysOf(common_krama_map, 'ङ')).toEqual(['G']);
    expect(keysOf(common_krama_map, 'ः')).toEqual(['H']);
    expect(keysOf(common_krama_map, 'श')).toContain('sh');
    expect(keysOf(common_krama_map, 'व')).toEqual(expect.arrayContaining(['v', 'w']));
    expect(keysOf(common_krama_map, '०')).toEqual(expect.arrayContaining(['0', '.0']));
    expect(keysOf(common_krama_map, 'य़')).toEqual(['yz']);
    expect(keysOf(common_krama_map, 'ऍ')).toEqual(['aiI']);
    expect(keysOf(common_krama_map, 'ै')).toEqual(['.ai']);
  });

  it('has no item without a text (the context clearing `q`)', () => {
    for (const script of ['Devanagari', 'Tamil', 'Romanized'] as const) {
      const { common_krama_map, script_specific_krama_map } = getScriptTypingDataMap(script);
      for (const item of [...common_krama_map, ...script_specific_krama_map])
        expect(item[0], JSON.stringify(item)).not.toBe('');
      expect(keysOf(script_specific_krama_map, 'q')).toEqual(['qq']);
    }
  });
});

describe('Synchronous API (embedded script data)', () => {
  it('returns values, not promises', () => {
    const results: unknown[] = [
      transliterate('namaste', 'Normal', 'Devanagari'),
      transliterate(['rAma', 'kRShNa'], 'Normal', 'Telugu'),
      getAllOptions('Normal', 'Devanagari'),
      getSchwaStatusForScript('Devanagari'),
      getScriptKramaData('Devanagari'),
      getScriptInputTexts('ITRANS'),
      getScriptTypingDataMap('Telugu')
    ];
    for (const result of results) expect(result).not.toBeInstanceOf(Promise);
    expect(results[0]).toBe('नमस्ते');
    expect(results[1]).toEqual(['రామ', 'కృష్ణ']);
  });

  it('types on the first tick, without awaiting `ready`', () => {
    const ctx = createTypingContext('Devanagari');
    let out = '';
    for (const key of 'namaste') {
      const { to_delete_chars_count, diff_add_text } = ctx.takeKeyInput(key);
      out = out.slice(0, out.length - to_delete_chars_count) + diff_add_text;
    }
    expect(out).toBe('नमस्ते');
    // deprecated, kept for code written for 1.x and for the N-API context
    expect(ctx.ready).toBeInstanceOf(Promise);
  });

  it('has the data of every script, built once on first use', () => {
    for (const script of SCRIPT_LIST) {
      const data = getScriptData(script);
      expect(data.script_name, script).toBe(script);
      expect(getScriptData(script), script).toBe(data);
    }
  });

  it('no longer has the 1.x preload functions', () => {
    expect('preloadScriptData' in lipilekhika).toBe(false);
    expect('preloadAllScriptData' in lipilekhika).toBe(false);
  });

  it('matches WASM on decomposed (NFD) Latin inputs with null-krama prefixes', async () => {
    const cases: [string, string, string][] = [
      ['chh\u0323', 'Romanized', 'Devanagari'],
      ['sh\u0323', 'Romanized', 'Devanagari'],
      ['\u1e62\u0303sh\u0323H', 'Romanized', 'Normal'],
      ['chh\u0323a', 'Romanized', 'Telugu'],
      ['n\u0323a\u0304sh\u0323', 'IAST', 'Devanagari'],
      ['e\u0304o\u0304i\u0304u\u0304', 'IAST', 'Devanagari']
    ];
    for (const [input, from, to] of cases) {
      const jsOut = transliterate(input, from as never, to as never);
      const wasmOut = await transliterate_wasm(input, from as never, to as never);
      expect(jsOut, `${from}->${to} ${JSON.stringify(input)}`).toBe(wasmOut);
    }
  });
});
