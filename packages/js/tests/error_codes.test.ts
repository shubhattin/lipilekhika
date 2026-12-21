import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  getAllOptions,
  getSchwaStatusForScript,
  transliterate,
  transliterate_wasm,
  type LipiErrorCode
} from '../src/index';
import {
  createTypingContext,
  getScriptInputTexts,
  getScriptKramaData,
  getScriptTypingDataMap
} from '../src/typing';
import { transliterate_wasm as transliterate_wasm_auto } from '../src/wasm';
import { transliterate_node } from '../src/node';

/**
 * Every error of an invalid argument (or of a module which can not be loaded) has a `code`
 * (`LipiErrorCode`), the same in every entry; the class and the message are as before.
 */
const codeOf = (f: () => unknown): unknown => {
  try {
    f();
  } catch (error) {
    return error;
  }
  throw new Error('expected it to throw');
};
const rejectionOf = async (f: () => Promise<unknown>): Promise<unknown> => {
  try {
    await f();
  } catch (error) {
    return error;
  }
  throw new Error('expected it to reject');
};

const expectCode = (
  error: unknown,
  code: LipiErrorCode,
  Class: ErrorConstructor | TypeErrorConstructor,
  details: Record<string, unknown> = {}
) => {
  expect(error).toBeInstanceOf(Class);
  expect(error).toMatchObject({ code, ...details });
};

describe('pure JS', () => {
  it('ERR_LIPI_INVALID_SCRIPT, with the script given', () => {
    const calls = [
      () => transliterate('a', 'x' as never, 'Devanagari'),
      () => transliterate('a', 'Normal', 'x' as never),
      () => getAllOptions('x' as never, 'Normal'),
      () => getSchwaStatusForScript('x' as never),
      () => getScriptKramaData('x' as never),
      () => getScriptInputTexts('x' as never),
      () => getScriptTypingDataMap('x' as never),
      () => createTypingContext('x' as never)
    ];
    for (const call of calls) {
      const error = codeOf(call);
      expectCode(error, 'ERR_LIPI_INVALID_SCRIPT', Error, { script: 'x' });
      // not enumerable: equal to the error without the code
      expect(error).toEqual(new Error('Invalid script name: x'));
      expect(Object.keys(error as object)).toEqual([]);
    }
  });

  it('ERR_LIPI_INVALID_TEXT and ERR_LIPI_INVALID_OPTIONS (with the key at fault)', () => {
    expectCode(
      codeOf(() => transliterate(1 as never, 'Normal', 'Devanagari')),
      'ERR_LIPI_INVALID_TEXT',
      TypeError
    );
    expectCode(
      codeOf(() => transliterate('a', 'Normal', 'Devanagari', { foo: true } as never)),
      'ERR_LIPI_INVALID_OPTIONS',
      Error,
      { key: 'foo' }
    );
    expectCode(
      codeOf(() =>
        transliterate('a', 'Normal', 'Devanagari', {
          'normal_to_all:use_typing_chars': 1
        } as never)
      ),
      'ERR_LIPI_INVALID_OPTIONS',
      TypeError,
      { key: 'normal_to_all:use_typing_chars' }
    );
    expectCode(
      codeOf(() => transliterate('a', 'Normal', 'Devanagari', 'x' as never)),
      'ERR_LIPI_INVALID_OPTIONS',
      TypeError
    );
  });
});

describe('WASM and native', () => {
  it('the same codes', async () => {
    for (const run of [transliterate_wasm, transliterate_wasm_auto, transliterate_node]) {
      expectCode(
        await rejectionOf(() => run('a', 'x' as never, 'Devanagari')),
        'ERR_LIPI_INVALID_SCRIPT',
        Error,
        { script: 'x' }
      );
      expectCode(
        await rejectionOf(() => run(1 as never, 'Normal', 'Devanagari')),
        'ERR_LIPI_INVALID_TEXT',
        TypeError
      );
      expectCode(
        await rejectionOf(() => run('a', 'Normal', 'Devanagari', { foo: true } as never)),
        'ERR_LIPI_INVALID_OPTIONS',
        Error,
        { key: 'foo' }
      );
    }
  });
});

describe('modules which can not be loaded (fresh modules)', () => {
  const OVERRIDE = 'LIPILEKHIKA_NATIVE_LIBRARY_PATH';
  const saved = process.env[OVERRIDE];
  afterAll(() => {
    if (saved === undefined) delete process.env[OVERRIDE];
    else process.env[OVERRIDE] = saved;
    vi.resetModules();
  });

  it('wasm/slim: ERR_LIPI_WASM_NOT_INITIALIZED and ERR_LIPI_INVALID_WASM_SOURCE', async () => {
    vi.resetModules();
    const slim = await import('../src/wasm_slim');
    expectCode(
      await rejectionOf(() => slim.transliterate_wasm('a', 'Normal', 'Devanagari')),
      'ERR_LIPI_WASM_NOT_INITIALIZED',
      Error
    );
    expectCode(
      await rejectionOf(() => slim.initWasm(42 as never)),
      'ERR_LIPI_INVALID_WASM_SOURCE',
      TypeError
    );
  });

  it('node: ERR_LIPI_NATIVE_LOAD', async () => {
    process.env[OVERRIDE] = '/nonexistent/lipilekhika.node';
    vi.resetModules();
    const node = await import('../src/node');
    expectCode(await rejectionOf(() => node.preloadNode()), 'ERR_LIPI_NATIVE_LOAD', Error, {
      nativeLoadFailure: { reason: 'missing' }
    });
  });
});
