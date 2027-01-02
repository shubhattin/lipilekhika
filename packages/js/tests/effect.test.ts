import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Cause, Effect, Exit, Layer } from 'effect';
import { afterAll, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import * as core from '../src/index';
import * as coreTyping from '../src/typing';
import {
  fromLipiError,
  getAllOptions,
  getSchwaStatusForScript,
  InvalidOptionsError,
  InvalidScriptError,
  InvalidTextError,
  NativeLoadError,
  PureJsLayer,
  transliterate,
  Transliterator,
  WasmLoadError,
  WasmNotInitializedError,
  type TransliterateError
} from '../src/effect/index';
import {
  getScriptInputTexts,
  getScriptKramaData,
  getScriptTypingDataMap
} from '../src/effect/typing';
import { preloadWasm, transliterate_wasm, WasmLayer } from '../src/effect/wasm';
import {
  transliterate_wasm as transliterate_wasm_slim,
  WasmSlimLayer
} from '../src/effect/wasm_slim';
import { NodeLayer, preloadNode, transliterate_node } from '../src/effect/node';
import { attemptPromise, attemptSync } from '../src/effect/internal';

const WASM_FILE = path.resolve(__dirname, '../wasm/pkg/lipilekhika_wasm_bg.wasm');
const wasmBytes = () => readFileSync(WASM_FILE);

/** The failure of an `Effect` (it must fail, not succeed or die) */
const failureOf = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (Exit.isSuccess(exit)) throw new Error(`expected a failure, got ${String(exit.value)}`);
  const failures = exit.cause.reasons.filter(Cause.isFailReason);
  if (failures.length !== 1) throw new Error(`expected one failure: ${Cause.pretty(exit.cause)}`);
  return failures[0].error;
};
const failSync = <A, E>(effect: Effect.Effect<A, E>) => failureOf(Effect.runSyncExit(effect));
const failAsync = async <A, E>(effect: Effect.Effect<A, E>) =>
  failureOf(await Effect.runPromiseExit(effect));

/** `true` when the `Effect` died (a defect), not failed */
const isDefect = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) && exit.cause.reasons.every(Cause.isDieReason);

/** the engines are compared in their own tests: one string and one array is enough here */
const SAMPLES: [text: string | string[], from: core.ScriptLangType, to: core.ScriptLangType][] = [
  ['namaste', 'Normal', 'Devanagari'],
  [['rAmaH', ''], 'Normal', 'Telugu']
];

describe('lipilekhika/effect: transliterate (pure JS)', () => {
  it('gives the output of transliterate, as a string or an array', () => {
    for (const [text, from, to] of SAMPLES) {
      expect(Effect.runSync(transliterate(text, from, to))).toEqual(
        core.transliterate(text, from, to)
      );
    }
    const options = { 'normal_to_brahmic:include_inherent_vowel': true } as const;
    expect(Effect.runSync(transliterate('k', 'Normal', 'Devanagari', options))).toBe(
      core.transliterate('k', 'Normal', 'Devanagari', options)
    );
  });

  it('keeps the types of the input', () => {
    expectTypeOf(transliterate('a', 'Normal', 'Devanagari')).toEqualTypeOf<
      Effect.Effect<string, TransliterateError>
    >();
    expectTypeOf(transliterate(['a'], 'Normal', 'Devanagari')).toEqualTypeOf<
      Effect.Effect<string[], TransliterateError>
    >();
    // @ts-expect-error not a script or language
    void transliterate('a', 'Normal', 'Klingon');
    // @ts-expect-error not an option
    void transliterate('a', 'Normal', 'Devanagari', { foo: true });
  });

  it('runs when the Effect runs, every time', () => {
    const spy = vi.spyOn(core, 'transliterate');
    const effect = transliterate('a', 'Normal', 'Devanagari');
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(Effect.runSync(effect)).toBe(Effect.runSync(effect));
    // an invalid argument fails when run, it does not throw when the Effect is made
    expect(() => transliterate('a', 'Normal', 'Klingon' as never)).not.toThrow();
  });

  it('fails with InvalidScriptError for an invalid from / to', () => {
    const from = failSync(transliterate('a', 'Klingon' as never, 'Devanagari'));
    expect(from).toBeInstanceOf(InvalidScriptError);
    expect(from).toMatchObject({
      _tag: 'InvalidScriptError',
      script: 'Klingon',
      message: 'Invalid script name: Klingon'
    });
    const to = failSync(transliterate('a', 'Normal', 42 as never));
    expect(to).toMatchObject({ _tag: 'InvalidScriptError', script: 42 });
  });

  it('fails with InvalidTextError for a text which is not a string or an array of strings', () => {
    for (const text of [42, null, undefined, ['a', 1], Object.assign([], { 1: 'a' }), {}]) {
      const error = failSync(transliterate(text as never, 'Normal', 'Devanagari'));
      expect(error).toBeInstanceOf(InvalidTextError);
      expect(error.message).toBe('text must be a string or an array of strings');
    }
  });

  it('fails with InvalidOptionsError (and the key at fault) for invalid options', () => {
    expect(failSync(transliterate('a', 'Normal', 'Devanagari', { foo: true } as never))).toEqual(
      new InvalidOptionsError({ key: 'foo', message: 'unknown trans_options key: foo' })
    );
    const notBoolean = failSync(
      transliterate('a', 'Normal', 'Devanagari', {
        'normal_to_all:use_typing_chars': 'false'
      } as never)
    );
    expect(notBoolean).toMatchObject({
      _tag: 'InvalidOptionsError',
      key: 'normal_to_all:use_typing_chars'
    });
    const notObject = failSync(transliterate('a', 'Normal', 'Devanagari', [] as never));
    expect(notObject).toMatchObject({ _tag: 'InvalidOptionsError', key: undefined });
  });

  it('the errors can be caught by their tag', () => {
    const recovered = transliterate('a', 'Klingon' as never, 'Devanagari').pipe(
      Effect.catchTag('InvalidScriptError', (error) => Effect.succeed(`bad: ${error.script}`))
    );
    expectTypeOf(recovered).toEqualTypeOf<
      Effect.Effect<string, InvalidTextError | InvalidOptionsError>
    >();
    expect(Effect.runSync(recovered)).toBe('bad: Klingon');
  });
});

describe('lipilekhika/effect: the other functions', () => {
  it('getAllOptions and getSchwaStatusForScript', () => {
    expect(Effect.runSync(getAllOptions('Normal', 'Devanagari'))).toEqual(
      core.getAllOptions('Normal', 'Devanagari')
    );
    for (const script of ['Devanagari', 'Tamil', 'Sinhala'] as const) {
      expect(Effect.runSync(getSchwaStatusForScript(script))).toBe(
        core.getSchwaStatusForScript(script)
      );
    }
    expect(Effect.runSync(getSchwaStatusForScript('Normal'))).toBeNull();
    expect(failSync(getAllOptions('Normal', 'x' as never))).toBeInstanceOf(InvalidScriptError);
    expect(failSync(getSchwaStatusForScript('x' as never))).toBeInstanceOf(InvalidScriptError);
  });

  it('lipilekhika/effect/typing: the script data lookups', () => {
    expect(Effect.runSync(getScriptInputTexts('ITRANS'))).toEqual(
      coreTyping.getScriptInputTexts('ITRANS')
    );
    expect(Effect.runSync(getScriptKramaData('Telugu'))).toEqual(
      coreTyping.getScriptKramaData('Telugu')
    );
    expect(Effect.runSync(getScriptTypingDataMap('Tamil'))).toEqual(
      coreTyping.getScriptTypingDataMap('Tamil')
    );
    const lookups = [getScriptInputTexts, getScriptKramaData, getScriptTypingDataMap] as const;
    for (const lookup of lookups) {
      expect(failSync<unknown, InvalidScriptError>(lookup('x' as never))).toMatchObject({
        _tag: 'InvalidScriptError',
        script: 'x'
      });
    }
  });
});

describe('lipilekhika/effect: errors which are not of an argument are defects', () => {
  it('fromLipiError maps only the errors with a code', () => {
    expect(fromLipiError(new Error('Invalid script name: x'))).toBeNull();
    expect(fromLipiError('ERR_LIPI_INVALID_SCRIPT')).toBeNull();
    expect(fromLipiError(null)).toBeNull();
    expect(fromLipiError({ code: 'ERR_SOMETHING' })).toBeNull();
    expect(
      fromLipiError(
        Object.assign(new Error('missing'), {
          code: 'ERR_LIPI_NATIVE_LOAD',
          nativeLoadFailure: { reason: 'missing', binary: 'x.node' }
        })
      )
    ).toMatchObject({ _tag: 'NativeLoadError', reason: 'missing', binary: 'x.node' });
    expect(
      fromLipiError(Object.assign(new Error('?'), { code: 'ERR_LIPI_NATIVE_LOAD' }))
    ).toMatchObject({ _tag: 'NativeLoadError', reason: 'unknown', binary: null });
  });

  it('a thrown error without a code dies, it does not fail', async () => {
    const bug = new RangeError('a bug');
    const sync = Effect.runSyncExit(
      attemptSync(() => {
        throw bug;
      }, fromLipiError)
    );
    expect(isDefect(sync)).toBe(true);
    const rejected = await Effect.runPromiseExit(
      attemptPromise(() => Promise.reject(bug), fromLipiError)
    );
    expect(isDefect(rejected)).toBe(true);
    // also a synchronous throw of the function which gives the promise
    const thrown = await Effect.runPromiseExit(
      attemptPromise(() => {
        throw bug;
      }, fromLipiError)
    );
    expect(isDefect(thrown)).toBe(true);
    // an error with a code which `toError` does not take is a defect too
    const other = Effect.runSyncExit(
      attemptSync(
        () => core.transliterate('a', 'Normal', 'x' as never),
        () => null
      )
    );
    expect(isDefect(other)).toBe(true);
  });
});

describe('lipilekhika/effect/wasm and /node', () => {
  it('transliterate_wasm and transliterate_node give the pure JS output', async () => {
    await Effect.runPromise(preloadWasm);
    await Effect.runPromise(preloadNode);
    for (const [text, from, to] of SAMPLES) {
      const expected = core.transliterate(text, from, to);
      expect(await Effect.runPromise(transliterate_wasm(text, from, to))).toEqual(expected);
      expect(await Effect.runPromise(transliterate_node(text, from, to))).toEqual(expected);
    }
  });

  it('fail with the same typed errors', async () => {
    type Run = (
      text: string,
      from: core.ScriptLangType,
      to: core.ScriptLangType,
      options?: core.TransliterationOptions
    ) => Effect.Effect<string, unknown>;
    const runs: Run[] = [transliterate_wasm, transliterate_node];
    for (const run of runs) {
      expect(await failAsync(run('a', 'x' as never, 'Devanagari'))).toBeInstanceOf(
        InvalidScriptError
      );
      expect(await failAsync(run(1 as never, 'Normal', 'Devanagari'))).toBeInstanceOf(
        InvalidTextError
      );
      expect(
        await failAsync(run('a', 'Normal', 'Devanagari', { foo: true } as never))
      ).toMatchObject({ _tag: 'InvalidOptionsError', key: 'foo' });
    }
  });

  it('have the load error in their types', () => {
    expectTypeOf(transliterate_wasm('a', 'Normal', 'Devanagari')).toEqualTypeOf<
      Effect.Effect<string, TransliterateError | WasmLoadError>
    >();
    expectTypeOf(transliterate_node(['a'], 'Normal', 'Devanagari')).toEqualTypeOf<
      Effect.Effect<string[], TransliterateError | NativeLoadError>
    >();
    expectTypeOf(transliterate_wasm_slim('a', 'Normal', 'Devanagari')).toEqualTypeOf<
      Effect.Effect<string, TransliterateError | WasmNotInitializedError | WasmLoadError>
    >();
  });
});

describe('the Transliterator service', () => {
  const program = Effect.gen(function* () {
    const transliterator = yield* Transliterator;
    return yield* transliterator.transliterate(['namaste', 'rAmaH'], 'Normal', 'Devanagari');
  });

  it('needs a layer (in its type)', () => {
    expectTypeOf(program).toEqualTypeOf<
      Effect.Effect<string[], TransliterateError, Transliterator>
    >();
    expectTypeOf(WasmLayer).toEqualTypeOf<Layer.Layer<Transliterator, WasmLoadError>>();
    expectTypeOf(NodeLayer).toEqualTypeOf<Layer.Layer<Transliterator, NativeLoadError>>();
    expectTypeOf(WasmSlimLayer(wasmBytes())).toEqualTypeOf<
      Layer.Layer<Transliterator, WasmLoadError>
    >();
  });

  it('gives the same output with every layer', async () => {
    const expected = core.transliterate(['namaste', 'rAmaH'], 'Normal', 'Devanagari');
    expect(Effect.runSync(program.pipe(Effect.provide(PureJsLayer)))).toEqual(expected);
    const layers: Layer.Layer<Transliterator, unknown>[] = [
      WasmLayer,
      NodeLayer,
      WasmSlimLayer(wasmBytes())
    ];
    for (const layer of layers) {
      expect(await Effect.runPromise(program.pipe(Effect.provide(layer)))).toEqual(expected);
    }
  });

  it('a layer for tests', () => {
    const TestLayer = Layer.succeed(Transliterator, {
      transliterate: (text) => Effect.succeed(text as never)
    });
    expect(Effect.runSync(program.pipe(Effect.provide(TestLayer)))).toEqual(['namaste', 'rAmaH']);
  });
});

describe('load failures, with fresh modules (the WASM module and the binding are module state)', () => {
  const OVERRIDE = 'LIPILEKHIKA_NATIVE_LIBRARY_PATH';
  const FALLBACK = 'LIPILEKHIKA_NATIVE_FALLBACK';
  const saved = { [OVERRIDE]: process.env[OVERRIDE], [FALLBACK]: process.env[FALLBACK] };
  const restoreEnv = (name: keyof typeof saved) => {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  };
  const fresh = async () => {
    vi.resetModules();
    return {
      slim: await import('../src/effect/wasm_slim'),
      node: await import('../src/effect/node'),
      coreNode: await import('../src/node')
    };
  };
  const tagOf = (exit: Exit.Exit<unknown, { _tag: string }>) => failureOf(exit)._tag;

  beforeEach(() => {
    delete process.env[FALLBACK];
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('lipilekhika.nativeFallbackWarned')];
  });
  afterAll(() => {
    restoreEnv(OVERRIDE);
    restoreEnv(FALLBACK);
    vi.resetModules();
  });

  it('wasm/slim: WasmNotInitializedError before initWasm', async () => {
    const { slim } = await fresh();
    const exit = await Effect.runPromiseExit(slim.transliterate_wasm('a', 'Normal', 'Devanagari'));
    expect(tagOf(exit)).toBe('WasmNotInitializedError');
  });

  it('wasm/slim: WasmLoadError for a source which is not one, or a module which does not compile', async () => {
    const { slim } = await fresh();
    const notSource = failureOf(await Effect.runPromiseExit(slim.initWasm(42 as never)));
    expect(notSource).toMatchObject({ _tag: 'WasmLoadError' });
    expect((notSource as WasmLoadError).cause).toMatchObject({
      code: 'ERR_LIPI_INVALID_WASM_SOURCE'
    });
    const program = Effect.gen(function* () {
      return yield* (yield* Transliterator).transliterate('a', 'Normal', 'Devanagari');
    });
    const layer = slim.WasmSlimLayer(new Uint8Array([0, 97, 115, 109, 9, 9, 9, 9]));
    const exit = await Effect.runPromiseExit(program.pipe(Effect.provide(layer)));
    expect(tagOf(exit)).toBe('WasmLoadError');
    // a failed initialization can be retried with a source which works
    await Effect.runPromise(slim.initWasm(wasmBytes()));
    expect(await Effect.runPromise(slim.transliterate_wasm('ka', 'Normal', 'Devanagari'))).toBe(
      'क'
    );
  });

  it('node: NativeLoadError (with the reason) for a missing binary', async () => {
    process.env[OVERRIDE] = '/nonexistent/lipilekhika.node';
    const { node } = await fresh();
    const error = failureOf(await Effect.runPromiseExit(node.preloadNode));
    expect(error).toMatchObject({ _tag: 'NativeLoadError', reason: 'missing' });
    expect((error as NativeLoadError).binary).toContain('/nonexistent/lipilekhika.node');
    expect(
      tagOf(await Effect.runPromiseExit(node.transliterate_node('a', 'Normal', 'Devanagari')))
    ).toBe('NativeLoadError');
    const program = Effect.gen(function* () {
      return yield* (yield* Transliterator).transliterate('a', 'Normal', 'Devanagari');
    });
    const exit = await Effect.runPromiseExit(program.pipe(Effect.provide(node.NodeLayer)));
    expect(tagOf(exit)).toBe('NativeLoadError');
  });

  it('node: the JS fallback is used where it is on', async () => {
    process.env[OVERRIDE] = '/nonexistent/lipilekhika.node';
    const { node, coreNode } = await fresh();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    coreNode.setNativeFallback('js');
    expect(
      await Effect.runPromise(node.transliterate_node('namaskAra', 'Normal', 'Devanagari'))
    ).toBe('नमस्कार');
    // the layer is built with the fallback: the pure JS engine
    const program = Effect.gen(function* () {
      return yield* (yield* Transliterator).transliterate('namaskAra', 'Normal', 'Devanagari');
    });
    const built = await Effect.runPromise(Layer.build(node.NodeLayer).pipe(Effect.scoped));
    // turned off after it was used: a NativeLoadError again, not a defect
    node.setNativeFallback('none');
    expect(
      tagOf(await Effect.runPromiseExit(node.transliterate_node('a', 'Normal', 'Devanagari')))
    ).toBe('NativeLoadError');
    expect(tagOf(await Effect.runPromiseExit(node.preloadNode))).toBe('NativeLoadError');
    // the layer built before keeps its engine
    expect(await Effect.runPromise(program.pipe(Effect.provideContext(built)))).toBe('नमस्कार');
    expect(coreNode.setNativeFallback).toBe(node.setNativeFallback);
    warn.mockRestore();
  });

  it('wasm/slim: checks the arguments first, a bug after initWasm is a defect', async () => {
    const { slim } = await fresh();
    // the same script: no module needed
    expect(await Effect.runPromise(slim.transliterate_wasm('k', 'Hindi', 'Sanskrit'))).toBe('k');
    await Effect.runPromise(slim.initWasm(wasmBytes()));
    const throwing = Object.defineProperty({}, 'normal_to_all:use_typing_chars', {
      enumerable: true,
      get: () => {
        throw new RangeError('a bug');
      }
    });
    const exit = await Effect.runPromiseExit(
      slim.transliterate_wasm('k', 'Normal', 'Devanagari', throwing)
    );
    expect(isDefect(exit)).toBe(true);
  });
});
