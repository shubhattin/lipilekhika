import { describe, expect, it } from 'vitest';
import { createTypingContext } from '../../typing';
import {
  LIST_KIND_MATRA,
  LIST_KIND_SVARA,
  ensureTypingLookups,
  ensureTypingMapLoaded,
  getScriptData
} from '../../utils/get_script_data';
import { SCRIPT_LIST, type script_list_type } from '../../utils/lang_list';
import { transliterate_text_core, transliterate_text_core_generic } from '../transliterate';
import { applyTypingInputAliases } from '../helpers';

type Options = { useNativeNumerals: boolean; includeInherentVowel: boolean };

const get_data = (from: script_list_type, to: script_list_type) => {
  const from_data = getScriptData(from);
  const to_data = getScriptData(to);
  if (from === 'Normal') {
    ensureTypingMapLoaded(to_data);
    ensureTypingLookups(to_data, from_data);
  }
  return [from_data, to_data] as const;
};

/** The generic path, the reference of the behaviour */
const generic = (
  input: string,
  from: script_list_type,
  to: script_list_type,
  typing_mode: boolean,
  options: Options
) => {
  const [from_data, to_data] = get_data(from, to);
  return transliterate_text_core_generic(
    typing_mode ? applyTypingInputAliases(input, to) : input,
    from,
    to,
    from_data,
    to_data,
    {},
    [],
    typing_mode,
    options.useNativeNumerals,
    options.includeInherentVowel
  );
};

const expect_same = (
  input: string,
  from: script_list_type,
  to: script_list_type,
  typing_mode: boolean,
  options: Options
) => {
  const [from_data, to_data] = get_data(from, to);
  const fast = transliterate_text_core(input, from, to, from_data, to_data, {}, [], {
    typing_mode,
    ...options
  });
  const expected = generic(input, from, to, typing_mode, options);
  // (the context length is only for typing)
  const context_length = typing_mode ? expected.context_length : 0;
  if (fast.output === expected.output && (!typing_mode || fast.context_length === context_length))
    return;
  expect(
    typing_mode ? fast : { ...fast, context_length },
    `mismatch ${from}->${to} typing=${typing_mode} ${JSON.stringify(options)} input=${JSON.stringify(input)}`
  ).toEqual({ output: expected.output, context_length });
};

const PAIRS: readonly [script_list_type, script_list_type, readonly string[]][] = [
  [
    'Devanagari',
    'Telugu',
    ['नमस्कारः श्रीकृष्णः १२३ 0123', 'क्‍ष क‍्ष र‍्य क़ ड़ ॐ ~ !@#', 'क\u093cख\u094dग\u093e']
  ],
  ['Tamil', 'Devanagari', ['ஸாத்ம்ய கம் கௌம் ம் ம்ஹ க॒ம்', 'கொம் 123 ~']],
  ['Devanagari', 'Brahmi', ['नमस्कारः शङ्खः ०१२३']],
  ['Brahmi', 'Tamil', ['𑀰𑀗𑁆𑀔 𑀓𑀹 𑁇 𑁈']],
  [
    'Devanagari',
    'Normal',
    ['नमस्कारः क्‍ष क‍्ष र‍्य क़ ड़ 123 ~', 'क\u094d क\u093c क\u093cा क\u093c\u094d']
  ],
  ['Devanagari', 'Tamil-Extended', ['घृ॑ता भूतिः ख्या घौ॒ ध्रु ढ॒॑ छ्ल्रि ख॑ घ्', 'कॢ खॢ १२३']],
  ['Tamil', 'IAST', ['ஸாத்ம்ய கம் கௌம் ம் க॒ம் 123']],
  [
    'Normal',
    'Devanagari',
    [
      'namaskAraH kAUM k.h kqq kc k0 x #x',
      'k\u094d k\u093c ~ !@ 12345',
      'kai\u0304 kh\u0323 shhaShTha'
    ]
  ],
  ['Normal', 'Tamil-Extended', ["ghR'ta bhUtiH khyA gho_ dhru'' chhLi kh' gh_i 123 RR'"]],
  ['Normal', 'IAST', ['namaskAraH AUM logoM kRShNa shh chh aiI .L 123', 'kai\u0304 jAUM ~ !@']],
  ['Normal', 'Romanized', ['namaskAraH shh sh^ chh aiI .L 123 AUM']],
  ['IAST', 'Normal', ['saṃskṛtam Kṛṣṇa oṃ logoṃ kai\u0304 kh\u0323 123 ~']],
  ['SLP1', 'IAST', ['jAUM saMskftam OM kfzRa 123']],
  ['IAST', 'Devanagari', ['saṃskṛtam Kṛṣṇa kai\u0304 kh\u0323 oṃ 123']],
  ['Harvard-Kyoto', 'Devanagari', ['kRSNa ~a 123']],
  ['Normal', 'Brahmi', ['namaskAraH shaGkhaH k.A1 123']]
];

/** A small seeded generator (xorshift), so that a failure can be repeated */
const random = (seed: number) => (n: number) => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) % n;
};
const EXTRA = [...' \n~.-10q\u0304\u0323\u200d\u200c\u0951\u0952\u1cdaé字😀्kA²\0'];

/** The texts of a script: its characters, its map keys, and the signs which change what is around
 * them more often */
const parts_of = (script: script_list_type): string[] => {
  const data = getScriptData(script);
  const signs = data.script_type === 'brahmic' ? [data.halant, data.nuqta ?? data.halant] : [];
  return [
    ...data.compact_map.texts,
    ...data.krama_texts,
    ...data.custom_script_chars_arr.map((item) => item[0]),
    ...EXTRA,
    ...Array.from({ length: 30 }, () => signs).flat()
  ];
};

describe('Streaming fast paths match generic path', () => {
  it('on texts of every kind, with every option', () => {
    for (const [from, to, inputs] of PAIRS)
      for (const input of inputs)
        for (const useNativeNumerals of [true, false])
          for (const includeInherentVowel of [false, true])
            for (const typing_mode of from === 'Normal' ? [false, true] : [false])
              expect_same(input, from, to, typing_mode, {
                useNativeNumerals,
                includeInherentVowel
              });
  });

  it('on random texts, for every script pair', () => {
    const next = random(0x2545f491);
    for (const from of SCRIPT_LIST) {
      const parts = parts_of(from);
      for (const to of SCRIPT_LIST) {
        if (from === to) continue;
        for (let i = 0; i < 12; i++) {
          let input = '';
          for (let n = next(12); n >= 0; n--) input += parts[next(parts.length)];
          expect_same(input, from, to, false, {
            useNativeNumerals: next(3) > 0,
            includeInherentVowel: next(3) === 0
          });
        }
      }
    }
  });

  it('key by key in a typing context, with the options changed inside a word', () => {
    const next = random(0x1b873593);
    for (const to of SCRIPT_LIST) {
      if (to === 'Normal') continue;
      const [, to_data] = get_data('Normal', to);
      const parts = [...to_data.compact_typing_map.texts, ...'aiuAIURkgtdnmyrlvsh', ...EXTRA];
      for (let i = 0; i < 40; i++) {
        const options = { useNativeNumerals: next(3) > 0, includeInherentVowel: next(3) === 0 };
        const ctx = createTypingContext(to, { ...options, autoContextClearTimeMs: Infinity });
        let input = '';
        let output = '';
        for (let n = 1 + next(8); n > 0; n--) {
          for (const key of parts[next(parts.length)]) {
            if (next(12) === 0) {
              options.includeInherentVowel = !options.includeInherentVowel;
              ctx.updateIncludeInherentVowel(options.includeInherentVowel);
            }
            if (next(20) === 0) {
              options.useNativeNumerals = !options.useNativeNumerals;
              ctx.updateUseNativeNumerals(options.useNativeNumerals);
            }
            input += key;
            const diff = ctx.takeKeyInput(key);
            output =
              output.slice(0, output.length - diff.to_delete_chars_count) + diff.diff_add_text;
            const expected = generic(input, 'Normal', to, true, options);
            expect(
              { output, context_length: diff.context_length },
              `mismatch typing ${to} ${JSON.stringify(options)} input=${JSON.stringify(input)}`
            ).toEqual(expected);
            if (diff.context_length === 0) input = output = '';
          }
        }
      }
    }
  });
});

describe('What the fast paths take from the script data', () => {
  it('a krama text has at most 8 UTF-16 units', () => {
    for (const script of SCRIPT_LIST)
      expect(Math.max(...getScriptData(script).krama_lengths), script).toBeLessThanOrEqual(8);
  });

  it('only a match without a single krama, or ॐ, is past a vowel and something else', () => {
    const { krama_kinds } = getScriptData('Devanagari');
    const is_vowel = (k: number) =>
      krama_kinds[k] === LIST_KIND_SVARA || krama_kinds[k] === LIST_KIND_MATRA;
    for (const script of SCRIPT_LIST) {
      const data = getScriptData(script);
      ensureTypingMapLoaded(data);
      const maps = [data.compact_typing_map];
      if (data.script_type === 'other') maps.push(data.compact_map);
      for (const { texts, kramas, single_krama } of maps) {
        texts.forEach((text, i) => {
          let vowel = false;
          let part = '';
          for (const char of text) {
            part += char;
            const krama = kramas[texts.indexOf(part)];
            if (!krama || krama.length === 0) continue;
            if (krama.length === 1 && is_vowel(krama[0])) vowel = true;
            else if (vowel) expect(single_krama[i], `${script} ${text}`).toBeLessThanOrEqual(0);
          }
        });
      }
    }
  });
});
