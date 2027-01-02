import { afterEach, describe, expect, it, vi } from 'vitest';
import { SCRIPT_LIST, transliterate } from './index_main';
import { createTypingContext, getScriptInputTexts, type TypingDiff } from './typing';

/** A high surrogate not followed by a low one, or a low surrogate not preceded by a high one */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const typeKeys = async (keys: string[], script: Parameters<typeof createTypingContext>[0]) => {
  const ctx = createTypingContext(script);
  let result = '';
  const diffs: TypingDiff[] = [];
  for (const key of keys) {
    const diff = ctx.takeKeyInput(key);
    diffs.push(diff);
    if (diff.to_delete_chars_count > 0) result = result.slice(0, -diff.to_delete_chars_count);
    result += diff.diff_add_text;
  }
  return { result, diffs };
};

describe('Typing with characters outside the BMP (#155)', () => {
  it('takes a non-BMP key as one key, not only its high surrogate', async () => {
    expect((await typeKeys(['k', '😀'], 'Devanagari')).result).toBe('क्😀');
    expect((await typeKeys(['k', 'a', '😀', 'a'], 'Devanagari')).result).toBe('क😀अ');
  });

  it('takes only the first code point of a longer key', async () => {
    expect((await typeKeys(['😀😀'], 'Devanagari')).result).toBe('😀');
  });

  it('never splits a surrogate pair in the diff', async () => {
    for (const [keys, script] of [
      ['ki', 'Brahmi'],
      ['namaste kRShNa', 'Siddham'],
      ['ki😀 kRShNa', 'Brahmi']
    ] as const) {
      const { diffs } = await typeKeys([...keys], script);
      for (const { diff_add_text } of diffs) {
        expect(LONE_SURROGATE.test(diff_add_text), JSON.stringify(diff_add_text)).toBe(false);
      }
    }
  });

  it('counts to_delete_chars_count in UTF-16 code units', async () => {
    // `k` -> `𑀓𑁆` (2 code points, 4 UTF-16 units), then `i` -> `𑀓𑀺`: the virama is replaced
    const { diffs, result } = await typeKeys(['k', 'i'], 'Brahmi');
    expect(diffs[1]).toMatchObject({ to_delete_chars_count: 2, diff_add_text: '𑀺' });
    expect(result).toBe('𑀓𑀺');
  });
});

describe('Typing context auto clear and empty key', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  type Step = string | { pause_ms: number } | { include_inherent_vowel: boolean };
  /** Types the steps with a fake clock, a pause moves the clock forward */
  const typeSteps = async (steps: Step[], options?: Parameters<typeof createTypingContext>[1]) => {
    // a fake clock (`vi.setSystemTime` is not available in the bun test runner); the context
    // measures the pauses with the monotonic `performance.now()`
    let now_ms = 1_000_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now_ms);
    const ctx = createTypingContext('Devanagari', options);
    let result = '';
    const diffs: TypingDiff[] = [];
    for (const step of steps) {
      if (typeof step !== 'string') {
        if ('pause_ms' in step) now_ms += step.pause_ms;
        else ctx.updateIncludeInherentVowel(step.include_inherent_vowel);
        continue;
      }
      const diff = ctx.takeKeyInput(step);
      diffs.push(diff);
      if (diff.to_delete_chars_count > 0) result = result.slice(0, -diff.to_delete_chars_count);
      result += diff.diff_add_text;
    }
    return { result, diffs };
  };

  it('clears the context after a pause longer than autoContextClearTimeMs', async () => {
    const options = { autoContextClearTimeMs: 1000 };
    expect((await typeSteps(['k', { pause_ms: 1500 }, 'a'], options)).result).toBe('क्अ');
    expect((await typeSteps(['k', { pause_ms: 500 }, 'a'], options)).result).toBe('क');
  });

  it('still accepts the deprecated autoContextTClearTimeMs', async () => {
    const options = { autoContextTClearTimeMs: 1000 };
    expect((await typeSteps(['k', { pause_ms: 1500 }, 'a'], options)).result).toBe('क्अ');
  });

  it('autoContextClearTimeMs 0 clears the context after any pause', async () => {
    const options = { autoContextClearTimeMs: 0 };
    expect((await typeSteps(['k', { pause_ms: 1 }, 'a'], options)).result).toBe('क्अ');
  });

  it('an empty key does not change the context', async () => {
    // the option change applies to the next key, the empty key does not re-render
    const { diffs, result } = await typeSteps(['k', { include_inherent_vowel: true }, '']);
    expect(diffs[1]).toEqual({ to_delete_chars_count: 0, diff_add_text: '', context_length: 1 });
    expect(result).toBe('क्');
  });

  it('an empty key does not restart the idle timer', async () => {
    const options = { autoContextClearTimeMs: 1000 };
    const steps = ['k', { pause_ms: 800 }, '', { pause_ms: 800 }, 'a'];
    expect((await typeSteps(steps, options)).result).toBe('क्अ');
  });
});

describe('Typing a long text without a context break', () => {
  // the context is only cleared at a space or punctuation, so a long run of letters kept
  // the whole run as context and each key re-transliterated all of it (quadratic time)
  const typeRun = (ctx: ReturnType<typeof createTypingContext>, syllables: number) => {
    ctx.clearContext();
    let result = '';
    const start = performance.now();
    for (const key of 'ka'.repeat(syllables)) {
      const diff = ctx.takeKeyInput(key);
      if (diff.to_delete_chars_count > 0) result = result.slice(0, -diff.to_delete_chars_count);
      result += diff.diff_add_text;
    }
    return { result, ms: performance.now() - start };
  };

  /** The fastest of a few runs: a short one takes less than 1 ms, a pause of the machine is longer */
  const fastest = <T extends { ms: number }>(run: () => T) =>
    [run(), run(), run()].reduce((best, next) => (next.ms < best.ms ? next : best));

  it('takes linear time', async () => {
    const ctx = createTypingContext('Devanagari');
    typeRun(ctx, 500); // warm up
    // compared with a 5x shorter run, so that it does not depend on the machine speed
    // (or coverage): linear ~5x, it was ~25x
    const short = fastest(() => typeRun(ctx, 1_000));
    const long = fastest(() => typeRun(ctx, 5_000));
    expect(long.result).toBe('क'.repeat(5_000));
    expect(long.ms / short.ms).toBeLessThan(12);
    // CI with coverage is many times slower than a local run
  }, 60_000);

  // with the inherent vowel the start of a run of consonants (क्क्क) on its own lost its last
  // halant (क्क), so the context was never committed
  it('takes linear time for a run of consonants with includeInherentVowel', async () => {
    const ctx = createTypingContext('Devanagari', { includeInherentVowel: true });
    const typeKeys = (keys: number) => {
      ctx.clearContext();
      let result = '';
      const start = performance.now();
      for (const key of 'k'.repeat(keys)) {
        const diff = ctx.takeKeyInput(key);
        if (diff.to_delete_chars_count > 0) result = result.slice(0, -diff.to_delete_chars_count);
        result += diff.diff_add_text;
      }
      return { result, ms: performance.now() - start };
    };
    typeKeys(500); // warm up
    const short = fastest(() => typeKeys(1_000));
    const long = fastest(() => typeKeys(5_000));
    expect(long.result).toBe('क्'.repeat(4_999) + 'क');
    expect(long.ms / short.ms).toBeLessThan(12);
  }, 60_000);
});

describe('getScriptInputTexts', () => {
  it('includes the other spellings of a script', () => {
    const itrans = getScriptInputTexts('ITRANS');
    for (const text of ['RRi', 'R^i', 'Ch', 'chh', 'x', 'GY']) expect(itrans).toContain(text);
    expect(itrans).not.toContain('');
    expect(getScriptInputTexts('Normal')).toContain('chh');
  });
});

describe('Typing inside a word (#267)', () => {
  // the keys of Normal. (Without two vowels in a row: `aa` is a key for आ when typing.)
  const CONSONANTS =
    'k kz kh khz g gz gh G ch Ch j jz jh J t th d dh n nz T Th D Dz Dh Dhz N p ph phz b bh m y yz v r rz l L Lz h s sh Sh'.split(
      ' '
    );
  const VOWELS = [...'a A i I u U R RR LR E ai O au aM aH AU AUM AUMM'.split(' '), '', ''];

  /** The same numbers on every run, each below the one it is called with */
  const randomNumbers = () => {
    let seed = 0x9e3779b9;
    return (below: number) => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % below;
    };
  };

  // into the romanization schemes `lAUM` was typed as l + ॐ: the context is cleared after `l`, as no
  // longer key starts with it
  it('gives what transliterating the text gives', async () => {
    const random = randomNumbers();
    const pick = (list: readonly string[]) => list[random(list.length)];
    const word = () =>
      pick(['', 'a', 'AUM', 'E']) +
      Array.from({ length: 1 + random(4) }, () => pick(CONSONANTS) + pick(VOWELS)).join('');
    for (const script of SCRIPT_LIST) {
      const texts = CONSONANTS.flatMap((c) =>
        ['AUM', 'AUMM', 'AU', 'aM'].map((vowel) => c + vowel)
      );
      for (let i = 0; i < 500; i++) texts.push(`${word()} ${word()}`);
      for (const text of texts) {
        const { result } = await typeKeys([...text], script);
        expect(result, `${script} ${text}`).toBe(transliterate(text, 'Normal', script));
      }
    }
  });

  it('reads ॐ after the context is cleared, the caret may be somewhere else', () => {
    const ctx = createTypingContext('Harvard-Kyoto');
    const typeOm = () => [...'AUM'].map((key) => ctx.takeKeyInput(key)).at(-1)!.diff_add_text;
    ctx.takeKeyInput('l');
    expect(typeOm()).toBe('M');
    ctx.clearContext();
    ctx.takeKeyInput('l');
    ctx.clearContext();
    expect(typeOm()).toBe('OM');
  });
});
